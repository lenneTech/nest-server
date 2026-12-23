import { passkey } from '@better-auth/passkey';
import { Logger } from '@nestjs/common';
import { betterAuth, BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { generateRandomString, symmetricEncrypt } from 'better-auth/crypto';
import { jwt, openAPI, twoFactor } from 'better-auth/plugins';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { inspect } from 'util';

import {
  isCookiesEnabled,
  isLocalEnv,
  resolveServerUrls,
  strippedApiHostname,
} from '../../common/helpers/cookies.helper.js';
import { revalidateWsConnectionsOf } from '../../common/helpers/graphql-ws-connection.helper.js';
import { maskEmail } from '../../common/helpers/logging.helper.js';
import { IBetterAuth, ICookiesConfig, ICorsConfig } from '../../common/interfaces/server-options.interface.js';
import { ConfigService } from '../../common/services/config.service.js';
import { detectCookiePrefixDrift, resolveBetterAuthCookiePrefix } from './better-auth-cookie-prefix.helper.js';
import { withSqlStorage } from './better-auth-sql.helper.js';
import { assertJwksRotation } from './core-better-auth-jwks.helper.js';
import { isBetterAuthJwtEnabled } from './core-better-auth-jwt-default.helper.js';
import { jwtSessionEnded } from './core-better-auth-jwt-session.cache.js';
import { noteBetterAuthDatabaseOutage } from './core-better-auth-outage.helper.js';
import { projectProvidesOpenApiPlugin } from './core-better-auth-openapi.helper.js';
import { normalizeBetterAuthSecrets } from './core-better-auth-signing-secret.helper.js';
import {
  isPasskeyConfigured,
  isTwoFactorConfigured,
  signInFactorsOffWithoutPassword,
} from './core-better-auth-sign-in-factors.helper.js';
import {
  isOtpWithheldFromTotpUser,
  type ResolvedTwoFactorMethods,
  resolveTwoFactorMethods,
} from './core-better-auth-two-factor.helper.js';
import { requireBetterAuthMongoAdapter } from '../../common/persistence/mongo/mongo-packages.js';

/**
 * Type for better-auth instance with plugins
 */
export type BetterAuthInstance = ReturnType<typeof betterAuth>;

/**
 * Shared logger for all functions in this config module
 */
const logger = new Logger('BetterAuthConfig');

/** Better-Auth's own runtime messages ("Invalid password", blocked CSRF attempts, …). */
const betterAuthRuntimeLogger = new Logger('BetterAuth');

/**
 * Better-Auth's `logger.log` handler: its messages go through Nest's logger, so they carry a context and honour
 * the application's log levels and JSON mode instead of being printed by Better-Auth's own console logger.
 * Better-Auth still filters by its `level` (default `warn`) before calling this, so what is logged is unchanged.
 */
function logThroughNest(level: 'debug' | 'error' | 'info' | 'warn', message: string, ...args: unknown[]): void {
  const detail = args.length ? ` ${args.map(formatBetterAuthLogArg).join(' ')}` : '';
  const line = `${message}${detail}`;
  if (level === 'error') {
    // A database outage inside one of Better-Auth's own routes reaches nest-server only here (12.16.0)
    noteBetterAuthDatabaseOutage(args);
    betterAuthRuntimeLogger.error(line);
  } else if (level === 'warn') {
    betterAuthRuntimeLogger.warn(line);
  } else if (level === 'info') {
    betterAuthRuntimeLogger.log(line);
  } else {
    betterAuthRuntimeLogger.debug(line);
  }
}

/**
 * One argument of a Better-Auth log call as text. Better-Auth passes caught errors here ("Failed to run background
 * task:", e) — `JSON.stringify` turns an `Error` into `{}`, which threw away the message and stack its own console
 * logger used to print. A plain object stays compact JSON; one that cannot be serialized (a circular reference)
 * falls back to `inspect()` instead of making the logger throw inside Better-Auth's error handling.
 */
function formatBetterAuthLogArg(arg: unknown): string {
  if (typeof arg === 'string') {
    return arg;
  }
  if (arg instanceof Error) {
    return arg.stack ?? `${arg.name}: ${arg.message}`;
  }
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return inspect(arg, { breakLength: Infinity, depth: 3 });
  }
}

// ---------------------------------------------------------------------------
// Performance-optimized password hashing using Node.js native crypto.scrypt
//
// Better-Auth's default uses @noble/hashes scrypt which runs on the main
// event loop. Under concurrent load this blocks all requests while hashing.
// Node.js crypto.scrypt() offloads the work to the libuv thread pool,
// allowing the event loop to remain responsive.
//
// Parameters match Better-Auth's defaults exactly:
//   N=16384, r=16, p=1, dkLen=64, 16-byte salt
// ---------------------------------------------------------------------------

const SCRYPT_PARAMS = { maxmem: 128 * 16384 * 16 * 2, N: 16384, p: 1, r: 16 };
const SCRYPT_KEY_LENGTH = 64;

/**
 * Generates a cryptographically secure random secret.
 * Used as fallback when no BETTER_AUTH_SECRET is configured.
 *
 * NOTE: This secret is generated at server startup, meaning:
 * - All existing sessions become invalid on server restart
 * - This is acceptable for development environments
 * - For production, ALWAYS set BETTER_AUTH_SECRET to maintain sessions across restarts
 */
function generateSecureSecret(): string {
  return crypto.randomBytes(32).toString('base64');
}

/**
 * Hash a password using Node.js native crypto.scrypt (libuv thread pool).
 * Output format matches Better-Auth: "salt:hash" (both hex encoded).
 */
export async function nativeScryptHash(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const normalized = password.normalize('NFKC');
  const key = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(normalized, salt, SCRYPT_KEY_LENGTH, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
  return `${salt}:${key.toString('hex')}`;
}

/**
 * Verify a password against a Better-Auth scrypt hash using Node.js native crypto.scrypt.
 *
 * Exported so tests can ask the PRODUCT whether a stored credential accepts a password, rather
 * than re-declaring the scrypt parameters next to their assertion. A copy drifts silently: change
 * a parameter here and the copy derives a different key, turning every affected assertion into a
 * red with a misleading diagnosis — or, if both drift compatibly, into a green for the wrong
 * reason.
 */
export async function nativeScryptVerify(data: { hash: string; password: string }): Promise<boolean> {
  const [salt, storedKey] = data.hash.split(':');
  if (!salt || !storedKey) return false;
  const normalized = data.password.normalize('NFKC');
  const key = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(normalized, salt, SCRYPT_KEY_LENGTH, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
  return crypto.timingSafeEqual(key, Buffer.from(storedKey, 'hex'));
}

/**
 * Cached auto-generated secret for the current server instance.
 * Generated once at a module load to ensure consistency within a single run.
 */
let cachedAutoGeneratedSecret: null | string = null;

/**
 * Cached project app name for the current server instance.
 * Read once from package.json to avoid repeated file reads.
 */
let cachedProjectAppName: null | string = null;

export interface CreateBetterAuthOptions {
  /**
   * Better-auth configuration from server options
   */
  config: IBetterAuth;

  /**
   * MongoDB database instance
   * Note: Uses 'any' type to handle version incompatibilities between
   * mongoose's bundled mongodb types and the project's mongodb package.
   * At runtime, this is a mongodb.Db instance. Unused when `sqlPool` is set.
   */
  db: any;

  /**
   * Fallback secrets to try if no betterAuth.secret is configured.
   * The array is iterated and the first valid secret (≥32 chars) is used.
   * If no valid secret is found, an auto-generated secret is used.
   *
   * Typical usage: Pass existing secrets from your config (e.g., jwt.secret)
   * for backwards compatibility.
   *
   * @example
   * ```typescript
   * fallbackSecrets: [config.jwt?.secret, config.jwt?.refresh?.secret]
   * ```
   */
  fallbackSecrets?: (string | undefined)[];

  /**
   * Callback for when email is verified (to sync verifiedAt)
   * Injected from CoreBetterAuthModule
   */
  onEmailVerified?: OnEmailVerifiedCallback;

  /**
   * Callback invoked after a password reset has been written to the IAM credential.
   * Injected from CoreBetterAuthModule to mirror the new password into the legacy store,
   * so a deployment running both systems does not end up with two different passwords.
   */
  onPasswordReset?: OnPasswordResetCallback;

  /**
   * Callback for sending the password-reset email.
   * Injected from CoreBetterAuthModule to use NestJS services.
   *
   * When provided, it is wired into Better-Auth's
   * `emailAndPassword.sendResetPassword` hook, which is what ENABLES the native
   * `POST /iam/request-password-reset` flow. Without a callback Better-Auth
   * answers `RESET_PASSWORD_DISABLED` and no reset mail is ever sent — a
   * password-reset page that cannot work, and users locked out for good.
   */
  sendResetPasswordEmail?: SendResetPasswordEmailCallback;

  /**
   * Callback for mailing a two-factor sign-in code (`betterAuth.twoFactor.otp`, 12.20.1).
   * Injected from CoreBetterAuthModule to use NestJS services. Without it e-mail codes stay off, whatever the
   * configuration says: Better-Auth refuses `send-otp` without a sender.
   */
  sendTwoFactorOtpEmail?: SendTwoFactorOtpEmailCallback;

  /**
   * Callback for sending verification email
   * Injected from CoreBetterAuthModule to use NestJS services
   */
  sendVerificationEmail?: SendVerificationEmailCallback;

  /**
   * Server-level app/frontend URL (from IServerOptions.appUrl).
   * Used for Passkey origin and CORS trustedOrigins.
   */
  serverAppUrl?: string;

  /**
   * Server-level base URL (from IServerOptions.baseUrl).
   * Used as fallback for betterAuth.baseUrl.
   */
  serverBaseUrl?: string;

  /**
   * Server-level CORS configuration (from IServerOptions.cors).
   * Used to align BetterAuth's trustedOrigins with the server-level CORS config.
   *
   * @since 11.25.0
   */
  serverCorsConfig?: boolean | ICorsConfig;

  /**
   * Server-level cookie configuration (from IServerOptions.cookies). Decides whether an unset `jwt` switches the JWT
   * plugin on (`isBetterAuthJwtEnabled()`, 12.16.0); without it the configuration ConfigService holds is read.
   *
   * @since 12.16.0
   */
  serverCookiesConfig?: boolean | ICookiesConfig;

  /**
   * Server environment (from IServerOptions.env).
   * Used for local environment defaults.
   */
  serverEnv?: string;

  /**
   * The pool of the SQL data source the `users` table lives in, as `SqlDialect.foreignPool()` hands it out: the
   * application role's `pg` pool, or on MySQL / MariaDB its `mysql2` pool's promise wrapper. Set, Better-Auth runs its
   * built-in Kysely adapter on it instead of MongoDB, with the framework's ids and table and column names — see
   * `withSqlStorage()`.
   */
  sqlPool?: unknown;
}

/**
 * Callback for when email is verified
 * Injected from CoreBetterAuthModule to sync verifiedAt
 */
export type OnEmailVerifiedCallback = (userId: string) => Promise<void>;

/**
 * Callback for when a password reset has been APPLIED to the IAM credential.
 *
 * Injected from CoreBetterAuthModule so the new password can also be mirrored into the
 * legacy bcrypt store. Better-Auth reports only WHICH user was reset — the password
 * itself comes from `core-better-auth-password-reset.registry.ts`, which the API
 * middleware fills for the duration of the handler call.
 *
 * Fires for every native reset route (token, email-OTP, phone-number).
 */
/**
 * Combines the framework's `onPasswordReset` with a project-supplied one so neither is lost.
 *
 * Returns an empty object when there is nothing to install, so the caller can spread it
 * unconditionally without writing an `onPasswordReset: undefined` key — Better-Auth resolves
 * the hook by presence, and an explicitly-undefined key reads as "declared, does nothing".
 *
 * The framework hook runs FIRST and its failure does not prevent the project hook: they are
 * independent consequences of the same event, and one broken listener must not silently
 * cancel the other.
 */
function chainOnPasswordReset(base: unknown, override: unknown): { onPasswordReset?: OnPasswordResetCallback } {
  const baseHook = typeof base === 'function' ? (base as OnPasswordResetCallback) : undefined;
  const overrideHook = typeof override === 'function' ? (override as OnPasswordResetCallback) : undefined;

  if (!baseHook) {
    return overrideHook ? { onPasswordReset: overrideHook } : {};
  }
  if (!overrideHook) {
    return { onPasswordReset: baseHook };
  }

  return {
    onPasswordReset: async (data) => {
      const results = await Promise.allSettled([baseHook(data), overrideHook(data)]);
      const failure = results.find((result) => result.status === 'rejected');
      if (failure && failure.status === 'rejected') {
        throw failure.reason;
      }
    },
  };
}

export type OnPasswordResetCallback = (data: { user: { email?: string; id: string } }) => Promise<void>;

/**
 * Options for creating a better-auth instance
 */
/**
 * Callback for sending verification email
 * Injected from CoreBetterAuthModule to use NestJS services
 */
export interface AuthEmailCallbackOptions {
  /** The raw token, for consumers that build their own link. */
  token: string;

  /** The ready-made URL Better-Auth generated. */
  url: string;

  /** The user the mail is for. */
  user: { email: string; id: string; name?: null | string };
}

export type SendVerificationEmailCallback = (options: AuthEmailCallbackOptions) => Promise<void>;

/**
 * Sends the password-reset mail. Same shape as the verification callback —
 * `url` is the ready-made reset link Better-Auth generated, `token` the raw
 * token for consumers that build their own link.
 */
/**
 * Sends the password-reset mail.
 *
 * Naming note — the word order flips at this boundary, once and deliberately. Everything on the
 * Better-Auth side is `resetPassword` because Better-Auth's own option key is `sendResetPassword`;
 * everything on the NestJS service side is `passwordReset`
 * (`CoreBetterAuthEmailVerificationService.sendPasswordResetEmail`, `PASSWORD_RESET_TEMPLATE`,
 * `passwordResetBrevoTemplateId`) because that is how the feature is named in this framework's
 * config and templates. If you grep for one spelling and find half the feature, this is why.
 */
export type SendResetPasswordEmailCallback = (options: AuthEmailCallbackOptions) => Promise<void>;

/** What the two-factor code mail receives (12.20.1) */
export interface TwoFactorOtpEmailOptions {
  /** Minutes the code is valid (`betterAuth.twoFactor.otp.period`) */
  expiresInMinutes: number;

  /** The code. A secret until it is used: never log it outside a local environment */
  otp: string;

  /** The user the code is for */
  user: { email: string; id: string; name?: null | string };
}

/** Mails a two-factor sign-in code (`betterAuth.twoFactor.otp`, 12.20.1) */
export type SendTwoFactorOtpEmailCallback = (options: TwoFactorOtpEmailOptions) => Promise<void>;

/**
 * Invoke an auth-email send (verification / password-reset) fire-and-forget.
 *
 * Better-Auth recommends NOT awaiting these sends so the response time does not
 * leak whether an account exists (timing attack). The catch here is essential:
 * a rejected send (e.g. SMTP not configured / delivery failure) must never
 * become an unhandled promise rejection — that crashes the Node process (an
 * unverified sign-up + sign-in took the whole API down in dev). This wrapper
 * keeps the send non-blocking while routing every failure (sync throw or async
 * rejection) to `onError` instead. `onError` itself is guarded too: if the
 * handler throws, the error is swallowed rather than crashing the process.
 *
 * Do NOT remove this wrapper on the grounds that Better-Auth "already detaches". Verified against
 * better-auth 1.6.26 (`context/create-context.mjs:214`): `runInBackgroundOrAwait` detaches ONLY when
 * `advanced.backgroundTasks.handler` is configured, and `else await promise`. This framework does
 * not configure a handler, so without this wrapper Better-Auth would await the send — and the
 * response time would once again reveal whether the address exists.
 *
 * Deliberate divergence from Better-Auth's own mechanism: Better-Auth awaits
 * these callbacks via `runInBackgroundOrAwait` and offers
 * `advanced.backgroundTasks` as its native non-blocking path. That option is
 * global (it detaches ALL background tasks — OTP, invites, password reset, …)
 * and routes failures to Better-Auth's internal logger instead of the NestJS
 * logger, so this wrapper detaches only the sends the framework owns. Projects
 * can still opt into `advanced.backgroundTasks` via the `options` passthrough.
 */
export function sendAuthEmailSafely(send: () => unknown, onError: (error: unknown) => void): void {
  void Promise.resolve()
    .then(send)
    .catch((error) => {
      try {
        onError(error);
      } catch {
        // Last resort: the error handler itself failed. Swallowing here keeps
        // the no-unhandled-rejection guarantee — a throwing handler must not
        // crash the process this helper exists to protect.
      }
    });
}

/**
 * Shallow-merge `override` onto `base`, skipping keys whose override value is `undefined`.
 *
 * Distinct from a spread on purpose — see the call site in the `emailAndPassword` merge.
 */
function mergeDefined(base: unknown, override: unknown): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown> | undefined) };
  if (override && typeof override === 'object') {
    for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Better-Auth field type definition
 * Matches the DBFieldType from better-auth
 */
type BetterAuthFieldType = 'boolean' | 'date' | 'json' | 'number' | 'number[]' | 'string' | 'string[]';

/**
 * Normalized Passkey configuration with required fields
 */
interface NormalizedPasskeyConfig {
  authenticatorAttachment?: 'cross-platform' | 'platform';
  challengeStorage?: 'cookie' | 'database';
  challengeTtlSeconds?: number;
  origin: string;
  residentKey?: 'discouraged' | 'preferred' | 'required';
  rpId: string;
  rpName: string;
  userVerification?: 'discouraged' | 'preferred' | 'required';
  webAuthnChallengeCookie?: string;
}

/**
 * Result of Passkey configuration normalization
 */
interface PasskeyNormalizationResult {
  /**
   * Whether Passkey should be enabled after normalization
   */
  enabled: boolean;

  /**
   * Normalized Passkey configuration (with auto-detected values)
   */
  normalizedConfig: NormalizedPasskeyConfig | null;

  /**
   * Auto-detected trustedOrigins (to be merged with config)
   */
  trustedOrigins: null | string[];

  /**
   * What was auto-detected — information, logged at `log` level. Not a warning: auto-detection is the
   * intended default, and a WARN on every boot of every project trains people to ignore the real ones.
   */
  notices: string[];

  /**
   * Warnings generated during normalization (something needs attention, e.g. Passkey had to be disabled)
   */
  warnings: string[];
}

/**
 * Social provider configuration for better-auth: the three values the framework decides, plus every option the project
 * set on the provider (`tenantId`, `scope`, `prompt`, …), which Better-Auth reads itself.
 */
interface SocialProviderConfig {
  [option: string]: unknown;
  clientId: string;
  clientSecret: string;
  disableSignUp: boolean;
}

/**
 * User field configuration type for Better-Auth
 * Matches the DBFieldAttribute structure from better-auth
 */
interface UserFieldConfig {
  defaultValue?: unknown;
  fieldName?: string;
  /**
   * Whether a client may supply this field's value via Better-Auth's native input parsing
   * (sign-up create / update-user). When `false`, Better-Auth rejects client-supplied values
   * (throws FIELD_NOT_ALLOWED on update, silently substitutes the server default on create).
   * Defaults to `true` in Better-Auth when omitted. Used to lock server-managed fields
   * (e.g. `roles`) so authenticated users cannot self-set them.
   */
  input?: boolean;
  required?: boolean;
  type: BetterAuthFieldType;
}

/**
 * Validation result for configuration
 */
interface ValidationResult {
  errors: string[];
  resolvedSecret?: string;
  valid: boolean;
  warnings: string[];
}

/**
 * Creates a better-auth instance based on configuration
 *
 * @param options - Configuration options including betterAuth config and MongoDB connection
 * @returns Configured better-auth instance or null if not enabled
 * @throws Error if configuration validation fails
 */
export interface CreateBetterAuthResult {
  /** Resolved cookie domain for cross-subdomain cookies, or undefined if disabled */
  cookieDomain: string | undefined;
  /** The better-auth instance */
  instance: BetterAuthInstance;
}

/** The options `createBetterAuthInstance()` builds, before Better-Auth is constructed from them */
export interface BetterAuthOptionsResult {
  /** Resolved cookie domain for cross-subdomain cookies, or undefined if disabled */
  cookieDomain: string | undefined;
  /** What `betterAuth()` receives */
  options: Record<string, unknown>;
}

export function createBetterAuthInstance(options: CreateBetterAuthOptions): CreateBetterAuthResult | null {
  const built = buildBetterAuthOptions(options);
  return built ? instantiateBetterAuth(built) : null;
}

/** Construct Better-Auth from built options — a separate step so a SQL schema can be brought up to date in between */
export function instantiateBetterAuth(built: BetterAuthOptionsResult): CreateBetterAuthResult {
  // Type assertion needed for maximum flexibility - allows projects to use any Better-Auth option
  return { cookieDomain: built.cookieDomain, instance: betterAuth(built.options as any) };
}

/**
 * Better-Auth's options as `createBetterAuthInstance()` builds them, without constructing Better-Auth: on a SQL data
 * source its tables must exist before the instance does, because Better-Auth validates its schema as it starts and
 * reports every missing table as an error.
 */
export function buildBetterAuthOptions(options: CreateBetterAuthOptions): BetterAuthOptionsResult | null {
  const {
    config,
    db,
    fallbackSecrets,
    onEmailVerified,
    onPasswordReset,
    sendResetPasswordEmail,
    sendTwoFactorOtpEmail,
    sendVerificationEmail,
    serverCookiesConfig,
    serverEnv,
    sqlPool,
  } = options;

  // Return null only if better-auth is explicitly disabled
  // BetterAuth is enabled by default (zero-config)
  if (config?.enabled === false) {
    return null;
  }

  // Resolve URLs with auto-detection and local defaults
  const resolvedUrls = resolveUrls(options);

  // Log URL resolution warnings
  for (const warning of resolvedUrls.warnings) {
    logger.log(warning);
  }

  // Normalize Passkey configuration with auto-detection from resolved URLs
  // This must happen BEFORE validation to allow graceful degradation
  // Passkey is now AUTO-ACTIVATED by default (not opt-in)
  const passkeyNormalization = normalizePasskeyConfig(config, { resolvedUrls, serverEnv });

  // Auto-detected values are information; only what needs attention (Passkey disabled) is a warning.
  for (const notice of passkeyNormalization.notices) {
    logger.log(notice);
  }
  const factorsOffWithoutPassword = signInFactorsOffWithoutPassword(config);
  if (factorsOffWithoutPassword.length) {
    const names = factorsOffWithoutPassword.map((factor) => factor.name);
    const message =
      `${names.join(' and ')} off: sign-in runs through a provider alone (emailAndPassword.enabled: false, no plugin ` +
      'with a sign-in route of its own), so the provider alone decides who gets in. Switch them on explicitly with ' +
      `${names.map((name) => `${name}: true`).join(' / ')}.`;
    // A factor that carried settings of its own was meant to be on: say so loudly, since its users lose it
    if (factorsOffWithoutPassword.some((factor) => factor.configured)) {
      logger.warn(message);
    } else {
      logger.log(message);
    }
  }
  for (const warning of passkeyNormalization.warnings) {
    logger.warn(warning);
  }

  // Validate configuration (with fallback secrets for backwards compatibility)
  const validation = validateConfig(config, { fallbackSecrets, passkeyNormalization });

  // Log warnings
  for (const warning of validation.warnings) {
    logger.warn(warning);
  }

  // Throw on validation errors
  if (!validation.valid) {
    throw new Error(`BetterAuth configuration invalid: ${validation.errors.join('; ')}`);
  }

  // Build configuration components (pass normalized passkey config and resolved URLs)
  const jwtEnabled = isBetterAuthJwtEnabled(
    config.jwt,
    serverCookiesConfig ?? (ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined),
  );
  if (
    !jwtEnabled &&
    !isCookiesEnabled(
      serverCookiesConfig ?? (ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined),
    )
  ) {
    logger.warn(
      'cookies: false with betterAuth.jwt off: a client gets no credential it can keep. The lt web clients ' +
        '(@lenne.tech/nuxt-extensions, @lenne.tech/ng-base) authenticate with the JWT when cookies are off and ' +
        'cannot sign in. Remove betterAuth.jwt: false, or switch cookies on.',
    );
  }
  const plugins = buildPlugins(config, { jwtEnabled, passkeyNormalization, sendTwoFactorOtpEmail, serverEnv });
  const socialProviders = buildSocialProviders(config);
  const trustedOrigins = withMcpOAuthIssuerOrigin(
    buildTrustedOrigins(config, {
      passkeyNormalization,
      resolvedUrls,
      serverCorsConfig: options.serverCorsConfig,
    }),
    mcpOAuthIssuerOrigin(ConfigService.configFastButReadOnly),
  );
  const additionalFields = buildUserFields(config);
  const errorUrl = resolveErrorUrl(config.errorUrl, resolvedUrls.appUrl);

  // Resolve cross-subdomain cookies (Boolean Shorthand)
  const crossSubDomain = resolveCrossSubDomainCookies(config, resolvedUrls);
  if (crossSubDomain.enabled) {
    logger.log(`Cross-subdomain cookies enabled (domain: ${crossSubDomain.domain})`);
  }

  // Build email verification configuration
  const emailVerificationConfig = buildEmailVerificationConfig(config, { onEmailVerified, sendVerificationEmail });

  // Build the base Better-Auth configuration
  // Use resolved baseUrl (with local defaults) or fallback
  const basePath = config.basePath || '/iam';
  // Cookie prefix for Better-Auth's session cookies (e.g. 'iam.session_token').
  // COOKIE_PREFIX env (always wins) lets a project fully isolate its auth
  // cookies on a shared host; otherwise derived from basePath. The SAME pure
  // resolver is used by every session-cookie call site (service, controller,
  // web/cookie helpers) so the name stays in lockstep.
  const cookiePrefix = resolveBetterAuthCookiePrefix(basePath);
  // Operator visibility: make a non-default COOKIE_PREFIX override obvious in the
  // logs, and remind that the frontend must mirror it or auth will break.
  if ((process.env.COOKIE_PREFIX || '').trim()) {
    logger.log(
      `COOKIE_PREFIX override active → auth cookies use prefix "${cookiePrefix}" ` +
        `(e.g. "${cookiePrefix}.session_token"). The frontend NUXT_PUBLIC_COOKIE_PREFIX MUST match.`,
    );
  }

  // Better-Auth base URL (resolved localhost defaults → explicit config → fallback).
  const betterAuthBaseUrl = resolvedUrls.baseUrl || config.baseUrl || 'http://localhost:3000';
  // The `Secure` attribute Better-Auth WOULD derive for its cookies if `useSecureCookies`
  // were not pinned below: an `https://` baseURL is Better-Auth's own signal
  // (createCookieGetter → `baseURLString.startsWith('https://')`). We keep exactly this value so
  // the pinned `useSecureCookies: false` (needed for name alignment, see below) does not silently
  // strip `Secure` from the cookies Better-Auth's native handlers forward.
  const secureCookies = betterAuthBaseUrl.startsWith('https://');

  const sessionOptions = resolveSessionOptions(config);

  const rotationSecrets = normalizeBetterAuthSecrets(config.secrets);
  const betterAuthConfig: Record<string, unknown> = {
    // Through Nest's logger; a project's own `options.logger` is merged over it (see below).
    logger: { log: logThroughNest },
    advanced: {
      cookiePrefix,
      ...(crossSubDomain.enabled && {
        crossSubDomainCookies: { domain: crossSubDomain.domain, enabled: true },
      }),
      // Keep Better-Auth's NATIVE handlers on the SAME cookie name the
      // nest-server cookie helpers actually write. Those helpers always emit
      // the UNPREFIXED `<cookiePrefix>.session_token`. Better-Auth, left to its
      // own devices on an `https://` baseURL, auto-enables secure cookies AND
      // prefixes the name with `__Secure-`, so its native handlers (2FA
      // enable/disable, passkey register/list, backup codes, `/token`) look for
      // `__Secure-<cookiePrefix>.session_token` — a cookie that is never written
      // — and return `401 UNAUTHORIZED`, while the project's own session
      // resolver (which reads the unprefixed cookie) still returns a session: a
      // split-brain where `GET /iam/get-session` is 200 but every sensitive
      // Better-Auth endpoint is 401. Pinning `useSecureCookies: false` keeps the
      // native read path aligned with the cookie helper.
      useSecureCookies: false,
      // …BUT `useSecureCookies: false` also forces `secure: false` on EVERY cookie
      // Better-Auth sets (createCookieGetter → `secure: !!secureCookiePrefix`), and the
      // native handlers forward their `Set-Cookie` VERBATIM via `sendWebResponse`
      // (2FA verify, social callback, magic link, passkey) WITHOUT passing through the
      // cookie helper — so those session cookies would ship without `Secure` in
      // production. Restore the exact Secure flag Better-Auth itself would have derived
      // (an `https://` baseURL), keeping the unprefixed NAME while preserving the
      // `Secure` TRANSPORT flag. Only injected on https so http/local and a consumer's
      // own `options.advanced.useSecureCookies` override are left untouched.
      ...(secureCookies && { defaultCookieAttributes: { secure: true } }),
      // Better-Auth decides the origin check itself when this is unset: `isTest()` — `NODE_ENV === 'test'` or a
      // truthy `TEST` variable — switches it off, and with it the CSRF check (backward compatibility in
      // origin-check.mjs) and the validation of `callbackURL` / `redirectTo` against `trustedOrigins`. A deployed
      // stage named `test` is exactly that environment, so a password-reset mail carried any `redirectTo` a caller
      // chose — with a valid token, to the caller's page. Pinned for every environment that is not local / ci / e2e
      // (an unknown or missing name included). Those three keep Better-Auth's own decision: vitest sets `TEST=true`,
      // and pinning there would arm the check in every e2e suite of every project at once. A project's own
      // `options.advanced.disableOriginCheck` still wins (see the merge below).
      ...(!isLocalEnv(serverEnv) && { disableOriginCheck: false }),
    },
    basePath,
    baseURL: betterAuthBaseUrl,
    database: sqlPool ? undefined : (requireBetterAuthMongoAdapter()(db) as any),
    ...(sessionOptions && { session: sessionOptions }),
    // Enable email/password authentication by default (required by Better-Auth 1.x)
    // Can be disabled by setting config.emailAndPassword.enabled = false
    emailAndPassword: {
      // Defense in Depth: This native Better-Auth flag is the second layer.
      // The first layer is CoreBetterAuthService.ensureSignUpEnabled() which
      // runs in Controller/Resolver BEFORE the BetterAuth API is called and
      // returns a structured LTNS_0026 error. The native flag acts as a safety
      // net in case the custom check is bypassed (e.g., direct API calls).
      disableSignUp: config.emailAndPassword?.disableSignUp === true,
      enabled: config.emailAndPassword?.enabled !== false,
      password: {
        hash: nativeScryptHash,
        verify: nativeScryptVerify,
      },
      // Opt-in: a reset then also ends the sessions that already existed, which
      // is the point of resetting after a suspected takeover. Off by default so
      // the behaviour of existing deployments does not change under them.
      revokeSessionsOnPasswordReset: config.emailAndPassword?.revokeSessionsOnPasswordReset === true,
      // Presence of this hook is what turns the native password reset ON, so withholding it is the
      // only way to keep `POST /iam/request-password-reset` answering RESET_PASSWORD_DISABLED.
      //
      // Note what this condition does NOT buy: `CoreBetterAuthModule.createEmailVerificationCallbacks()`
      // always supplies a callback — the "no mail service" case is handled INSIDE it — so for every
      // consumer that goes through the module, the callback half is always true. An earlier comment
      // here claimed a mail-less server would keep answering RESET_PASSWORD_DISABLED; it would not.
      // `emailAndPassword.passwordReset: false` is the real off switch, for deployments whose reset
      // policy is support-mediated or SSO-primary.
      // Mirror an applied reset into the legacy bcrypt store.
      //
      // Without this, a deployment running Legacy Auth next to IAM keeps the OLD password
      // valid on the legacy path after a reset — including a reset somebody performed
      // BECAUSE the old password was compromised. Better-Auth tells us which user was
      // reset; the password comes from the API middleware via the reset registry.
      ...(onPasswordReset && {
        onPasswordReset: (async (data) => {
          try {
            await onPasswordReset(data);
          } catch (error) {
            // Never fail the reset itself: the IAM credential is already written, and
            // refusing the response would tell the user their reset did not work when it
            // half did. Report it instead.
            logger.error(
              `Failed to mirror the password reset to the legacy store: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }) satisfies OnPasswordResetCallback,
      }),

      // Mirrors the emailVerification.sendVerificationEmail wiring.
      ...(sendResetPasswordEmail &&
        config.emailAndPassword?.passwordReset !== false && {
          sendResetPassword: async (data: AuthEmailCallbackOptions) => {
            // Deliberately NOT awaited: Better-Auth answers the request the same
            // way whether or not the address exists, and awaiting the send would
            // leak that difference as response time. A failed send must still be
            // logged rather than crash the process — see sendAuthEmailSafely.
            sendAuthEmailSafely(
              () => sendResetPasswordEmail(data),
              (error) =>
                logger.error(
                  `Failed to send password-reset email: ${error instanceof Error ? error.message : String(error)}`,
                ),
            );
          },
        }),
    },
    // Where a failed OAuth flow without an error URL of its own lands (`resolveErrorUrl()`); a project's own
    // `options.onAPIError` is merged over it (see below).
    ...(errorUrl && { onAPIError: { errorURL: errorUrl } }),
    plugins,
    secret: validation.resolvedSecret || config.secret,
    // Secret rotation (12.15.5): the first entry signs and encrypts, `secret` keeps reading data written before it.
    // `options.secrets` (merged below) wins; without either Better-Auth reads BETTER_AUTH_SECRETS itself.
    ...(rotationSecrets && { secrets: rotationSecrets }),
    socialProviders,
    user: {
      additionalFields,
      modelName: 'users',
    },
  };

  // Add email verification config if enabled
  if (emailVerificationConfig) {
    betterAuthConfig.emailVerification = emailVerificationConfig;
  }

  // Only add trustedOrigins if explicitly configured
  // When undefined, Better-Auth uses its default CORS behavior (allows all origins)
  if (trustedOrigins) {
    betterAuthConfig.trustedOrigins = trustedOrigins;

    // A wildcard here was a CORS-looseness problem before the password-reset flow was wired; it is
    // an account-takeover vector now. `redirectTo` on POST /iam/request-password-reset is validated
    // against trustedOrigins, and GET /iam/reset-password/:token redirects to
    // `<callbackURL>?token=<token>` — so a wildcard that admits an attacker-controlled subdomain
    // hands them a live reset token for whichever address they named.
    const wildcardOrigins = trustedOrigins.filter((origin) => typeof origin === 'string' && origin.includes('*'));
    if (wildcardOrigins.length) {
      logger.warn(
        `betterAuth.trustedOrigins contains a wildcard (${wildcardOrigins.join(', ')}). The password-reset ` +
          'redirect is validated against this list, so any origin it admits can receive a live reset ' +
          'token. List exact origins instead.',
      );
    }
  }

  // Merge with custom options passthrough
  // This allows projects to configure any Better-Auth option not explicitly defined
  // Deep-merge 'advanced' to preserve cookiePrefix when options.advanced is provided,
  // and 'emailAndPassword' to preserve the password hashing (see below).
  let finalConfig: Record<string, unknown>;
  if (config.options) {
    const {
      advanced: optionsAdvanced,
      emailAndPassword: optionsEmailAndPassword,
      user: optionsUser,
      ...restOptions
    } = config.options as Record<string, unknown>;
    finalConfig = { ...betterAuthConfig, ...restOptions };

    // `user` is merged, not replaced. A project that sets `options.user` for its own reason (`changeEmail`,
    // `deleteUser`) would otherwise drop `modelName: 'users'` — Better-Auth then reads and writes a `user` collection
    // or table the framework never sees — and every field `additionalUserFields` declares, the `input: false` locks
    // included. The framework's fields win over a project field of the same name; `betterAuth.additionalUserFields` is
    // where a project changes them.
    if (optionsUser && typeof optionsUser === 'object') {
      const baseUser = betterAuthConfig.user as Record<string, unknown>;
      const overrideUser = optionsUser as Record<string, unknown>;
      // Copies, because the lock below writes to them and the project's options may be the frozen configuration
      const projectFields = Object.fromEntries(
        Object.entries((overrideUser.additionalFields as Record<string, unknown> | undefined) ?? {}).map(
          ([key, field]) => [key, field && typeof field === 'object' ? { ...field } : field],
        ),
      );
      const mergedFields = {
        ...projectFields,
        ...(baseUser.additionalFields as Record<string, unknown>),
      };
      // A project field under another key may still map to a protected column (`fieldName: 'roles'`)
      lockProtectedColumns(mergedFields as Record<string, { fieldName?: string; input?: boolean }>);
      finalConfig.user = {
        ...baseUser,
        ...overrideUser,
        additionalFields: mergedFields,
        modelName: overrideUser.modelName ?? baseUser.modelName,
      };
    }

    // `session` is merged, not replaced: `betterAuth.session` sets expiresIn / disableSessionRefresh, and a project's
    // `options.session` (cookie cache, freshAge, …) keeps them unless it sets them itself.
    if (sessionOptions && restOptions.session && typeof restOptions.session === 'object') {
      finalConfig.session = { ...sessionOptions, ...(restOptions.session as Record<string, unknown>) };
    }

    // `logger` is merged, not replaced: a project that only sets `level` or `disabled` keeps the Nest routing,
    // one that passes its own `log` handler gets exactly that.
    if (restOptions.logger && typeof restOptions.logger === 'object') {
      finalConfig.logger = { ...(betterAuthConfig.logger as object), ...(restOptions.logger as object) };
    }

    // `onAPIError` is merged, not replaced: a project that sets it for another reason (`onError`, `throw`,
    // `customizeDefaultErrorPage`) keeps the derived `errorURL`, and only an `errorURL` it actually set wins.
    if (restOptions.onAPIError && typeof restOptions.onAPIError === 'object') {
      const projectOnApiError = restOptions.onAPIError as Record<string, unknown>;
      finalConfig.onAPIError = {
        ...(betterAuthConfig.onAPIError as Record<string, unknown> | undefined),
        ...projectOnApiError,
        errorURL: projectOnApiError.errorURL ?? errorUrl,
      };
    }

    // `emailAndPassword` needs a DEEP merge, and this one is load-bearing.
    // The block above carries `password: { hash: nativeScryptHash, verify:
    // nativeScryptVerify }` — the hashing every stored credential was created
    // with. A shallow spread would let a consumer who sets `options.
    // emailAndPassword` for an unrelated reason (a `sendResetPassword` callback,
    // `maxPasswordLength`) replace the whole block and drop those functions.
    // Better-Auth would fall back to its own default hasher, every existing
    // password would stop verifying, and every user of that deployment would be
    // locked out at once — with nothing in the logs to say why.
    // `password` is therefore re-applied as the BASE, so an explicit override
    // still wins while an unrelated key can no longer clobber it.
    if (optionsEmailAndPassword && typeof optionsEmailAndPassword === 'object') {
      const base = betterAuthConfig.emailAndPassword as Record<string, unknown>;
      const override = optionsEmailAndPassword as Record<string, unknown>;
      finalConfig.emailAndPassword = {
        ...base,
        ...override,
        // Merged key-by-key rather than spread, because object spread copies an EXPLICITLY
        // undefined value as a present key: `password: { hash: undefined }` would survive as
        // `hash: undefined`, and Better-Auth resolves `password?.hash || hashPassword`, silently
        // switching to its own hasher for WRITES while nest-server's scrypt verify still handles
        // READS. The result is an asymmetric pair — anyone who resets their password can then
        // never sign in again. An explicit override still wins; only `undefined` is ignored.
        password: mergeDefined(base.password, override.password),
        // `onPasswordReset` is subject to the SAME hazard as `password` above, and needs the
        // opposite treatment: it must not be replaceable at all.
        //
        // It is what mirrors an applied IAM reset into the legacy bcrypt store. A project has
        // an entirely reasonable motive to declare its own (audit logging, a notification
        // mail) — and the spread would then drop the framework's, silently restoring the
        // pre-11.38.0 defect where the OLD password stays valid on the legacy path after a
        // reset, including a reset performed BECAUSE it leaked. Both stores report success.
        //
        // So the two are CHAINED rather than merged: the framework mirror always runs, the
        // project hook runs after it. That is a deliberate asymmetry to `password`, where an
        // explicit override wins — a hasher is a choice, a credential-store mirror is not.
        ...chainOnPasswordReset(base.onPasswordReset, override.onPasswordReset),
      };
    }
    if (optionsAdvanced && typeof optionsAdvanced === 'object') {
      // Drift guard: a programmatic `options.advanced.cookiePrefix` would only
      // change what Better-Auth itself sets — the NestJS layer keeps resolving
      // through `resolveBetterAuthCookiePrefix(basePath, env)`, so sign-in /
      // read / sign-out would silently fall out of lockstep. Loud warning so
      // operators see the misconfiguration immediately. Use `COOKIE_PREFIX`
      // (env) instead — it is honoured by every call site.
      const driftWarning = detectCookiePrefixDrift(cookiePrefix, optionsAdvanced);
      if (driftWarning) logger.warn(driftWarning);
      finalConfig.advanced = {
        ...(betterAuthConfig.advanced as Record<string, unknown>),
        ...(optionsAdvanced as Record<string, unknown>),
        // `defaultCookieAttributes` needs a DEEP merge, not the shallow spread above.
        // It is the key that carries our restored `secure: true` (see the `useSecureCookies: false`
        // block), so a consumer setting it for an entirely unrelated reason — `{ partitioned: true }`,
        // `{ domain: … }` — would wholesale-replace the object and silently strip `Secure` from every
        // session cookie the native handlers forward (2FA verify, social callback, magic link) on an
        // https deployment. Session-establishing cookies, in the clear, with no error anywhere.
        // Re-apply `secure: true` as the BASE and let the consumer's keys spread over it, so an
        // EXPLICIT `secure: false` still wins while an unrelated key can no longer clobber it.
        ...(secureCookies && {
          defaultCookieAttributes: {
            secure: true,
            ...((optionsAdvanced as Record<string, unknown>).defaultCookieAttributes as
              | Record<string, unknown>
              | undefined),
          },
        }),
        // An explicitly `undefined` value survives the spread as a present key and hands the decision back to
        // Better-Auth's `isTest()`. Only a value the project actually set overrides the pin.
        disableOriginCheck:
          (optionsAdvanced as Record<string, unknown>).disableOriginCheck ??
          (betterAuthConfig.advanced as Record<string, unknown>).disableOriginCheck,
      };
    }
  } else {
    finalConfig = betterAuthConfig;
  }

  // On SQL the storage is applied last, so the naming also covers fields and plugins `config.options` added
  if (sqlPool) {
    finalConfig = withSqlStorage(finalConfig, sqlPool);
  }

  return {
    cookieDomain: crossSubDomain.enabled ? crossSubDomain.domain : undefined,
    options: finalConfig,
  };
}

/**
 * Ends the GraphQL WebSocket connections that rode on a session the moment the session is deleted —
 * a sign-out, a revoked session, a password reset with `revokeSessionsOnPasswordReset`, a deleted user — and, since
 * 12.11.0, the JWTs issued from it (`jwtSessionEnded()`).
 *
 * Without it such a connection stays open until `graphQl.subscriptionRevalidationMs` (30 s by
 * default) catches it on its next event. Better-Auth's `onPasswordReset` cannot do this job: all
 * three reset routes call it BEFORE they delete the sessions, so a re-check from there would still
 * find them valid.
 *
 * A plugin rather than `databaseHooks` in the options, because Better-Auth collects a plugin's
 * `init().options.databaseHooks` as a SEPARATE source: a project's own `options.databaseHooks`
 * neither replaces this one nor is replaced by it — unlike everything spread from `options`.
 *
 * It only asks for a re-check of the user's connections. The re-check resolves each connection's
 * own token again, so a connection on a DIFFERENT, still-valid session of the same user stays open.
 * It never throws: a failure here must not fail the sign-out.
 */
export function wsSessionRevocationPlugin(): BetterAuthPlugin {
  return {
    id: 'lt-ws-session-revocation',
    init: () => ({
      options: {
        databaseHooks: {
          session: {
            delete: {
              after: async (session: { id?: unknown; userId?: unknown }) => {
                try {
                  // A JWT issued from this session stops working at once (12.11.0), not when it expires.
                  if (session?.id) {
                    jwtSessionEnded(String(session.id));
                  }
                  if (session?.userId) {
                    revalidateWsConnectionsOf({ iamId: String(session.userId) });
                  }
                } catch {
                  // Never fail the deletion over a re-check; the revalidation interval still applies.
                }
              },
            },
          },
        },
      },
    }),
  } as BetterAuthPlugin;
}

/**
 * Formats a package name to a human-readable display name.
 * Converts kebab-case and snake_case to Title Case.
 *
 * @example
 * formatProjectName('my-awesome-app')     // → 'My Awesome App'
 * formatProjectName('@org/my-app')        // → 'My App'
 * formatProjectName('nest_server_starter') // → 'Nest Server Starter'
 */
export function formatProjectName(name: string): string {
  // Remove scope (e.g., '@org/my-app' → 'my-app')
  let formatted = name.replace(/^@[^/]+\//, '');

  // Split by hyphens and underscores, capitalize each word
  formatted = formatted
    .split(/[-_]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');

  return formatted;
}

/**
 * Builds the email verification configuration for Better-Auth.
 *
 * Email verification is enabled by default unless explicitly disabled.
 * Uses the sendVerificationEmail callback to send emails via NestJS services.
 *
 * @param config - Better-auth configuration
 * @param callbacks - Optional callbacks for email verification lifecycle
 * @returns Email verification config for Better-Auth or null if disabled
 */
function buildEmailVerificationConfig(
  config: IBetterAuth,
  callbacks?: {
    onEmailVerified?: OnEmailVerifiedCallback;
    sendVerificationEmail?: SendVerificationEmailCallback;
  },
): null | Record<string, unknown> {
  const { onEmailVerified, sendVerificationEmail } = callbacks ?? {};
  // Email verification is enabled by default (zero-config):
  // - undefined/null: enabled with defaults
  // - true: enabled with defaults
  // - false: explicitly disabled
  // - { ... }: enabled with custom settings (unless enabled: false)
  const emailVerificationConfig = config.emailVerification;

  if (emailVerificationConfig === false) {
    return null;
  }

  if (typeof emailVerificationConfig === 'object' && emailVerificationConfig.enabled === false) {
    return null;
  }

  // Get configuration values (with defaults)
  const configObj = typeof emailVerificationConfig === 'object' ? emailVerificationConfig : {};
  const expiresIn = configObj.expiresIn ?? 86400; // 24 hours
  // Off unless switched on, as Better-Auth has it: on verification Better-Auth signs in the browser that opens the
  // link, to the account the link belongs to — a forwarded link signs its recipient in to the sender's account
  const autoSignInAfterVerification = configObj.autoSignInAfterVerification === true;

  const result: Record<string, unknown> = {
    autoSignInAfterVerification,
    expiresIn,
    // Also send on sign-in if user is not verified
    sendOnSignIn: true,
    // Send verification email on sign-up by default
    sendOnSignUp: true,
  };

  // Add sendVerificationEmail callback if provided
  if (sendVerificationEmail) {
    result.sendVerificationEmail = async (data: AuthEmailCallbackOptions, _request?: Request) => {
      // Fire-and-forget (timing-attack mitigation, per Better-Auth docs) — but a
      // failed send must be logged, never crash the process (see sendAuthEmailSafely).
      // Note: delivery failures are also logged (with masked recipient) by the
      // email-verification service before rethrowing; this line additionally
      // covers failures thrown outside the service's own try/catch.
      sendAuthEmailSafely(
        () => sendVerificationEmail(data),
        (error) =>
          logger.error(
            `Failed to send verification email: ${error instanceof Error ? error.message : 'Unknown error'}`,
            error instanceof Error ? error.stack : undefined,
          ),
      );
    };
  }

  // Add callback for when email is verified (to sync verifiedAt)
  if (onEmailVerified) {
    result.afterEmailVerification = async (user: string | { id: string }, _request?: Request) => {
      // Better-Auth passes a user object { id: string } to afterEmailVerification
      const userId = typeof user === 'string' ? user : user.id;
      await onEmailVerified(userId);
    };
  }

  return result;
}

/**
 * Builds the plugins array based on configuration.
 * Merges built-in plugins (jwt, twoFactor, passkey) with custom plugins from config.
 *
 * Plugins accept both boolean and object configuration:
 * - `true` or `{}`: Enable with defaults
 * - `{ option: value }`: Enable with custom settings
 * - `false` or `{ enabled: false }`: Disable
 * - `undefined`: Disabled (default)
 *
 * @param config - Better-auth configuration
 * @param options - Additional options
 * @param options.passkeyNormalization - Normalized passkey configuration from normalizePasskeyConfig()
 * @param options.serverEnv - Server environment for auto-detected app name suffix
 */
function buildPlugins(
  config: IBetterAuth,
  options: {
    jwtEnabled: boolean;
    passkeyNormalization: PasskeyNormalizationResult;
    sendTwoFactorOtpEmail?: SendTwoFactorOtpEmailCallback;
    serverEnv?: string;
  },
): BetterAuthPlugin[] {
  const { jwtEnabled, passkeyNormalization, sendTwoFactorOtpEmail, serverEnv } = options;
  // Always first and always on: it changes nothing about authentication itself, it only ends the
  // WebSocket connections that rode on a session once the session is gone.
  const plugins: BetterAuthPlugin[] = [wsSessionRevocationPlugin()];

  // JWT Plugin for API clients: switched on or off explicitly, else on only while cookies are off (12.16.0,
  // isBetterAuthJwtEnabled())
  if (jwtEnabled) {
    const jwtConfig = typeof config.jwt === 'object' ? config.jwt : {};
    assertJwksRotation(jwtConfig.jwks);
    plugins.push(
      jwt({
        // Rotation of the signing key (12.20.0), only when the project asks for it
        ...(jwtConfig.jwks && { jwks: jwtConfig.jwks }),
        jwt: {
          // The id of the session the JWT is issued from (12.11.0): verifyJwtToken() accepts the JWT only while that
          // session lives (core-better-auth-jwt-session.cache.ts). The rest of the payload is Better-Auth's default,
          // the session user.
          definePayload: ({ session, user }) => ({ ...user, sid: session.id }),
          expirationTime: jwtConfig.expiresIn || '15m',
        },
      }),
    );
  }

  // Two-Factor Authentication Plugin
  // On unless switched off (twoFactor: false or { enabled: false }); with sign-in through a provider alone only when
  // switched on explicitly (12.11.0, see isSignInFactorEnabled())
  if (isTwoFactorConfigured(config)) {
    const twoFactorConfig = typeof config.twoFactor === 'object' ? config.twoFactor : {};
    // E-mail codes, the authenticator app, lockout and backup codes (12.20.1): nothing configured → as before
    const methods = buildTwoFactorMethodOptions(config.twoFactor, sendTwoFactorOtpEmail);
    plugins.push(
      twoFactor({
        // issuer: Use explicit config, or auto-detect from package.json with environment suffix
        issuer: twoFactorConfig.appName || getProjectAppName(serverEnv),
        ...methods.options,
      }),
    );
    if (methods.otpRecords) {
      plugins.push(methods.otpRecords);
    }
  }

  // Passkey/WebAuthn Plugin
  // Uses normalized config from normalizePasskeyConfig() which handles auto-detection
  if (passkeyNormalization.enabled && passkeyNormalization.normalizedConfig) {
    const normalizedPasskey = passkeyNormalization.normalizedConfig;

    // Build passkey options from normalized config
    const passkeyOptions: Record<string, unknown> = {
      origin: normalizedPasskey.origin,
      rpID: normalizedPasskey.rpId,
      rpName: normalizedPasskey.rpName,
    };

    // The plugin reads these three from `authenticatorSelection` only. Until 12.3.1 they were set at the top level and
    // ignored, so `userVerification: 'required'` enforced nothing; the plugin's own defaults fill what is not set
    const authenticatorSelection: Record<string, string> = {};
    if (normalizedPasskey.authenticatorAttachment) {
      authenticatorSelection.authenticatorAttachment = normalizedPasskey.authenticatorAttachment;
    }
    if (normalizedPasskey.residentKey) {
      authenticatorSelection.residentKey = normalizedPasskey.residentKey;
    }
    if (normalizedPasskey.userVerification) {
      authenticatorSelection.userVerification = normalizedPasskey.userVerification;
    }
    if (Object.keys(authenticatorSelection).length > 0) {
      passkeyOptions.authenticatorSelection = authenticatorSelection;
    }
    if (normalizedPasskey.webAuthnChallengeCookie) {
      // The plugin reads the name from `advanced`; a top-level option is ignored
      passkeyOptions.advanced = { webAuthnChallengeCookie: normalizedPasskey.webAuthnChallengeCookie };
    }

    plugins.push(passkey(passkeyOptions));
  }

  // Better-Auth's OpenAPI generator, so setupSwagger() can document exactly the routes the configured
  // plugins add (CoreBetterAuthService.getOpenApiSchema()). Better-Auth exposes the generator only
  // through this plugin, and the plugin only as HTTP routes — which are not part of the API. They are
  // kept off the router rather than refused by path: a path check sees the request as sent, while
  // Better-Auth resolves `/iam/./open-api/…` or `/iam/x/%2e%2e/open-api/…` to the very same route.
  // A project that registers openAPI() itself keeps its routes.
  if (!projectProvidesOpenApiPlugin(config)) {
    plugins.push(serverOnlyPlugin(openAPI({ disableDefaultReference: true })));
  }

  // Merge custom plugins from configuration
  // This allows projects to add any Better-Auth plugin without modifying this package
  if (config.plugins?.length) {
    plugins.push(...(config.plugins as BetterAuthPlugin[]));
  }

  return plugins;
}

/**
 * The two-factor plugin's options from `betterAuth.twoFactor` (12.20.1): `otpOptions` and `totpOptions` from `otp`
 * and `totp`, the account lockout and the backup codes — and, with e-mail codes on, the plugin that gives e-mail-only
 * users the two-factor record ({@link twoFactorOtpRecordPlugin}). Nothing configured → Better-Auth's own values, which
 * are the defaults here, so the plugin behaves as before. Unreadable values take their defaults and are logged once.
 *
 * - `otpOptions` only with a mail sender: Better-Auth offers `send-otp` as soon as `sendOTP` exists. The code is
 *   stored encrypted with the Better-Auth secret (`storeOTP: 'encrypted'`): Better-Auth's default is plain text, and a
 *   hash of six digits is reversed by trying all million.
 * - `sendOTP` withholds the code from a user with a verified authenticator app unless `offerToTotpUsers` (the mailbox
 *   also receives the password reset), and from a locked account. A user with 2FA and no record yet gets one first,
 *   so the lockout counts their failures.
 * - Neither method left (authenticator app off, no e-mail codes) stops the boot: every user with 2FA would be left
 *   with backup codes alone.
 */
function buildTwoFactorMethodOptions(
  twoFactorConfig: IBetterAuth['twoFactor'],
  sendTwoFactorOtpEmail: SendTwoFactorOtpEmailCallback | undefined,
): { options: Record<string, unknown>; otpRecords?: BetterAuthPlugin } {
  const resolved = resolveTwoFactorMethods(twoFactorConfig);
  for (const problem of resolved.problems) {
    logger.warn(problem);
  }
  const otp = resolved.otp && sendTwoFactorOtpEmail ? resolved.otp : null;
  if (resolved.otp && !sendTwoFactorOtpEmail) {
    logger.warn(
      'betterAuth.twoFactor.otp is on, but no mail sender is wired (CoreBetterAuthModule provides one) — e-mail codes stay off',
    );
  }
  if (!resolved.totp && !otp) {
    throw new Error(
      'betterAuth.twoFactor: the authenticator app is switched off (totp) and no e-mail codes are on (otp) — users with ' +
        'two-factor authentication would have nothing but backup codes. Switch otp on, or switch twoFactor off.',
    );
  }
  if (!resolved.accountLockout.enabled) {
    logger.warn(
      'betterAuth.twoFactor.accountLockout is switched off: failed second factors no longer lock the account — only ' +
        'the attempts per code and the rate limits bound guessing',
    );
  }

  const options: Record<string, unknown> = {
    // Better-Auth's own lockout and backup codes, with its defaults unless configured
    accountLockout: { ...resolved.accountLockout },
    backupCodeOptions: { amount: resolved.backupCodes.amount, length: resolved.backupCodes.length },
  };
  if (!resolved.totp) {
    options.totpOptions = { disable: true };
  }
  if (!otp || !sendTwoFactorOtpEmail) {
    return { options };
  }
  options.otpOptions = {
    allowedAttempts: otp.allowedAttempts,
    digits: otp.digits,
    period: otp.periodMinutes,
    sendOTP: async (
      data: { otp: string; user: { email: string; id: string; name?: null | string; twoFactorEnabled?: unknown } },
      ctx?: unknown,
    ): Promise<void> => {
      const { otp: code, user } = data;
      let record = await twoFactorRecordOf(ctx, user.id);
      if (record === undefined) {
        logger.error('Cannot read the two-factor record (no Better-Auth adapter) — no code mailed');
        return;
      }
      // A user with 2FA and no record (enabled before 12.20.1, or through a project's own plugin): the record first,
      // so the lockout counts this sign-in's failures. Their backup codes come from generate-backup-codes. A record a
      // parallel request created meanwhile is the one the checks below read.
      if (!record && user.twoFactorEnabled === true) {
        if (!(await createTwoFactorRecord(ctx, user.id, []))) {
          record = await twoFactorRecordOf(ctx, user.id);
        }
      }
      if (isTwoFactorRecordLocked(record, resolved)) {
        logger.warn(`No two-factor code mailed to ${maskEmail(user.email)}: the account is temporarily locked`);
        return;
      }
      if (isOtpWithheldFromTotpUser(resolved, !!record && record.verified !== false)) {
        logger.warn(
          `No two-factor code mailed to ${maskEmail(user.email)}: the account uses an authenticator app ` +
            '(betterAuth.twoFactor.otp.offerToTotpUsers is off)',
        );
        return;
      }
      try {
        await sendTwoFactorOtpEmail({
          expiresInMinutes: otp.periodMinutes,
          otp: code,
          user: { email: user.email, id: user.id, name: user.name },
        });
      } catch (error) {
        // Never the code: this logger feeds the ADMIN-readable Hub log buffer
        logger.error(
          `Failed to send the two-factor code to ${maskEmail(user.email)}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    storeOTP: 'encrypted',
  };
  return { options, otpRecords: twoFactorOtpRecordPlugin(resolved.backupCodes) };
}

/** The stored two-factor record Better-Auth keeps per user (the `twoFactor` model) */
interface TwoFactorRecord {
  lockedUntil?: Date | null | string;
  verified?: unknown;
}

/** What the record helpers need of a Better-Auth endpoint context */
interface TwoFactorRecordContext {
  context: {
    adapter: {
      create: (query: { data: Record<string, unknown>; forceAllowId?: boolean; model: string }) => Promise<unknown>;
      findOne: (query: unknown) => Promise<unknown>;
    };
    secretConfig: Parameters<typeof symmetricEncrypt>[0]['key'];
  };
}

/** The context, when it carries Better-Auth's adapter */
function recordContextOf(ctx: unknown): TwoFactorRecordContext | undefined {
  const candidate = ctx as Partial<TwoFactorRecordContext> | undefined;
  return typeof candidate?.context?.adapter?.findOne === 'function' &&
    typeof candidate.context.adapter.create === 'function'
    ? (candidate as TwoFactorRecordContext)
    : undefined;
}

/**
 * The user's two-factor record, read through Better-Auth's own adapter so it holds on every database: `null` when there
 * is none, `undefined` when the context carries no adapter (then nothing can be decided, and no code is mailed).
 */
async function twoFactorRecordOf(ctx: unknown, userId: string): Promise<null | TwoFactorRecord | undefined> {
  const recordContext = recordContextOf(ctx);
  if (!recordContext) {
    return undefined;
  }
  const row = await recordContext.context.adapter.findOne({
    model: 'twoFactor',
    where: [{ field: 'userId', value: userId }],
  });
  return (row as null | TwoFactorRecord) ?? null;
}

/** Whether Better-Auth's account lockout currently holds the record (its own reading of `lockedUntil`) */
function isTwoFactorRecordLocked(record: null | TwoFactorRecord, resolved: ResolvedTwoFactorMethods): boolean {
  if (!record?.lockedUntil || !resolved.accountLockout.enabled) {
    return false;
  }
  return new Date(record.lockedUntil).getTime() > Date.now();
}

/**
 * Backup codes in Better-Auth's own format: letters and digits, a dash after the fifth character
 * (`generateBackupCodesFn()` in better-auth's two-factor plugin, which the package does not export).
 */
function generateTwoFactorBackupCodes(settings: { amount: number; length: number }): string[] {
  return Array.from({ length: settings.amount }, () => generateRandomString(settings.length, 'a-z', '0-9', 'A-Z')).map(
    (code) => `${code.slice(0, 5)}-${code.slice(5)}`,
  );
}

/**
 * Creates the two-factor record Better-Auth keeps its account lockout and backup codes on, for a user whose second
 * factor is the e-mail code. Stored exactly as Better-Auth stores a record (`two-factor/enable`): a secret and the
 * backup codes encrypted with the Better-Auth secret. The secret is random and shown to nobody, and the record is
 * unverified (`verified: false`), so no authenticator app is offered and `verify-totp` refuses at sign-in; a later
 * `two-factor/enable` for the app replaces both.
 *
 * The record's id IS the user's id, so the primary key allows one per user on every database: Better-Auth's schema has
 * only a plain index on `userId`, and parallel requests that each read "no record" created several. The lockout counts
 * per record, so every further one gave an attacker who knows the password another ten attempts (measured on
 * PostgreSQL: 30 instead of 10).
 *
 * @returns whether this call created it — `false` when a parallel request did; the given backup codes are not stored then
 */
async function createTwoFactorRecord(ctx: unknown, userId: string, backupCodes: string[]): Promise<boolean> {
  const recordContext = recordContextOf(ctx);
  if (!recordContext) {
    throw new Error('Cannot create the two-factor record (no Better-Auth adapter)');
  }
  const key = recordContext.context.secretConfig;
  const data = {
    backupCodes: await symmetricEncrypt({ data: JSON.stringify(backupCodes), key }),
    id: userId,
    secret: await symmetricEncrypt({ data: generateRandomString(32), key }),
    userId,
    verified: false,
  };
  try {
    await recordContext.context.adapter.create({ data, forceAllowId: true, model: 'twoFactor' });
    return true;
  } catch (error) {
    // Decided by the state, not by the error: each database reports a duplicate key in its own way
    if (await twoFactorRecordOf(ctx, userId)) {
      return false;
    }
    throw error;
  }
}

/**
 * Gives a user who enables the e-mail code (`two-factor/enable` with `method: 'otp'`) the two-factor record Better-Auth
 * keeps its account lockout and backup codes on — Better-Auth itself only sets `twoFactorEnabled` for that method — and
 * answers `{ method: 'otp', backupCodes }`, as `two-factor/enable` answers for the authenticator app. A user who
 * already has a record (an app, or an earlier enable) keeps it and their backup codes; the answer is then unchanged.
 */
export function twoFactorOtpRecordPlugin(backupCodeSettings: { amount: number; length: number }): BetterAuthPlugin {
  return {
    hooks: {
      after: [
        {
          handler: createAuthMiddleware(async (ctx) => {
            const returned = ctx.context.returned as { method?: unknown } | null | undefined;
            if (!returned || typeof returned !== 'object' || returned instanceof Error || returned.method !== 'otp') {
              return;
            }
            // The session two-factor/enable replaced, else the request's (Better-Auth keeps sessions outside the
            // store as they are)
            const userId =
              (ctx.context.newSession as { user?: { id?: unknown } } | null)?.user?.id ??
              (ctx.context.session as { user?: { id?: unknown } } | null)?.user?.id;
            if (typeof userId !== 'string' || !userId) {
              return;
            }
            if (await twoFactorRecordOf(ctx, userId)) {
              return;
            }
            const backupCodes = generateTwoFactorBackupCodes(backupCodeSettings);
            if (!(await createTwoFactorRecord(ctx, userId, backupCodes))) {
              return;
            }
            return ctx.json({ ...returned, backupCodes });
          }),
          matcher: (ctx) => ctx.path === '/two-factor/enable',
        },
      ],
    },
    id: 'lt-two-factor-otp-record',
  } as BetterAuthPlugin;
}

/**
 * Keeps every endpoint of a plugin off the HTTP router. better-call skips an endpoint whose metadata
 * carries `SERVER_ONLY` when it builds the router, whatever path a request names, while
 * `auth.api.<endpoint>()` still calls it in-process. Better-Auth's own generator leaves such endpoints
 * out of its schema too.
 */
function serverOnlyPlugin<T extends BetterAuthPlugin>(plugin: T): T {
  for (const endpoint of Object.values(plugin.endpoints ?? {}) as { options?: { metadata?: object } }[]) {
    if (endpoint?.options) {
      endpoint.options.metadata = { ...endpoint.options.metadata, SERVER_ONLY: true };
    }
  }
  return plugin;
}

/**
 * Builds the social providers configuration object dynamically.
 * Iterates over all configured providers and includes those that are enabled
 * with valid clientId and clientSecret.
 *
 * `emailAndPassword.disableSignUp: true` closes every way to a new account (12.3.0). Better-Auth reads that flag for
 * `/sign-up/email` only and decides a social sign-up per provider (`provider.options.disableSignUp`, in the OAuth
 * callback and in `/sign-in/social` with an `idToken`), so each provider receives it explicitly. A boolean
 * `disableSignUp` on the provider is the deliberate exception for that provider; any other value follows the global
 * flag, so a string arriving through `NEST_SERVER_CONFIG` cannot open a closed registration.
 *
 * Every other option the project set on a provider reaches Better-Auth unchanged (12.10.0): Microsoft's `tenantId`,
 * `scope` with `disableDefaultScope`, `prompt`, `mapProfileToUser` and so on. Before, they were dropped, so a Microsoft
 * sign-in ran against `common` with the default scope whatever the project configured. `enabled` is the framework's
 * own switch and stays here. The three values below are written AFTER the project's options on purpose: spread last,
 * the project's raw `disableSignUp` would replace the decision made above.
 *
 * `scope` given as a string becomes a list (`splitScopeList()`), because that is how an `NSC__*` variable delivers it.
 * A `scope` that is neither a string nor a list (the object indexed `NSC__…__SCOPE__0` variables build, the `0` an
 * empty `NSC__…__SCOPE=` becomes) is dropped with one error per provider: Better-Auth spreads `scope` into its list, so
 * an object made every `/sign-in/social` throw a `TypeError`. The provider then asks for its default scopes.
 */
function buildSocialProviders(config: IBetterAuth): Record<string, SocialProviderConfig> {
  const socialProvidersConfig: Record<string, SocialProviderConfig> = {};
  const signUpClosed = config.emailAndPassword?.disableSignUp === true;

  // Iterate over all configured social providers dynamically
  // A provider is enabled by default if it has credentials configured
  // It can be explicitly disabled by setting enabled: false
  if (config.socialProviders) {
    for (const [name, provider] of Object.entries(config.socialProviders)) {
      if (provider?.clientId && provider?.clientSecret && provider?.enabled !== false) {
        const providerOptions: Record<string, unknown> = { ...provider };
        delete providerOptions.enabled;
        if (typeof providerOptions.scope === 'string') {
          providerOptions.scope = splitScopeList(providerOptions.scope);
        } else if (
          providerOptions.scope !== undefined &&
          providerOptions.scope !== null &&
          !Array.isArray(providerOptions.scope)
        ) {
          logger.error(
            malformedScopeMessage(name, providerOptions.scope, providerOptions.disableDefaultScope === true),
          );
          delete providerOptions.scope;
        }
        socialProvidersConfig[name] = {
          ...providerOptions,
          clientId: provider.clientId,
          clientSecret: provider.clientSecret,
          // Since 12.11.0 a client cannot sign in or link an account with an id token it submits itself
          // (`POST /sign-in/social` / `/link-social` with `idToken`) unless the project opens it with an explicit
          // `false`. Better-Auth verifies such a token's signature, audience and expiry, and asks the provider nothing:
          // an id token kept from an earlier sign-in (`/get-access-token` hands it out) signed its owner in again for
          // its whole lifetime (about an hour at Microsoft), after the provider had withdrawn the assignment or role.
          // The redirect flow never uses it. Native apps and Google One Tap need it and set `false`.
          disableIdTokenSignIn: provider.disableIdTokenSignIn !== false,
          disableSignUp: typeof provider.disableSignUp === 'boolean' ? provider.disableSignUp : signUpClosed,
        };
      }
    }
  }

  return socialProvidersConfig;
}

/**
 * Better-Auth's session options from `betterAuth.session` (12.11.0): `expiresIn` in seconds and `disableSessionRefresh`
 * — `undefined` when nothing is set, so Better-Auth's defaults (7 days, extended daily) apply unchanged.
 *
 * An `expiresInHours` that is not a positive finite number is ignored with a warning: a misconfigured lifetime must
 * fall back to the default, never to a lifetime nobody chose.
 */
function resolveSessionOptions(config: IBetterAuth): Record<string, unknown> | undefined {
  const session = config.session;
  if (!session || typeof session !== 'object') {
    return undefined;
  }
  const options: Record<string, unknown> = {};
  if (session.expiresInHours !== undefined) {
    const hours = session.expiresInHours as unknown;
    if (typeof hours === 'number' && Number.isFinite(hours) && hours > 0) {
      options.expiresIn = Math.round(hours * 3600);
    } else {
      logger.warn(
        `betterAuth.session.expiresInHours must be a positive number of hours (received ${JSON.stringify(hours)}); ` +
          "Better-Auth's default of 7 days applies.",
      );
    }
  }
  if (session.extendOnUse === false) {
    options.disableSessionRefresh = true;
  }
  return Object.keys(options).length ? options : undefined;
}

/**
 * Splits a provider's `scope` string on commas and whitespace into the list Better-Auth expects, dropping empty
 * entries: `'openid profile email'` and `'openid,profile,email'` both become `['openid', 'profile', 'email']`.
 *
 * `NSC__BETTER_AUTH__SOCIAL_PROVIDERS__<PROVIDER>__SCOPE` reaches the configuration as a string, since the `NSC__*`
 * reader converts only `true`, `false` and numbers. Better-Auth spreads `scope` into its list
 * (`scopes.push(...options.scope)`), so a string handed on unchanged became one scope per character.
 */
function splitScopeList(scope: string): string[] {
  return scope.split(/[\s,]+/).filter((entry) => entry.length > 0);
}

/**
 * The error for a provider `scope` that is neither a string nor a list: which provider, what arrived, the two forms
 * that work, and, with `disableDefaultScope`, that the authorization request then carries no scope at all.
 */
function malformedScopeMessage(provider: string, scope: unknown, defaultScopeDisabled: boolean): string {
  let shown: string;
  try {
    shown = JSON.stringify(scope) ?? String(scope);
  } catch {
    shown = String(scope);
  }
  if (shown.length > 200) {
    shown = `${shown.slice(0, 200)}…`;
  }
  const variable = `NSC__BETTER_AUTH__SOCIAL_PROVIDERS__${provider.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}__SCOPE`;
  return (
    `betterAuth.socialProviders.${provider}.scope is neither a string nor a list (received ${typeof scope} ${shown}) ` +
    'and is ignored. Write it as a list in config.env.ts or NEST_SERVER_CONFIG, or as a comma- or space-separated ' +
    `string (${variable}=openid,profile,email); indexed ${variable}__0 variables build an object, not a list. ` +
    (defaultScopeDisabled
      ? 'With disableDefaultScope: true the authorization request now carries no scope, and the provider will refuse it.'
      : 'The provider asks for its default scopes until then.')
  );
}

/**
 * Builds the trusted origins array for CORS configuration.
 *
 * Behavior (in priority order):
 * 1. Explicit betterAuth.trustedOrigins → use those (always takes precedence)
 * 2. Server CORS disabled → empty array (adds no extra trusted origins beyond BetterAuth's own
 *    baseURL — see NOTE; it does NOT switch BetterAuth's origin check off)
 * 3. Server CORS allowAll → fall through to rules 4-7 (see below)
 * 4. Server CORS allowedOrigins → merge with appUrl/baseUrl
 * 5. Passkey trustedOrigins → use from normalizePasskeyConfig()
 * 6. Fallback to resolved appUrl
 * 7. Otherwise → undefined (Better-Auth then trusts only its own baseURL)
 *
 * NOTE on rules 2 and 7: neither an empty array (rule 2) nor `undefined` (rule 7) means "any
 * origin is allowed", and neither disables BetterAuth's origin check. In both cases BetterAuth
 * still derives and trusts its own `baseURL` origin (see `getTrustedOrigins()` in
 * `better-auth/context`, which unconditionally pushes `new URL(baseURL).origin` before appending
 * `options.trustedOrigins`), so `[]` and `undefined` are behaviorally identical here: a
 * separately hosted frontend is still rejected by every origin-checked endpoint.
 *
 * @param config - Better-auth configuration
 * @param options - Passkey normalization, resolved URLs, and server CORS context
 */
export function buildTrustedOrigins(
  config: IBetterAuth,
  options: {
    passkeyNormalization: PasskeyNormalizationResult;
    resolvedUrls: ResolvedUrls;
    serverCorsConfig?: boolean | ICorsConfig;
  },
): string[] | undefined {
  const { passkeyNormalization, resolvedUrls, serverCorsConfig } = options;

  // 1. Explicit betterAuth.trustedOrigins always takes precedence (backward compatible)
  if (config.trustedOrigins?.length) {
    return config.trustedOrigins;
  }

  // 2. Server CORS disabled → add no extra trusted origins. BetterAuth still trusts its own
  //    baseURL (see the NOTE above), so this does NOT turn its origin check off — it only means
  //    "no separately hosted frontend is trusted". Behaviorally identical to rule 7's undefined.
  if (serverCorsConfig === false || (typeof serverCorsConfig === 'object' && serverCorsConfig?.enabled === false)) {
    return [];
  }

  // 3. Server CORS allowAll → fall through to the appUrl / passkey rules below.
  //
  // This used to `return undefined` in the belief that BetterAuth then "allows all
  // origins". It does not: without trustedOrigins BetterAuth trusts only its own
  // baseURL, so the *app* origin is rejected and every origin-checked endpoint
  // (two-factor/enable, passkey) answers 403 INVALID_ORIGIN. That silently broke
  // 2FA and passkeys in exactly the setups that use allowAll — local dev and CI.
  //
  // An origin check has no meaningful "allow everything" mode — that is the very
  // thing it defends against — so allowAll now yields the known-good origins
  // (appUrl, passkey) instead of none. Projects that really do want to accept
  // arbitrary origins can still set `betterAuth.trustedOrigins` explicitly (rule 1).

  // 4. Server allowedOrigins → merge with appUrl/baseUrl.
  // Order (appUrl, baseUrl, allowedOrigins) mirrors buildCorsConfig() in cookies.helper.ts
  // for consistency — the final Set is order-equivalent, but the array order helps readers
  // trace which value came from which source.
  if (typeof serverCorsConfig === 'object' && serverCorsConfig?.allowedOrigins?.length) {
    const origins: string[] = [];
    if (resolvedUrls.appUrl) origins.push(resolvedUrls.appUrl);
    if (resolvedUrls.baseUrl) origins.push(resolvedUrls.baseUrl);
    origins.push(...serverCorsConfig.allowedOrigins);
    return [...new Set(origins)];
  }

  // 5. If Passkey is enabled, use the trustedOrigins from normalization
  if (passkeyNormalization.enabled && passkeyNormalization.trustedOrigins?.length) {
    return passkeyNormalization.trustedOrigins;
  }

  // 6. Fallback to resolved appUrl (for CORS even without Passkey)
  if (resolvedUrls.appUrl) {
    return [resolvedUrls.appUrl];
  }

  // 7. Otherwise, let Better-Auth handle CORS with its default behavior
  return undefined;
}

/**
 * The origin MCP clients reach this server under when `ai.mcp.oauthBaseUrl` names another host than
 * `baseUrl`: the built-in MCP OAuth consent page is served there and signs users in from there. Only
 * with `ai.mcp.oauth: true`; anything but an absolute http(s) URL yields nothing.
 */
export function mcpOAuthIssuerOrigin(serverConfig: { ai?: unknown } | undefined): string | undefined {
  const ai = serverConfig?.ai;
  const mcp = typeof ai === 'object' && ai !== null ? (ai as { mcp?: unknown }).mcp : undefined;
  if (typeof mcp !== 'object' || mcp === null) {
    return undefined;
  }
  const { oauth, oauthBaseUrl } = mcp as { oauth?: unknown; oauthBaseUrl?: unknown };
  if (oauth !== true || typeof oauthBaseUrl !== 'string' || !oauthBaseUrl.trim()) {
    return undefined;
  }
  try {
    const url = new URL(oauthBaseUrl.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Adds the MCP OAuth issuer origin to Better-Auth's trusted origins — to an explicit
 * `betterAuth.trustedOrigins` as well, which otherwise REPLACES the derived list. The issuer is this
 * server under its second public URL, not a foreign frontend; without it Better-Auth's login-CSRF
 * check refuses the consent page's sign-in with 403. A list Better-Auth would leave unset (it then
 * trusts only its own baseURL) becomes the issuer alone — Better-Auth keeps trusting its baseURL.
 */
export function withMcpOAuthIssuerOrigin(
  trustedOrigins: string[] | undefined,
  issuerOrigin: string | undefined,
): string[] | undefined {
  if (!issuerOrigin) {
    return trustedOrigins;
  }
  return [...new Set([...(trustedOrigins ?? []), issuerOrigin])];
}

/**
 * Server-managed, security-critical user fields whose `input: false` MUST be re-asserted after
 * merging project-supplied `additionalUserFields`, so a project override cannot silently re-open
 * a protected key. Each of these, if client-settable, is a concrete vulnerability:
 *
 * - `roles`            → vertical privilege escalation (self-granting `admin`)
 * - `verified`         → email-verification bypass
 * - `verifiedAt`       → email-verification bypass
 * - `twoFactorEnabled` → self-toggling the 2FA state
 * - `iamId`            → identity / account-linking hijack
 *
 * Note: `termsAndPrivacyAcceptedAt` is server-managed by default (input:false above) but is
 * intentionally NOT hard-locked here — a project may legitimately choose to accept a client-set
 * consent timestamp; it is not a privilege boundary.
 *
 * These protections only concern Better-Auth's native input parsing (sign-up / update-user).
 * nest-server's own role assignment (UserService/CrudService `checkRoles` + Mongoose writes,
 * `setRoles`, and the user mapper's native `$set` writes) does NOT use Better-Auth input parsing
 * and is therefore unaffected by `input: false`.
 */
const PROTECTED_INPUT_FALSE_KEYS = ['iamId', 'roles', 'twoFactorEnabled', 'verified', 'verifiedAt'] as const;

/**
 * Builds the user additional fields configuration.
 * Merges core fields (firstName, lastName, etc.) with custom fields from config.
 * Custom fields override core fields if they have the same key.
 */
function buildUserFields(config: IBetterAuth): Record<string, UserFieldConfig> {
  // Core fields required for nest-server functionality
  const coreFields: Record<string, UserFieldConfig> = {
    firstName: {
      defaultValue: null,
      fieldName: 'firstName',
      type: 'string',
    },
    iamId: {
      defaultValue: null,
      fieldName: 'iamId',
      // Server-managed: linked to the Better-Auth identity by the user mapper (native DB write),
      // never from client input. input:false blocks identity/account-linking hijack.
      input: false,
      type: 'string',
    },
    lastName: {
      defaultValue: null,
      fieldName: 'lastName',
      type: 'string',
    },
    roles: {
      defaultValue: [],
      fieldName: 'roles',
      // Server-managed: assigned via UserService/CrudService (checkRoles guard) + setRoles,
      // never from client input. input:false blocks vertical privilege escalation
      // (e.g. a self-registered user POSTing {"roles":["admin"]} to /iam/update-user).
      input: false,
      type: 'string[]',
    },
    // Track when terms and privacy policy were accepted (for sign-up checks)
    termsAndPrivacyAcceptedAt: {
      defaultValue: null,
      fieldName: 'termsAndPrivacyAcceptedAt',
      // Server-managed consent timestamp: set by the sign-up flow, not client input.
      input: false,
      type: 'date',
    },
    twoFactorEnabled: {
      defaultValue: false,
      fieldName: 'twoFactorEnabled',
      // Server-managed: toggled by the 2FA enable/disable flow, never from client input.
      // input:false blocks self-toggling the 2FA state.
      input: false,
      type: 'boolean',
    },
    verified: {
      defaultValue: false,
      fieldName: 'verified',
      // Server-managed: synced from Better-Auth email verification, never from client input.
      // input:false blocks email-verification bypass.
      input: false,
      type: 'boolean',
    },
    // Track when email was verified (synced from Better-Auth)
    verifiedAt: {
      defaultValue: null,
      fieldName: 'verifiedAt',
      // Server-managed: synced from Better-Auth email verification, never from client input.
      // input:false blocks email-verification bypass.
      input: false,
      type: 'date',
    },
  };

  // Merge with custom additional fields from configuration
  // Custom fields can override core fields or add new ones.
  // The `input` flag is carried through so projects can mark their own fields as server-managed.
  if (config.additionalUserFields) {
    for (const [key, field] of Object.entries(config.additionalUserFields)) {
      coreFields[key] = {
        defaultValue: field.defaultValue,
        fieldName: field.fieldName || key,
        input: field.input,
        required: field.required,
        type: field.type,
      };
    }
  }

  // Security: re-assert input:false on server-managed, security-critical fields AFTER the merge,
  // so a project-supplied additionalUserFields override cannot silently re-open a protected key
  // (privilege escalation, email-verification bypass, 2FA bypass, identity hijack).
  for (const key of PROTECTED_INPUT_FALSE_KEYS) {
    if (coreFields[key]) {
      coreFields[key].input = false;
    }
  }

  // Security (defense-in-depth): the loop above keys on the well-known object key. A project could
  // still reopen a protected COLUMN by registering a shadow field under a different key that maps to
  // it, e.g. `additionalUserFields: { customRoles: { fieldName: 'roles', input: true } }`. Lock any
  // such field too, so no additionalUserFields entry — regardless of its key — can feed client input
  // into a protected column.
  lockProtectedColumns(coreFields);

  return coreFields;
}

/**
 * Sets `input: false` on every field that feeds a protected column under another key
 * (`customRoles: { fieldName: 'roles' }`). Used for `additionalUserFields` and for the fields a project passes through
 * `options.user.additionalFields`, which the `user` merge in createBetterAuthInstance() adds beside the framework's.
 */
function lockProtectedColumns(fields: Record<string, { fieldName?: string; input?: boolean }>): void {
  const protectedColumns = new Set<string>(PROTECTED_INPUT_FALSE_KEYS);
  for (const [key, field] of Object.entries(fields)) {
    if (
      field &&
      typeof field === 'object' &&
      !protectedColumns.has(key) &&
      field.fieldName &&
      protectedColumns.has(field.fieldName)
    ) {
      field.input = false;
    }
  }
}

/**
 * Formats the environment name as a suffix.
 * Only adds suffix for development/test environments.
 *
 * @example
 * formatEnvSuffix('local')      // → '(Local)'
 * formatEnvSuffix('development') // → '(Development)'
 * formatEnvSuffix('test')       // → '(Test)'
 * formatEnvSuffix('production') // → '' (no suffix for production)
 * formatEnvSuffix(undefined)    // → ''
 */
function formatEnvSuffix(env?: string): string {
  if (!env) return '';

  // Don't add suffix for production
  if (env === 'production' || env === 'prod') return '';

  // Capitalize first letter
  const formatted = env.charAt(0).toUpperCase() + env.slice(1).toLowerCase();
  return `(${formatted})`;
}

/**
 * Gets or generates the fallback secret for development.
 * The secret is cached to ensure consistency during the server's lifetime.
 */
function getAutoGeneratedSecret(): string {
  if (!cachedAutoGeneratedSecret) {
    cachedAutoGeneratedSecret = generateSecureSecret();
  }
  return cachedAutoGeneratedSecret;
}

/**
 * Gets the project's app name from package.json.
 *
 * This function reads the `name` field from the project's package.json
 * and formats it for display (converts a kebab-case to Title Case).
 *
 * Used as default for:
 * - `betterAuth.passkey.rpName` (displayed in browser Passkey prompts)
 * - `betterAuth.twoFactor.appName` (displayed in authenticator apps)
 *
 * @param serverEnv - Optional server environment to append as suffix (e.g., 'local' → '(Local)')
 * @returns The formatted project name, or 'Nest Server' as fallback
 *
 * @example
 * // package.json: { "name": "my-awesome-app" }
 * getProjectAppName()           // → 'My Awesome App'
 * getProjectAppName('local')    // → 'My Awesome App (Local)'
 * getProjectAppName('test')     // → 'My Awesome App (Test)'
 */
function getProjectAppName(serverEnv?: string): string {
  // Return cached value if available (without env suffix, will be added after)
  if (cachedProjectAppName === null) {
    cachedProjectAppName = readProjectNameFromPackageJson();
  }

  // Add environment suffix for non-production environments
  // This helps developers distinguish Passkeys when running multiple projects locally
  const envSuffix = formatEnvSuffix(serverEnv);
  return envSuffix ? `${cachedProjectAppName} ${envSuffix}` : cachedProjectAppName;
}

/**
 * Checks if a secret has valid minimum length (32 characters)
 */
function isValidSecretLength(secret: string): boolean {
  return secret && secret.length >= 32;
}

/**
 * Validates a URL string
 */
function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the project name from package.json in the current working directory.
 * Falls back to 'Nest Server' if package.json cannot be read or has no name.
 */
function readProjectNameFromPackageJson(): string {
  const fallback = 'Nest Server';

  try {
    const packageJsonPath = path.join(process.cwd(), 'package.json');
    const packageJsonContent = fs.readFileSync(packageJsonPath, 'utf-8');
    const packageJson = JSON.parse(packageJsonContent);

    if (packageJson.name && typeof packageJson.name === 'string') {
      return formatProjectName(packageJson.name);
    }
  } catch {
    // Ignore errors - use fallback
  }

  return fallback;
}

/**
 * Resolves the effective URLs for BetterAuth configuration.
 *
 * Resolution priority:
 * 1. Explicit betterAuth config values
 * 2. Server-level URLs (IServerOptions.baseUrl, IServerOptions.appUrl)
 * 3. Auto-derived values (appUrl from baseUrl)
 * 4. Local environment defaults (when env: 'local')
 *
 * @param options - CreateBetterAuthOptions containing config and server URLs
 * @returns Resolved URLs with warnings for logging
 */
interface ResolvedUrls {
  appUrl: string | undefined;
  baseUrl: string | undefined;
  rpId: string | undefined;
  warnings: string[];
}

/**
 * Extracts the root domain from a URL for use as Passkey rpId.
 *
 * For localhost: Returns 'localhost' (not 'localhost:3000')
 * For domains: Returns the registrable domain (e.g., 'example.com')
 *
 * Examples:
 * - 'https://api.example.com' → 'example.com'
 * - 'https://app.dev.example.com' → 'example.com'
 * - 'http://localhost:3000' → 'localhost'
 * - 'https://example.com' → 'example.com'
 *
 * @param url - The URL to extract rpId from
 * @returns The root domain suitable for Passkey rpId
 */
function extractRpIdFromUrl(url: string): string {
  try {
    const parsedUrl = new URL(url);
    const hostname = parsedUrl.hostname;

    // localhost is a special case
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return 'localhost';
    }

    // For regular domains, extract the registrable domain
    // This is a simplified approach - for complex TLDs like .co.uk, a library would be better
    const parts = hostname.split('.');

    // If it's just a simple domain (example.com), return it
    if (parts.length <= 2) {
      return hostname;
    }

    // For subdomains, return the last two parts (example.com from api.example.com)
    // Note: This doesn't handle .co.uk style TLDs correctly, but works for common cases
    return parts.slice(-2).join('.');
  } catch {
    return 'localhost';
  }
}

/**
 * Normalizes Passkey configuration with auto-detection from resolved URLs.
 *
 * **AUTO-ACTIVATION:** Passkey is enabled by default when BetterAuth is active.
 * It is only disabled when:
 * 1. Explicitly disabled: `passkey: false` or `passkey: { enabled: false }`
 * 2. Required URLs cannot be resolved (Graceful Degradation)
 *
 * Auto-Detection Logic (using resolvedUrls from resolveUrls()):
 * - `rpId`: from passkey.rpId > resolvedUrls.rpId (derived from appUrl)
 * - `origin`: from passkey.origin > resolvedUrls.appUrl
 * - `trustedOrigins`: from config.trustedOrigins > [resolvedUrls.appUrl]
 *
 * @param config - Better-auth configuration
 * @param options - Additional options
 * @param options.resolvedUrls - Resolved URLs from resolveUrls()
 * @param options.serverEnv - Server environment for auto-detected app name suffix
 * @returns Normalization result with enabled status, config, and warnings
 */
function normalizePasskeyConfig(
  config: IBetterAuth,
  options: { resolvedUrls: ResolvedUrls; serverEnv?: string },
): PasskeyNormalizationResult {
  const { resolvedUrls, serverEnv } = options;
  const notices: string[] = [];
  const warnings: string[] = [];

  // Passkey switched off: passkey: false OR passkey: { enabled: false } — or, with sign-in through a provider alone, not
  // switched on explicitly (12.11.0, see isSignInFactorEnabled())
  if (!isPasskeyConfigured(config)) {
    return { enabled: false, normalizedConfig: null, notices, trustedOrigins: null, warnings };
  }

  // Get the raw passkey config (if object)
  const rawConfig = typeof config.passkey === 'object' ? config.passkey : {};

  // Resolve values: explicit config > resolved URLs
  const finalRpId = rawConfig.rpId || resolvedUrls.rpId;
  const finalOrigin = rawConfig.origin || resolvedUrls.appUrl;
  const finalTrustedOrigins = config.trustedOrigins?.length
    ? config.trustedOrigins
    : resolvedUrls.appUrl
      ? [resolvedUrls.appUrl]
      : undefined;

  // Check if we have all required values for Passkey
  const hasRequiredConfig = finalRpId && finalOrigin && finalTrustedOrigins?.length;

  if (!hasRequiredConfig) {
    // Graceful Degradation: Disable Passkey with warning
    const missingFields: string[] = [];
    if (!finalRpId) missingFields.push('rpId');
    if (!finalOrigin) missingFields.push('origin');
    if (!finalTrustedOrigins?.length) missingFields.push('trustedOrigins');

    warnings.push(
      `⚠️ PASSKEY DISABLED: Cannot auto-detect required values (${missingFields.join(', ')}). ` +
        'To enable Passkey, set baseUrl in your config or configure passkey values explicitly.',
    );
    warnings.push(
      'Fix options:\n' +
        '  1. Set baseUrl: "https://api.example.com" → auto-detects appUrl, rpId, origin\n' +
        '  2. Set env: "local" → uses localhost:3000 (API) and localhost:3001 (App) defaults\n' +
        '  3. Disable Passkey explicitly: passkey: false (no warning)',
    );

    return { enabled: false, normalizedConfig: null, notices, trustedOrigins: null, warnings };
  }

  // Log auto-detection info
  if (!rawConfig.rpId && resolvedUrls.rpId) {
    notices.push(`PASSKEY: Using rpId="${finalRpId}" (auto-detected from appUrl)`);
  }
  if (!rawConfig.origin && resolvedUrls.appUrl) {
    notices.push(`PASSKEY: Using origin="${finalOrigin}" (= appUrl)`);
  }
  if (!config.trustedOrigins?.length && resolvedUrls.appUrl) {
    notices.push(`PASSKEY: Using trustedOrigins=${JSON.stringify(finalTrustedOrigins)} (= [appUrl])`);
  }

  // Build normalized config
  // rpName: Use explicit config, or auto-detect from package.json with environment suffix
  const normalizedConfig: NormalizedPasskeyConfig = {
    origin: finalOrigin,
    rpId: finalRpId,
    rpName: rawConfig.rpName || getProjectAppName(serverEnv),
  };

  // Copy optional fields from explicit config
  if (rawConfig.authenticatorAttachment) {
    normalizedConfig.authenticatorAttachment = rawConfig.authenticatorAttachment;
  }
  if (rawConfig.challengeStorage) {
    normalizedConfig.challengeStorage = rawConfig.challengeStorage;
  }
  if (rawConfig.challengeTtlSeconds) {
    normalizedConfig.challengeTtlSeconds = rawConfig.challengeTtlSeconds;
  }
  if (rawConfig.residentKey) {
    normalizedConfig.residentKey = rawConfig.residentKey;
  }
  if (rawConfig.userVerification) {
    normalizedConfig.userVerification = rawConfig.userVerification;
  }
  if (rawConfig.webAuthnChallengeCookie) {
    normalizedConfig.webAuthnChallengeCookie = rawConfig.webAuthnChallengeCookie;
  }

  return {
    enabled: true,
    normalizedConfig,
    notices,
    trustedOrigins: finalTrustedOrigins,
    warnings,
  };
}

/**
 * Result of cross-subdomain cookies resolution
 */
export interface ResolvedCrossSubDomainCookies {
  /** The resolved cookie domain (e.g., 'example.com') */
  domain: string | undefined;
  /** Whether cross-subdomain cookies are enabled */
  enabled: boolean;
}

/**
 * Re-exported for backward compatibility.
 *
 * @deprecated Import from `./better-auth-cookie-prefix.helper` directly. The
 * re-export exists only so callers that landed on `./better-auth.config`
 * before the helper was extracted keep working; new code MUST import from the
 * dedicated helper module to avoid pulling the heavy config-builder into the
 * dependency graph (which forces import cycles in some build setups).
 */
export {
  resolveBetterAuthCookiePrefix,
  resolveBetterAuthSessionCookieName,
} from './better-auth-cookie-prefix.helper.js';

/**
 * Resolves the cross-subdomain cookies configuration.
 *
 * Follows the Boolean Shorthand Pattern:
 * - `undefined` / `false` → disabled
 * - `true` / `{}` → enabled, domain auto-derived from appUrl or baseUrl
 * - `{ domain: 'x.com' }` → enabled with explicit domain
 * - `{ enabled: false }` → disabled (allows pre-configuration)
 *
 * Domain auto-derivation priority:
 * 1. Explicit `crossSubDomainCookies.domain`
 * 2. `appUrl` hostname (e.g., `https://dev.example.com` → `dev.example.com`)
 * 3. `baseUrl` hostname with `api.` prefix stripped (e.g., `https://api.dev.example.com` → `dev.example.com`)
 * 4. `baseUrl` hostname as-is (if no `api.` prefix)
 *
 * The parent domain is preferred because cross-subdomain cookies need to cover
 * both the API subdomain and the App domain (e.g., `api.dev.example.com` ↔ `dev.example.com`).
 *
 * @param config - Better-auth configuration
 * @param resolvedUrls - Resolved URLs for domain auto-detection
 * @returns Resolved cross-subdomain cookie settings
 */
export function resolveCrossSubDomainCookies(
  config: IBetterAuth,
  resolvedUrls: ResolvedUrls,
): ResolvedCrossSubDomainCookies {
  const csdc = config.crossSubDomainCookies;

  // undefined or false → disabled
  if (csdc === undefined || csdc === null || csdc === false) {
    return { domain: undefined, enabled: false };
  }

  // Object with enabled: false → disabled (pre-configuration)
  if (typeof csdc === 'object' && csdc.enabled === false) {
    return { domain: undefined, enabled: false };
  }

  // true or {} or { domain: ... } → enabled
  const explicitDomain = typeof csdc === 'object' ? csdc.domain : undefined;

  if (explicitDomain) {
    return { domain: explicitDomain, enabled: true };
  }

  // Auto-derive domain: prefer appUrl (= parent domain), then strip api. from baseUrl
  const domain = deriveCookieDomainFromUrls(resolvedUrls.appUrl, resolvedUrls.baseUrl || config.baseUrl);
  if (domain) {
    return { domain, enabled: true };
  }

  // No usable URL available → cannot derive domain, disable
  return { domain: undefined, enabled: false };
}

/**
 * Derives the cookie domain from available URLs.
 *
 * For cross-subdomain cookies, the domain must be the PARENT domain that covers
 * both the API and App subdomains. For example:
 * - API: `api.dev.example.com`, App: `dev.example.com` → domain: `dev.example.com`
 *
 * Resolution:
 * 1. Use appUrl hostname (if available and not localhost)
 * 2. Strip `api.` prefix from baseUrl hostname
 * 3. Use baseUrl hostname as-is
 *
 * Returns undefined for localhost (cross-subdomain not meaningful there).
 *
 * The `api.` strip reuses {@link strippedApiHostname} so it shares that helper's guard against
 * bogus results: `api.dev` → `dev` would set a public-suffix cookie domain that browsers reject
 * outright (dropping every session cookie), so `api.dev` is kept as-is instead.
 *
 * KNOWN LIMITATION (fails closed, no leak): the single-label guard cannot recognise a MULTI-label
 * public suffix — `api.co.uk` still strips to `co.uk`, a Public-Suffix-List entry browsers also
 * reject, so cross-subdomain auth would break (cookie dropped) rather than over-scope. A full PSL
 * check would need a dependency, which this security-critical module deliberately avoids; for such
 * apex domains set `betterAuth.crossSubDomainCookies.domain` explicitly instead of relying on
 * derivation. See migration guide 11.27.5 → 11.27.6.
 */
function deriveCookieDomainFromUrls(appUrl?: string, baseUrl?: string): string | undefined {
  // Priority 1: appUrl hostname (this IS the parent domain in typical setups)
  if (appUrl) {
    try {
      const hostname = new URL(appUrl).hostname;
      if (hostname !== 'localhost' && hostname !== '127.0.0.1') {
        return hostname;
      }
    } catch {
      // Fall through to baseUrl
    }
  }

  // Priority 2: baseUrl hostname with api. prefix stripped
  if (baseUrl) {
    try {
      const hostname = new URL(baseUrl).hostname;
      if (hostname === 'localhost' || hostname === '127.0.0.1') {
        return undefined;
      }
      // Strip api. prefix to get parent domain — but keep the host unchanged when stripping
      // would leave a bare TLD (`api.dev`) or empty host (`api.`).
      return strippedApiHostname(hostname) ?? hostname;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/** The app page a failed OAuth flow lands on when `betterAuth.errorUrl` is unset; the starter's login page */
const DEFAULT_ERROR_PATH = '/auth/login';

/**
 * Better-Auth's `onAPIError.errorURL`: where a failed OAuth flow lands when no error URL of the flow's own applies
 * (12.10.0). Its readers in better-auth 1.7.x: the OAuth callback (a callback without a readable state, and every
 * later failure of a flow started without `errorCallbackURL`, through `parseState()`), the `internal_server_error`
 * redirects of `handleOAuthUserInfo()`, the `GET /error` page (which forwards there) and the `oauthProxy()` plugin.
 * Unset, all of them send the browser to Better-Auth's own HTML page on the API host, which offers no way back into
 * the app.
 *
 * Unset → `<appUrl>/auth/login`; an absolute `http(s)` URL as it is; a path with one leading `/` against the app URL;
 * `false` → Better-Auth's page. Anything else, and a path without an app URL, keeps Better-Auth's page with a warning:
 * a misconfiguration must neither stop the boot nor send the browser somewhere nobody chose. A protocol-relative
 * `//host` (and `/\host`, which browsers read the same way) is refused for that reason; Better-Auth's own
 * `appendQueryParams()` would throw on it as well.
 *
 * @param value - `betterAuth.errorUrl` as configured
 * @param appUrl - the app URL, resolved like the other derived links (`resolveServerUrls()`)
 * @returns the URL to hand Better-Auth, or `undefined` for Better-Auth's own page
 */
function resolveErrorUrl(value: unknown, appUrl: string | undefined): string | undefined {
  const againstApp = (appPath: string) => `${appUrl!.replace(/\/$/, '')}${appPath}`;
  if (value === false) {
    return undefined;
  }
  if (value === undefined || value === null) {
    return appUrl ? againstApp(DEFAULT_ERROR_PATH) : undefined;
  }
  const refuse = (reason: string): undefined => {
    logger.warn(`betterAuth.errorUrl ${reason}; failed sign-ins land on Better-Auth's own error page on the API host.`);
    return undefined;
  };
  if (typeof value !== 'string') {
    return refuse(
      `must be an absolute http(s) URL, a path starting with "/" or false (received ${typeof value} ${String(value)})`,
    );
  }
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      if (new URL(trimmed).hostname) {
        return trimmed;
      }
    } catch {
      // refused below
    }
    return refuse(`"${trimmed}" is not a valid URL`);
  }
  if (/^\/(?![/\\])/.test(trimmed)) {
    return appUrl
      ? againstApp(trimmed)
      : refuse(`"${trimmed}" is a path, but no app URL resolves to put it on (set appUrl or baseUrl)`);
  }
  return refuse(`"${trimmed}" must be an absolute http(s) URL, a path starting with "/" or false`);
}

function resolveUrls(options: CreateBetterAuthOptions): ResolvedUrls {
  const { config, serverAppUrl, serverBaseUrl, serverCorsConfig, serverEnv } = options;
  const warnings: string[] = [];

  // Steps 1+2 (baseUrl, appUrl) are delegated to the shared resolver in cookies.helper so that
  // BetterAuth's trustedOrigins and the REST/GraphQL CORS allowlist can never disagree about
  // which app origin this server is reachable under. `cors.deriveAppUrl: false` therefore
  // suppresses the `api.`-strip derivation on this layer too.
  const corsObj = typeof serverCorsConfig === 'object' && serverCorsConfig !== null ? serverCorsConfig : undefined;
  const resolved = resolveServerUrls({
    appUrl: serverAppUrl,
    // Priority: betterAuth.baseUrl > serverBaseUrl (> localhost default, applied by the resolver)
    baseUrl: config.baseUrl || serverBaseUrl,
    deriveAppUrl: corsObj?.deriveAppUrl,
    env: serverEnv,
  });
  const { appUrl, baseUrl } = resolved;

  if (resolved.baseUrlSource === 'localhost-default') {
    warnings.push(`URL: Using localhost default baseUrl="${baseUrl}" (env: '${serverEnv}')`);
  }
  if (resolved.appUrlSource === 'localhost-default') {
    warnings.push(`URL: Using localhost default appUrl="${appUrl}" (env: '${serverEnv}')`);
  }
  if (resolved.appUrlSource === 'derived' && appUrl !== baseUrl) {
    warnings.push(`URL: Auto-derived appUrl="${appUrl}" from baseUrl="${baseUrl}"`);
  }

  // Step 3: Resolve rpId from appUrl (not baseUrl!)
  // rpId should be the domain where the user authenticates (app domain)
  let rpId: string | undefined;
  if (appUrl) {
    rpId = extractRpIdFromUrl(appUrl);
  }

  return { appUrl, baseUrl, rpId, warnings };
}

/**
 * Validates the better-auth configuration and applies fallback secret if needed.
 * Mutates config.secret if fallback is applied.
 *
 * Secret resolution order:
 * 1. betterAuth.secret (if configured and valid)
 * 2. First valid secret from fallbackSecrets array (≥32 chars)
 * 3. Auto-generated secure secret (with warning)
 *
 * @param config - Better-auth configuration
 * @param options - Optional validation context (fallback secrets, passkey normalization)
 */
function validateConfig(
  config: IBetterAuth,
  options?: {
    fallbackSecrets?: (string | undefined)[];
    passkeyNormalization?: PasskeyNormalizationResult;
  },
): ValidationResult {
  const { fallbackSecrets, passkeyNormalization } = options ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];

  // Track secret source for appropriate messaging
  let secretSource: 'auto-generated' | 'explicit' | 'fallback' = 'explicit';
  let resolvedSecret = config.secret;

  // Resolve secret with fallback chain (without mutating the config object)
  if (!resolvedSecret || resolvedSecret.trim() === '') {
    // Try fallback secrets in order
    const validFallback = fallbackSecrets?.find((secret) => secret && isValidSecretLength(secret));

    if (validFallback) {
      resolvedSecret = validFallback;
      secretSource = 'fallback';
    } else {
      // Last resort: auto-generate
      resolvedSecret = getAutoGeneratedSecret();
      secretSource = 'auto-generated';
    }
  }

  // Validate the resolved secret
  const secretValidation = validateSecret(resolvedSecret);
  if (!secretValidation.valid) {
    errors.push(secretValidation.message!);
  } else if (secretValidation.message) {
    warnings.push(secretValidation.message);
  }

  // Log information about secret source
  switch (secretSource) {
    case 'auto-generated':
      warnings.push('BETTER_AUTH: No secret configured - using auto-generated secret.');
      warnings.push('CONSEQUENCE: All user sessions will be invalidated on server restart!');
      // The session consequence above is transient — a restart clears it. This one is not, and it
      // surfaces long after the cause: the JWT plugin PERSISTS a `jwks` document encrypted with
      // whatever secret was active when it was created. Booting once without a secret is therefore
      // enough to leave a row that no later, real secret can decrypt. Nothing fails at the time;
      // `/iam/token` starts answering "Failed to decrypt private key" whenever somebody next asks
      // for a JWT, which on a deployment with few sign-ins can be months later. Observed in
      // production on a key written at setup time.
      warnings.push(
        'CONSEQUENCE: a `jwks` key persisted now is encrypted with THIS throwaway secret and stays ' +
          'unreadable once a real one is configured — /iam/token then fails with "Failed to decrypt ' +
          'private key". Drop the `jwks` collection after setting a permanent secret.',
      );
      warnings.push(
        'FOR PRODUCTION: Set betterAuth.secret in config or provide a valid fallback secret (min 32 chars).',
      );
      warnings.push("Generate with: node -e \"console.log(require('crypto').randomBytes(32).toString('base64'))\"");
      break;
    case 'fallback':
      warnings.push(
        'BETTER_AUTH: Using fallback secret (backwards compatible). Consider setting betterAuth.secret explicitly.',
      );
      // The same persistence trap as the auto-generated branch, and MORE likely to be walked into,
      // because this transition is a planned upgrade step rather than an accident: a deployment
      // runs on `jwt.secret`, the JWT plugin persists a `jwks` document encrypted with it, and
      // months later somebody "configures betterAuth properly" with a NEW value. The key is then
      // unreadable, nothing fails at the time, and `/iam/token` starts answering "Failed to
      // decrypt private key" whenever the next JWT is requested. Observed in production, where
      // cause and symptom were five weeks apart.
      warnings.push(
        'BEFORE setting betterAuth.secret later: any `jwks` key persisted now is encrypted with THIS ' +
          'fallback secret. Setting a DIFFERENT explicit secret makes it unreadable and /iam/token ' +
          'then fails with "Failed to decrypt private key" — reuse the same value, or drop the `jwks` ' +
          'collection when you change it.',
      );
      break;
    // 'explicit' - no warning needed, explicitly configured
  }

  // Validate baseUrl
  if (config.baseUrl && !isValidUrl(config.baseUrl)) {
    errors.push(`Invalid baseUrl format: ${config.baseUrl}`);
  }

  // Validate trustedOrigins (if explicitly configured)
  if (config.trustedOrigins) {
    for (const origin of config.trustedOrigins) {
      if (!isValidUrl(origin)) {
        errors.push(`Invalid trustedOrigin format: ${origin}`);
      }
    }
  }

  // Validate auto-detected trustedOrigins from passkey normalization
  if (passkeyNormalization?.trustedOrigins) {
    for (const origin of passkeyNormalization.trustedOrigins) {
      if (!isValidUrl(origin)) {
        errors.push(`Invalid auto-detected trustedOrigin format: ${origin}`);
      }
    }
  }

  // Validate passkey origin (only if passkey is enabled after normalization)
  if (passkeyNormalization?.enabled && passkeyNormalization.normalizedConfig) {
    const normalizedOrigin = passkeyNormalization.normalizedConfig.origin;
    if (!isValidUrl(normalizedOrigin)) {
      errors.push(`Invalid passkey origin format: ${normalizedOrigin}`);
    }
  }

  // Validate social providers dynamically
  // Providers are enabled by default unless explicitly disabled (enabled: false)
  // We only validate credentials for providers that are not explicitly disabled
  if (config.socialProviders) {
    for (const [name, provider] of Object.entries(config.socialProviders)) {
      // Provider is considered active if: configured AND not explicitly disabled
      if (provider && provider.enabled !== false) {
        // Validate that credentials are provided for active providers
        const hasClientId = !!provider.clientId;
        const hasClientSecret = !!provider.clientSecret;

        if (hasClientId && hasClientSecret) {
          // Both credentials present - provider is fully configured
          continue;
        } else if (hasClientId || hasClientSecret) {
          // Only one credential provided - this is an error
          if (!hasClientId) {
            errors.push(`Social provider '${name}' is missing clientId`);
          }
          if (!hasClientSecret) {
            errors.push(`Social provider '${name}' is missing clientSecret`);
          }
        } else {
          // No credentials provided, but the provider is configured and not disabled
          // This is likely a configuration mistake - warn the user
          warnings.push(
            `Social provider '${name}' is configured but missing both clientId and clientSecret. ` +
              `Set 'enabled: false' to disable it explicitly, or provide credentials to enable it.`,
          );
        }
      }
    }
  }

  return {
    errors,
    resolvedSecret,
    valid: errors.length === 0,
    warnings,
  };
}

/**
 * Validates the secret strength
 * Requirements: min 32 chars, should contain mixed characters
 */
function validateSecret(secret: string): { message?: string; valid: boolean } {
  if (!secret || secret.length < 32) {
    return { message: 'Secret must be at least 32 characters long', valid: false };
  }

  // Check for character diversity (at least 2 of: lowercase, uppercase, numbers, special)
  const hasLowercase = /[a-z]/.test(secret);
  const hasUppercase = /[A-Z]/.test(secret);
  const hasNumbers = /[0-9]/.test(secret);
  const hasSpecial = /[^a-zA-Z0-9]/.test(secret);
  const diversityCount = [hasLowercase, hasUppercase, hasNumbers, hasSpecial].filter(Boolean).length;

  if (diversityCount < 2) {
    return {
      message: 'Secret should contain at least 2 different character types (lowercase, uppercase, numbers, special)',
      valid: true, // Warning only, not an error
    };
  }

  return { valid: true };
}
