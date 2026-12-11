import { BadRequestException, HttpException, Injectable, Logger, NestMiddleware, Optional } from '@nestjs/common';
import { Response as ExpressResponse, NextFunction, Request } from 'express';

import { isProduction } from '../../common/helpers/logging.helper.js';
import { ConfigService } from '../../common/services/config.service.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { CoreBetterAuthChallengeService } from './core-better-auth-challenge.service.js';
import { BetterAuthCookieHelper, createCookieHelper } from './core-better-auth-cookie.helper.js';
import { wrapBetterAuthErrorResponse } from './core-better-auth-error-codes.helper.js';
import { isControllerHandledPath } from './core-better-auth-openapi.helper.js';
import { runWithResetPassword } from './core-better-auth-password-reset.registry.js';
import { canonicalRequestPath } from './core-better-auth-path-guard.middleware.js';
import { CoreBetterAuthUserMapper } from './core-better-auth-user.mapper.js';
import { extractSessionToken, signCookieValue, toWebRequest } from './core-better-auth-web.helper.js';
import { CoreBetterAuthService } from './core-better-auth.service.js';
import { openVerificationToken } from './core-better-auth-verification-link.helper.js';

/**
 * Native Better-Auth routes that set a NEW password from a token or OTP, with the body
 * field each of them carries it in.
 *
 * These are forwarded (they are not in CONTROLLER_HANDLED_PATHS), so unlike sign-in and
 * sign-up nothing normalizes their password — Better-Auth hashes whatever arrives. That
 * is a problem, because the sign-in path DOES normalize: a plaintext reset would be
 * stored as `scrypt(plaintext)` while every later sign-in checks `scrypt(sha256(...))`,
 * and the account is locked out with the password its owner just chose. Normalizing
 * here puts every write of a credential on the same footing as every read of one.
 *
 * Matching is EXACT (after trimming a trailing slash and lower-casing), not prefix-based. So
 * `/reset-password/:token` — Better-Auth's GET redirect — never matches an entry at all and is
 * forwarded untouched. That is the intended outcome, but for this reason and not because "the
 * body has no password field": switching the matcher to `startsWith` would start rewriting that
 * redirect's body on the strength of a comment that was never true.
 */
export const PASSWORD_RESET_PATHS: { field: string; path: string }[] = [
  { field: 'newPassword', path: '/reset-password' },
  { field: 'password', path: '/email-otp/reset-password' },
  { field: 'newPassword', path: '/phone-number/reset-password' },
];

/**
 * The other native Better-Auth routes whose body carries a password (Better-Auth 1.7 sources): `verify`
 * fields are checked against the stored credential, `set` fields become the new one.
 *
 * Same reason as above, from the other side. Sign-in normalizes, so a client may send a plaintext or a
 * sha256 password — but until 12.0.0 these routes were forwarded untouched. A plaintext `password` was then
 * compared as `scrypt(plaintext)` against `scrypt(sha256(...))`: enabling 2FA, deleting the account or
 * generating backup codes answered "Invalid password" for the right password. Worse, `change-password` stored
 * a plaintext `newPassword` as `scrypt(plaintext)` and locked the account out at the next sign-in.
 * nuxt-extensions hashes in the browser and never noticed; every other client (an app, a script, a test) did.
 * Normalizing an already-hashed value is a no-op, so hashing clients are unaffected.
 */
/**
 * A request path without trailing slashes and lower-cased — the form the route tables above are matched in.
 *
 * A loop, not `path.replace(/\/+$/, '')`: that regex backtracks quadratically on a long run of slashes followed by
 * another character, and the path comes from an unauthenticated request. A 16 KB path (what Node's header limit
 * allows) blocked the event loop for ~115 ms per call.
 */
export function normalizeIamRoutePath(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47 /* '/' */) {
    end--;
  }
  return path.slice(0, end).toLowerCase();
}

export const PASSWORD_FIELD_PATHS: { path: string; set: string[]; verify: string[] }[] = [
  { path: '/change-password', set: ['newPassword'], verify: ['currentPassword'] },
  { path: '/delete-user', set: [], verify: ['password'] },
  { path: '/two-factor/disable', set: [], verify: ['password'] },
  { path: '/two-factor/enable', set: [], verify: ['password'] },
  { path: '/two-factor/generate-backup-codes', set: [], verify: ['password'] },
  { path: '/two-factor/get-totp-uri', set: [], verify: ['password'] },
  { path: '/verify-password', set: [], verify: ['password'] },
];

/**
 * Passkey paths that generate challenges
 */
const PASSKEY_GENERATE_PATHS = ['/passkey/generate-register-options', '/passkey/generate-authenticate-options'];

/**
 * Passkey paths that verify challenges
 */
const PASSKEY_VERIFY_PATHS = ['/passkey/verify-registration', '/passkey/verify-authentication'];

/**
 * Middleware that forwards Better Auth API requests to the native Better Auth handler.
 *
 * This middleware handles ALL Better Auth plugin functionality directly:
 * - Passkey/WebAuthn (registration, authentication, management)
 * - Two-Factor Authentication (TOTP enable, disable, verify)
 * - Social Login OAuth flows
 * - Magic link authentication
 * - Email verification
 *
 * For JWT mode (cookieless), this middleware provides an adapter for Passkey challenges:
 * 1. On generate: Extracts Better Auth's verificationToken from Set-Cookie and stores mapping
 * 2. On verify: Injects verificationToken as cookie so Better Auth can find the challenge
 *
 * This approach maintains full compatibility with Better Auth's internal mechanisms.
 */
@Injectable()
export class CoreBetterAuthApiMiddleware implements NestMiddleware {
  private readonly logger = new Logger(CoreBetterAuthApiMiddleware.name);
  private readonly isProd = isProduction();
  private loggedChallengeStorageMode = false;
  private cookieHelper?: BetterAuthCookieHelper;

  constructor(
    private readonly betterAuthService: CoreBetterAuthService,
    @Optional() private readonly challengeService?: CoreBetterAuthChallengeService,
    @Optional() private readonly userMapper?: CoreBetterAuthUserMapper,
  ) {}

  /**
   * Brings a native reset route's password to the same shape sign-in will present, and
   * returns that value so the legacy mirror can reuse it.
   *
   * Returns `undefined` when this is not a password-setting route or the body carries no
   * password — both mean "leave the request untouched".
   *
   * @throws BadRequestException when a plaintext password violates the configured length policy
   */
  protected normalizeResetPassword(req: Request, relativePath: string): string | undefined {
    // Trailing slashes and case are normalized before matching. Express does not collapse a
    // trailing slash on `originalUrl`, and Better-Auth's own router is more permissive than
    // `===` — so a variant it accepts but this table does not would silently skip BOTH the
    // normalization and the legacy mirror, i.e. reproduce the exact lockout this method exists
    // to prevent, through a URL shape rather than a code change.
    const normalizedPath = normalizeIamRoutePath(relativePath);
    const route = PASSWORD_RESET_PATHS.find((entry) => normalizedPath === entry.path);
    if (!route) {
      return undefined;
    }

    if (!this.userMapper) {
      // Fail LOUD rather than open. Today every module variant that provides this middleware
      // also provides the mapper, so this is unreachable — but silently forwarding an
      // un-normalized password stores `scrypt(plaintext)` against a sign-in that checks
      // `scrypt(sha256(...))`, and the user is locked out with the password they just chose.
      // A guard on a correctness-critical step must not degrade quietly.
      this.logger.error(
        `No CoreBetterAuthUserMapper available — the password on ${relativePath} is NOT normalized. ` +
          'Better-Auth will store scrypt(plaintext) while sign-in checks scrypt(sha256(...)), ' +
          'locking the account out with its new password.',
      );
      return undefined;
    }

    const submitted = req.body?.[route.field];
    if (!submitted || typeof submitted !== 'string') {
      return undefined;
    }

    this.assertResetPasswordLength(submitted);

    const normalized = this.userMapper.normalizePasswordForIam(submitted);
    // `toWebRequest` serializes `req.body`, so writing it back here is what Better-Auth
    // actually hashes.
    req.body[route.field] = normalized;
    return normalized;
  }

  /**
   * `POST /revoke-session` with `{ sessionId }` (12.7.0): `list-sessions` hands out session ids and no tokens, so a
   * client names the session to end by its id. Better-Auth's route takes `{ token }` only; this looks the token up among
   * the sessions of the signed-in user ({@link CoreBetterAuthService.sessionTokenOfUser}) and puts it into the body.
   *
   * An id that is unknown or belongs to another user becomes an empty token: Better-Auth then revokes nothing and
   * answers as it does for a foreign token, so the answer says nothing about other users' sessions. A body that
   * already carries a `token` is left as it is (revoking by token keeps working).
   */
  protected async resolveRevokeSessionId(req: Request, relativePath: string): Promise<void> {
    if (req.method !== 'POST' || normalizeIamRoutePath(relativePath) !== '/revoke-session') {
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const sessionId = body?.sessionId;
    if (!body || typeof sessionId !== 'string' || !sessionId || (typeof body.token === 'string' && body.token)) {
      return;
    }
    const caller = req as unknown as {
      betterAuthSession?: { session?: { userId?: unknown }; user?: { id?: unknown } };
      betterAuthUser?: { id?: unknown };
    };
    // The id the sessions are stored under, from the caller's own session (12.7.2, DEV-4133). `user.id` is not it for
    // every user: the session lookup prefers a STORED `id`, and the legacy migration (`migrateAccountToIam()`) writes
    // one of its own next to `_id`, which is what every session references — so a migrated user's sessions were never
    // found and nothing was revoked. The ownership check stays in sessionTokenOfUser().
    const sessionUserId = caller.betterAuthSession?.session?.userId;
    const userId =
      (typeof sessionUserId === 'string' && sessionUserId ? sessionUserId : undefined) ??
      caller.betterAuthSession?.user?.id ??
      caller.betterAuthUser?.id;
    const token =
      typeof userId === 'string' && userId
        ? await this.betterAuthService.sessionTokenOfUser(userId, sessionId)
        : undefined;
    const { sessionId: _sessionId, ...rest } = body;
    req.body = { ...rest, token: token ?? '' };
  }

  /**
   * Brings every other password a native route carries (see {@link PASSWORD_FIELD_PATHS}) to the shape the
   * stored credential was written in. Matched like {@link normalizeResetPassword}: exact, after trimming a
   * trailing slash and lower-casing.
   *
   * @throws BadRequestException when a plaintext NEW password violates the configured length policy
   */
  protected normalizeNativePasswords(req: Request, relativePath: string): void {
    const normalizedPath = normalizeIamRoutePath(relativePath);
    const route = PASSWORD_FIELD_PATHS.find((entry) => normalizedPath === entry.path);
    if (!route || !this.userMapper) {
      // A missing mapper is reported by normalizeResetPassword() for the routes where it locks accounts out.
      return;
    }
    for (const field of [...route.verify, ...route.set]) {
      const submitted = req.body?.[field];
      if (!submitted || typeof submitted !== 'string') {
        continue;
      }
      if (route.set.includes(field)) {
        this.assertResetPasswordLength(submitted);
      }
      req.body[field] = this.userMapper.normalizePasswordForIam(submitted);
    }
  }

  /**
   * Enforces the configured password length on the value the CLIENT actually sent.
   *
   * Better-Auth checks `minPasswordLength`/`maxPasswordLength` against the body it receives —
   * and by then this middleware has replaced it with a 64-character sha256, so both bounds
   * always pass. Without this check there would be no server-side minimum password length on
   * any reset path at all.
   *
   * An already-hashed value carries no length information, so it cannot be checked here. That
   * limit is real and belongs in the client; it is stated in the migration guide rather than
   * pretended away.
   */
  protected assertResetPasswordLength(submitted: string): void {
    if (/^[a-f0-9]{64}$/i.test(submitted)) {
      return;
    }

    // The bounds live on the Better-Auth passthrough (`betterAuth.options.emailAndPassword`),
    // not on the framework's own typed block — so they are read defensively. The fallbacks are
    // Better-Auth's own defaults, which is what applied before this check existed.
    const passthrough = (this.betterAuthService.getConfig()?.options as Record<string, any> | undefined)
      ?.emailAndPassword;
    const min = typeof passthrough?.minPasswordLength === 'number' ? passthrough.minPasswordLength : 8;
    const max = typeof passthrough?.maxPasswordLength === 'number' ? passthrough.maxPasswordLength : 128;

    if (submitted.length < min || submitted.length > max) {
      throw new BadRequestException(`Password must be between ${min} and ${max} characters`);
    }
  }

  /**
   * Gets or creates the cookie helper instance.
   * Lazy initialization because betterAuthService may not be fully initialized in constructor.
   *
   * Note: Legacy cookie is not enabled in middleware. The middleware only needs to set
   * the native Better-Auth cookie. Secret is required for cookie signing (Passkey/2FA).
   * `env` is read via the frozen ConfigService snapshot so the `secure` flag covers staging.
   */
  private getCookieHelper(): BetterAuthCookieHelper {
    if (!this.cookieHelper) {
      const config = this.betterAuthService.getConfig();
      const env = ConfigService.configFastButReadOnly?.env as string | undefined;
      this.cookieHelper = createCookieHelper(
        this.betterAuthService.getBasePath(),
        {
          domain: this.betterAuthService.getCookieDomain(),
          env,
          legacyCookieEnabled: false, // Middleware doesn't need legacy cookie
          secret: config?.secret, // Required for cookie signing
          secureTransport: this.betterAuthService.usesSecureCookies?.() === true, // Same `Secure` rule as Better-Auth
        },
        this.logger,
      );
    }
    return this.cookieHelper;
  }

  /**
   * The passkey challenge cookie as Better-Auth names it: the configured key under the instance's cookie prefix
   * (`iam.better-auth-passkey` by default). Asked from Better-Auth itself, so the prefix the session cookie follows
   * (`COOKIE_PREFIX`, the base path) applies here too.
   */
  protected async passkeyChallengeCookieName(authInstance: unknown): Promise<string> {
    const key = this.challengeService?.getCookieName() || 'better-auth-passkey';
    const context = await (authInstance as { $context?: Promise<any> }).$context;
    return context?.createAuthCookie?.(key)?.name ?? key;
  }

  /**
   * Check if database challenge storage should be used.
   * This is checked dynamically because the ChallengeService initializes in onModuleInit.
   */
  private useDbChallengeStorage(): boolean {
    const enabled = this.challengeService?.isEnabled() ?? false;
    if (enabled && !this.loggedChallengeStorageMode) {
      this.logger.log('Passkey challenge storage: database (JWT mode compatible)');
      this.loggedChallengeStorageMode = true;
    }
    return enabled;
  }

  async use(req: Request, res: ExpressResponse, next: NextFunction) {
    // Skip if Better-Auth is not enabled
    if (!this.betterAuthService.isEnabled()) {
      return next();
    }

    const basePath = this.betterAuthService.getBasePath();
    // The path Better-Auth will ROUTE, not the one the client wrote (12.8.1): the forwarded Web Request is built with
    // `new URL(originalUrl, baseUrl)` (toWebRequest()), which resolves `.`, `..` and `%2e` segments. Compared raw,
    // `/iam/sign-up/%2e/email` counted as "not a controller path" while Better-Auth's own sign-up served it — past the
    // controller's checks and every project override. CoreBetterAuthPathGuardMiddleware refuses such a path before this
    // runs; deciding on the canonical path keeps this middleware right where the guard is not registered, as the rate
    // limiter does.
    const requestPath = canonicalRequestPath(req.originalUrl || req.url || req.path);

    // Only handle requests that start with the Better Auth base path
    if (!requestPath.startsWith(basePath)) {
      return next();
    }

    this.logger.debug(`API Middleware handling: ${req.method} ${requestPath}`);

    // Get the path relative to the base path
    const relativePath = requestPath.slice(basePath.length);

    // Skip paths that are handled by CoreBetterAuthController (nest-server-specific logic).
    // All other paths (Passkey, 2FA, etc.) go directly to Better Auth's native handler.
    if (isControllerHandledPath(relativePath)) {
      return next();
    }

    // Get the Better Auth instance
    const authInstance = this.betterAuthService.getInstance();
    if (!authInstance) {
      this.logger.warn('Better Auth instance not available');
      return next();
    }

    this.logger.debug(`Forwarding to Better Auth handler: ${req.method} ${requestPath}`);

    try {
      // Check if this is a passkey request that needs DB challenge handling
      const useDbStorage = this.useDbChallengeStorage();
      const isPasskeyGenerate = useDbStorage && PASSKEY_GENERATE_PATHS.some((p) => relativePath === p);
      const isPasskeyVerify = useDbStorage && PASSKEY_VERIFY_PATHS.some((p) => relativePath === p);

      // Extract session token from cookies or Authorization header.
      // In JWT mode, extractSessionToken correctly returns null for JWTs.
      // Fall back to the session resolved by CoreBetterAuthMiddleware (which
      // resolves a JWT to its own DB session via getJwtSession()).
      let sessionToken = extractSessionToken(req, basePath);
      if (!sessionToken) {
        const betterAuthReq = req as any;
        if (betterAuthReq.betterAuthSession?.session?.token) {
          sessionToken = betterAuthReq.betterAuthSession.session.token;
        }
      }

      // Get config for cookie signing
      const config = this.betterAuthService.getConfig();
      const cookieName =
        isPasskeyGenerate || isPasskeyVerify ? await this.passkeyChallengeCookieName(authInstance) : '';

      // For passkey verify requests with DB storage, inject the verificationToken as a cookie
      let challengeIdToDelete: string | undefined;
      if (isPasskeyVerify && this.challengeService) {
        const challengeId = req.body?.challengeId;
        this.logger.debug(
          `Passkey verify: challengeId=${challengeId ? `${challengeId.substring(0, 8)}...` : 'MISSING'}, body keys=${Object.keys(req.body || {}).join(', ')}`,
        );
        if (challengeId) {
          const verificationToken = await this.challengeService.getVerificationToken(challengeId);
          if (verificationToken) {
            // Sign the verificationToken and inject it as a cookie
            const signedToken = signCookieValue(verificationToken, config.secret || '');

            // Add the challenge cookie to the request headers
            const existingCookies = req.headers.cookie || '';
            req.headers.cookie = existingCookies
              ? `${existingCookies}; ${cookieName}=${signedToken}`
              : `${cookieName}=${signedToken}`;

            challengeIdToDelete = challengeId;

            this.logger.debug(`Injected verificationToken for passkey verification`);
          } else {
            // Challenge mapping not found - let Better Auth handle the error
            this.logger.debug(`Challenge mapping not found: ${challengeId.substring(0, 8)}...`);
          }
        }
      }

      // The verification link carries Better-Auth's token sealed (it is a readable JWT with the address in it);
      // Better-Auth verifies the token it signed, so open it before the request is built.
      await this.openVerificationLinkToken(req, relativePath);

      // Put a reset password into the shape sign-in expects BEFORE the body is
      // serialized, and keep the value for the legacy mirror below.
      const resetPassword = this.normalizeResetPassword(req, relativePath);
      // …and every password a non-reset native route carries (2FA, change-password, delete-user, …).
      this.normalizeNativePasswords(req, relativePath);
      // `list-sessions` hands out ids, no tokens: revoke-session takes the id (12.7.0)
      await this.resolveRevokeSessionId(req, relativePath);

      // Convert Express request to Web Standard Request with proper cookie signing
      const webRequest = await toWebRequest(req, {
        basePath,
        baseUrl: this.betterAuthService.getBaseUrl(),
        logger: this.logger,
        secret: config.secret,
        sessionToken,
      });

      // Call Better Auth's native handler.
      //
      // For a reset, the call is wrapped so that `emailAndPassword.onPasswordReset` — which
      // Better-Auth invokes inside this call, and which is told WHICH user was reset but not
      // to WHAT — can read the new password and mirror it into the legacy store. The context
      // lives exactly as long as the handler call, so no other request can observe it.
      const rawResponse = resetPassword
        ? await runWithResetPassword(resetPassword, () => authInstance.handler(webRequest))
        : await authInstance.handler(webRequest);

      // The single choke point for every error exit below. Each later branch acts only on
      // `response.ok`, so rewriting failures HERE reaches all of them without touching any — and
      // without a second place that has to remember to do it. Successful responses are returned
      // by identity, so nothing on the happy path changes shape.
      const response = await wrapBetterAuthErrorResponse(rawResponse);

      this.logger.debug(`Better Auth handler response: ${response.status}`);

      // For passkey generate requests with DB storage, extract verificationToken and store mapping
      if (isPasskeyGenerate && response.ok && this.challengeService) {
        // Extract verificationToken from Set-Cookie header
        const setCookieHeaders = response.headers.getSetCookie?.() || [];
        let verificationToken: null | string = null;

        for (const cookieHeader of setCookieHeaders) {
          if (cookieHeader.startsWith(`${cookieName}=`)) {
            // Extract the cookie value (before the first semicolon and after the equals sign)
            const cookieValue = cookieHeader.split(';')[0].split('=')[1];
            // URL decode and extract the token part (before the signature dot)
            const decodedValue = decodeURIComponent(cookieValue);
            // The signed cookie format is: value.signature
            verificationToken = decodedValue.split('.')[0];
            break;
          }
        }

        if (verificationToken) {
          // Clone the response to read the body
          const responseClone = response.clone();
          const responseBody = await responseClone.json();

          // Get user ID from response or session
          const userId = responseBody?.user?.id || sessionToken || 'anonymous';
          const type = relativePath.includes('register') ? 'registration' : 'authentication';

          // Store the mapping: challengeId → verificationToken
          const challengeId = await this.challengeService.storeChallengeMapping(
            verificationToken,
            userId,
            type as 'authentication' | 'registration',
          );

          // Add challengeId to the response body
          const enhancedBody = {
            ...responseBody,
            challengeId,
          };

          // Create new headers WITHOUT the Set-Cookie for the passkey challenge
          // (we don't want cookies in JWT mode)
          const newHeaders = new Headers();
          response.headers.forEach((value, key) => {
            if (key.toLowerCase() !== 'set-cookie') {
              newHeaders.set(key, value);
            }
          });
          // Re-add non-passkey Set-Cookie headers
          for (const cookieHeader of setCookieHeaders) {
            if (!cookieHeader.startsWith(`${cookieName}=`)) {
              newHeaders.append('Set-Cookie', cookieHeader);
            }
          }

          // Create a new response with the enhanced body and filtered headers
          const enhancedResponse = new Response(JSON.stringify(enhancedBody), {
            headers: newHeaders,
            status: response.status,
            statusText: response.statusText,
          });

          this.logger.debug(`Stored challenge mapping with ID: ${challengeId.substring(0, 8)}...`);

          // Send the enhanced response
          await this.betterAuthService.sendBetterAuthResponse(res, enhancedResponse, {
            requestSessionToken: sessionToken,
          });

          return;
        } else {
          this.logger.warn('Could not extract verificationToken from Set-Cookie header');
        }
      }

      // Clean up the used challenge mapping only after SUCCESSFUL verification
      // On failure, keep the challenge so the user can retry with a different passkey
      if (challengeIdToDelete && this.challengeService && response.ok) {
        await this.challengeService.deleteChallengeMapping(challengeIdToDelete);
      } else if (challengeIdToDelete && !response.ok) {
        this.logger.debug(`Keeping challenge mapping after failed verification (status=${response.status}) for retry`);
      }

      // For successful passkey verify-authentication:
      // 1. Set session cookie for consistent cookie handling
      // 2. Enrich response with user data (Better Auth's passkey plugin only returns { session })
      if (relativePath === '/passkey/verify-authentication' && response.ok) {
        this.getCookieHelper().setSessionCookiesFromWebResponse(res, response);

        // Better Auth's @better-auth/passkey plugin returns { session } without user data
        // (despite OpenAPI spec declaring both session and user in response).
        // Enrich the response with user data so the frontend can set auth state.
        try {
          const responseClone = response.clone();
          const responseBody = await responseClone.json();

          if (responseBody?.session?.userId && !responseBody.user) {
            const context = await authInstance.$context;
            const user = await context.internalAdapter.findUserById(responseBody.session.userId);

            if (user) {
              const enrichedBody = {
                ...responseBody,
                user: {
                  createdAt: user.createdAt,
                  email: user.email,
                  emailVerified: user.emailVerified,
                  id: user.id,
                  name: user.name,
                },
              };

              // Create enriched response preserving original headers
              const newHeaders = new Headers();
              response.headers.forEach((value, key) => {
                if (key.toLowerCase() !== 'content-encoding' && key.toLowerCase() !== 'transfer-encoding') {
                  newHeaders.set(key, value);
                }
              });
              newHeaders.set('content-type', 'application/json');

              const enrichedResponse = new Response(JSON.stringify(enrichedBody), {
                headers: newHeaders,
                status: response.status,
                statusText: response.statusText,
              });

              this.logger.debug('Enriched passkey verify response with user data');
              await this.betterAuthService.sendBetterAuthResponse(res, enrichedResponse, {
                requestSessionToken: sessionToken,
              });
              return;
            }
          }
        } catch (enrichError) {
          this.logger.debug(
            `Could not enrich passkey response: ${enrichError instanceof Error ? enrichError.message : 'unknown'}`,
          );
          // Fall through to send original response
        }
      }

      // If Better Auth returned 404, the path is not handled by Better Auth.
      // Call next() to let NestJS controllers handle it (e.g., custom controller endpoints).
      if (response.status === 404) {
        return next();
      }

      // Convert Web Standard Response to Express response, through the token policy (12.6.1): a forwarded route must
      // not hand out what the framework's own sign-in would not
      await this.betterAuthService.sendBetterAuthResponse(res, response, { requestSessionToken: sessionToken });
    } catch (error) {
      // A database outage answers 503 through DatabaseUnavailableFilter (12.16.0)
      rethrowDatabaseOutage(error);
      // A refused request (the password length policy) is an answer, not a handler failure. Nest's middleware
      // proxy hands a thrown exception to the exception filters, so it is rendered like the same refusal from a
      // controller: 400 with its message, and no ERROR line. Answering it here as a 500 told the client nothing.
      if (error instanceof HttpException) {
        throw error;
      }

      // Log error with appropriate detail level
      if (this.isProd) {
        this.logger.error('Better Auth handler error');
      } else {
        this.logger.error(`Better Auth handler error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }

      // Send error response if headers not sent
      if (!res.headersSent) {
        const message = this.isProd ? 'Authentication error' : error instanceof Error ? error.message : 'Unknown error';
        res.status(500).json({
          error: 'Authentication handler error',
          message,
        });
      }
    }
  }

  /**
   * Replace the sealed token of a verification link (`GET /verify-email?token=…`) by the token Better-Auth signed, so
   * Better-Auth verifies it unchanged (core-better-auth-verification-link.helper.ts). A plain token (a link mailed
   * before the seal) and a value that does not open go on as they are: Better-Auth answers the latter like any
   * invalid token.
   */
  protected async openVerificationLinkToken(req: Request, relativePath: string): Promise<void> {
    if (relativePath !== '/verify-email') {
      return;
    }
    const sealed = new URL(req.originalUrl || req.url, 'http://local').searchParams.get('token');
    if (!sealed) {
      return;
    }
    const secret = (await this.betterAuthService.getInstance()?.$context)?.secret;
    const opened = secret ? await openVerificationToken(secret, sealed) : undefined;
    if (!opened || opened === sealed) {
      return;
    }
    const withToken = (url: string): string => {
      const parsed = new URL(url, 'http://local');
      parsed.searchParams.set('token', opened);
      return `${parsed.pathname}${parsed.search}`;
    };
    req.originalUrl = withToken(req.originalUrl || req.url);
    req.url = withToken(req.url);
  }
}
