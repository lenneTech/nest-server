import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { InjectConnection } from '../../common/persistence/mongo/mongoose-compat.js';
import {
  freshSessionMiddleware,
  requestOnlySessionMiddleware,
  sensitiveSessionMiddleware,
  sessionMiddleware,
} from 'better-auth/api';
import { symmetricDecrypt } from 'better-auth/crypto';
import { createJwk } from 'better-auth/plugins';
import { Request } from 'express';
import type { Response as ExpressResponse } from 'express';
import { errors as joseErrors, importJWK, jwtVerify } from 'jose';
import type { Connection } from 'mongoose';

import {
  isCookiesEnabled,
  isDeployedEnv,
  isExposeTokenInBodyEnabled,
  shouldConvertSessionTokenToJwt,
} from '../../common/helpers/cookies.helper.js';
import { type ExpirySweep, scheduleExpirySweep } from '../../common/persistence/expiry-sweep.js';
import { isQueryableString } from '../../common/helpers/input.helper.js';
import { maskEmail, maskToken } from '../../common/helpers/logging.helper.js';
import { type IBetterAuth, ICookiesConfig } from '../../common/interfaces/server-options.interface.js';
import { ConfigService } from '../../common/services/config.service.js';
import { expressAppOf, TrustProxyUndecidedError } from '../../common/services/core-trust-proxy.initializer.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { resolveBetterAuthCookiePrefix } from './better-auth-cookie-prefix.helper.js';
import type { BetterAuthInstance } from './better-auth.config.js';
import { legacyCredentialAccountIssuer, usesLegacyAccountIssuer } from './core-better-auth-account-issuer.helper.js';
import {
  BUILT_IN_BETTER_AUTH_PLUGIN_IDS,
  HANDLER_SESSION_PATHS,
  isUnavailableOperation,
  toOpenApiPath,
  unavailableBetterAuthOperations,
} from './core-better-auth-openapi.helper.js';
import type { IBetterAuthOpenApiDocument, IBetterAuthRuntime } from './core-better-auth-openapi.helper.js';
import { cachedJwtSession, cachedJwtSessionRecord, rememberJwtSession } from './core-better-auth-jwt-session.cache.js';
import {
  DEFAULT_JWKS_GRACE_PERIOD,
  isRetiredJwk,
  jwkAlgorithm,
  JWKS_PILE,
  JWKS_RENEW_BEFORE,
  JWKS_SUPERSEDED_MIN_AGE,
} from './core-better-auth-jwks.helper.js';
import { isBetterAuthJwtEnabled } from './core-better-auth-jwt-default.helper.js';
import { takeBetterAuthDatabaseOutage } from './core-better-auth-outage.helper.js';
import {
  isEmailAndPasswordSignInEnabled,
  isPasskeyConfigured,
  isTwoFactorConfigured,
} from './core-better-auth-sign-in-factors.helper.js';
import {
  offeredTwoFactorMethods,
  type ResolvedTwoFactorMethods,
  resolveTwoFactorMethods,
  type TwoFactorMethod,
} from './core-better-auth-two-factor.helper.js';
import {
  describeRejectedJwt,
  type JwtRejectionKind,
  JwtRejectionThrottle,
  type JwtVerificationContext,
  jwtVerificationContextFromRequest,
} from './core-better-auth-jwt-rejection.helper.js';
import { bearerTokenFromHeader, isJwtShaped } from './core-better-auth-token.helper.js';
import { BetterAuthSessionUser } from './core-better-auth-user.mapper.js';
import { presentSessionTokens } from './core-better-auth-session-token.helper.js';
import {
  convertExpressHeaders,
  parseCookieHeader,
  sendWebResponse,
  signCookieValueIfNeeded,
} from './core-better-auth-web.helper.js';
import {
  ACCOUNT_ISSUER_BACKFILL_ID,
  BACKFILL_MARKER_COLLECTION,
  BETTER_AUTH_CONFIG,
  BETTER_AUTH_COOKIE_DOMAIN,
  BETTER_AUTH_INSTANCE,
  DEFAULT_ACCOUNT_ACCOUNT_ID_FIELD,
  DEFAULT_ACCOUNT_ISSUER_FIELD,
  DEFAULT_ACCOUNT_MODEL_NAME,
} from './core-better-auth.constants.js';
import { getBetterAuthSqlStore } from './core-better-auth-sql.registry.js';

/**
 * Result of a session validation
 */
export interface SessionResult {
  session: null | {
    [key: string]: any;
    expiresAt: Date;
    id: string;
    userId: string;
  };
  user: BetterAuthSessionUser | null;
}

/**
 * @deprecated Import from `./core-better-auth.constants` instead. Re-exported only
 * so existing deep imports keep working; it will be dropped in a future MINOR.
 *
 * Do NOT import these tokens from here inside the better-auth module itself — they
 * must come from the constants leaf, or module and service start importing each
 * other again and SWC builds crash with a temporal-dead-zone ReferenceError
 * (see core-better-auth.constants.ts).
 *
 * NOTE: the `@deprecated` tag above is documentation only — TypeScript does not
 * honor JSDoc on an `export … from` declaration. Do NOT try to "fix" that by
 * re-declaring the tokens as local `const`s: that would give the barrel two
 * distinct declarations of the same name and turn its `export *` into a TS2308
 * ambiguity error. The mechanical guards are `pnpm run check:swc-tdz` and
 * `tests/unit/better-auth-di-tokens.spec.ts`.
 */
export { BETTER_AUTH_CONFIG, BETTER_AUTH_COOKIE_DOMAIN } from './core-better-auth.constants.js';

/** A signing key row as the JWKS upkeep reads it from Better-Auth's `jwks` model */
interface JwksRow {
  alg?: null | string;
  createdAt?: Date | string;
  expiresAt?: Date | string | null;
  id: string;
}

/** The part of Better-Auth's database adapter the JWKS upkeep uses (12.20.0) */
interface JwksAdapter {
  deleteMany(args: { model: 'jwks'; where: { field: string; operator?: string; value: unknown }[] }): Promise<unknown>;
  findMany(args: {
    limit?: number;
    model: 'jwks';
    sortBy?: { direction: 'asc' | 'desc'; field: string };
    where?: { field: string; operator?: string; value: unknown }[];
  }): Promise<JwksRow[] | null | undefined>;
  update(args: {
    model: 'jwks';
    update: Record<string, unknown>;
    where: { field: string; value: unknown }[];
  }): Promise<unknown>;
}

/** The options of Better-Auth's JWT plugin the framework reads */
interface JwtPluginOptions {
  adapter?: { getJwks?: unknown };
  jwks?: { gracePeriod?: number; keyPairConfig?: { alg?: string }; rotationInterval?: number };
}

/**
 * Whether an existing index does the work of the wanted one: the same key in the same order, usable for every document
 * and every comparison, and for a TTL index the same expiry (an index without it never deletes anything).
 */
function servesIndex(
  existing: Record<string, any>,
  key: Record<string, 1>,
  options?: { expireAfterSeconds?: number; sparse?: boolean },
): boolean {
  return (
    JSON.stringify(existing.key) === JSON.stringify(key) &&
    existing.expireAfterSeconds === options?.expireAfterSeconds &&
    !existing.partialFilterExpression &&
    !existing.collation &&
    !existing.hidden &&
    (!existing.sparse || !!options?.sparse)
  );
}

/**
 * CoreBetterAuthService provides a NestJS-friendly wrapper around the better-auth instance.
 *
 * This service:
 * - Provides access to the better-auth API
 * - Offers typed methods for common auth operations
 * - Handles the case when better-auth is disabled gracefully
 *
 * @example
 * ```typescript
 * @Injectable()
 * export class MyService {
 *   constructor(private readonly betterAuthService: CoreBetterAuthService) {}
 *
 *   async doSomething() {
 *     if (this.betterAuthService.isEnabled()) {
 *       const api = this.betterAuthService.getApi();
 *       // Use better-auth API
 *     }
 *   }
 * }
 * ```
 */
@Injectable()
export class CoreBetterAuthService implements OnApplicationBootstrap, OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(CoreBetterAuthService.name);
  protected expirySweep?: ExpirySweep;

  /** Upkeep of the JWT signing keys while they rotate, see startJwksRotation() */
  protected jwksSweep?: ExpirySweep;
  private readonly config: IBetterAuth;
  private openApiSchema: IBetterAuthOpenApiDocument | undefined;
  private unavailableOperations: Set<string> | undefined;
  // Cached cookie prefix — frozen on first read so the value cannot drift away
  // from the Better-Auth instance (which captured it at bootstrap). Without
  // this cache a test or fork that mutates `process.env.COOKIE_PREFIX` after
  // boot would push the service and the Better-Auth instance out of lockstep.
  private cachedCookiePrefix: null | string = null;
  // Rejected JWTs are warned about at most once per hour and issuer or stored key (12.14.1)
  protected readonly jwtRejectionThrottle = new JwtRejectionThrottle();

  constructor(
    @Optional() @Inject(BETTER_AUTH_INSTANCE) private readonly authInstance: BetterAuthInstance | null,
    @Optional() @InjectConnection() private readonly connection?: Connection,
    @Inject(BETTER_AUTH_CONFIG) @Optional() private readonly resolvedConfig?: IBetterAuth | null,
    // ConfigService is last because it's only needed as fallback when resolvedConfig is not provided
    @Optional() private readonly configService?: ConfigService,
    @Inject(BETTER_AUTH_COOKIE_DOMAIN) @Optional() private readonly cookieDomain?: string | null,
  ) {
    // Use resolvedConfig if provided (has fallback secret applied), otherwise get fresh from ConfigService
    // Better-Auth is enabled by default (zero-config) - only disabled if explicitly set to false
    this.config = this.resolvedConfig || this.configService?.get<IBetterAuth>('betterAuth') || {};
  }

  /** A property, so a subclass with its own constructor keeps it. The factories of CoreBetterAuthModule set it. */
  @Optional()
  @Inject(HttpAdapterHost)
  protected readonly httpAdapterHost?: HttpAdapterHost;

  /**
   * Boot steps for the better-auth integration.
   *
   * Two jobs live here and they are deliberately separate methods: ensuring indices is a
   * PERFORMANCE concern that repeats forever and degrades gracefully (hence `warn`), while the
   * issuer backfill is a CORRECTNESS concern that should happen once and locks users out when it
   * does not (hence `error`). Keeping them in one method made those two severities look like one
   * decision.
   *
   * Order matters: the backfill's update can use the `{ providerId: 1, userId: 1 }` index created
   * below, so indices come first.
   *
   * Which account step runs depends on the INSTALLED better-auth, not on this package's version:
   * 1.7.0–1.7.2 key accounts by issuer and need the backfill; 1.7.3+ dropped the issuer and need the
   * unique index those versions left behind removed instead. A project that has not raised its
   * better-auth pin yet therefore keeps working exactly as before.
   */
  async onModuleInit(): Promise<void> {
    // Both steps concern MongoDB's collections: on a SQL source Better-Auth's migrator created the tables and indices
    if (!this.isEnabled() || !this.connection?.db || getBetterAuthSqlStore()) return;

    await this.ensureIndices();
    if (usesLegacyAccountIssuer()) {
      await this.backfillAccountIssuers();
    } else {
      await this.dropLegacyAccountIssuerIndex();
    }
  }

  /**
   * Prepares the OpenAPI description of Better-Auth's own routes for `setupSwagger()`.
   *
   * Its own hook rather than part of `onModuleInit()`, which returns early without a database
   * connection: the description depends on the configured plugins only. Built once here because the
   * Swagger document factory is synchronous while Better-Auth's generator is not.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.prepareOpenApiSchema();
    this.startExpirySweep();
    this.warnSurvivingSessions();
    await this.warnUndecidedClientIp();
    await this.checkStoredSecretsDecrypt();
    await this.startJwksRotation();
  }

  /**
   * Keeps the rotation of the JWT signing key going (12.20.0), at boot and then every 15 minutes: deletes the keys whose
   * grace period is over, gives keys without an expiry one, clears a pile of superseded keys and mints the next key
   * before the current one expires (12.22.0). Does nothing without a rotation interval or with a key
   * store of the project's own (`adapter.getJwks`). A failure is a warning: the current key keeps signing.
   *
   * Not only at boot, for two reasons. During a rolling deployment an old replica, still without the rotation, mints a
   * key WITHOUT an expiry as soon as the old one expires, and the new replicas would sign with it from then on. And
   * Better-Auth reads at most 100 keys: with 100 expired ones left lying it finds no live key and mints one per JWT.
   */
  protected async startJwksRotation(): Promise<void> {
    if (!this.isEnabled() || !this.getJwksOptions().rotationInterval || this.jwksSweep) {
      return;
    }
    const maintain = async () => {
      await this.deleteRetiredJwks();
      await this.expireJwksWithoutExpiry();
      await this.deleteSupersededJwks();
      await this.renewSigningJwk();
    };
    try {
      await maintain();
    } catch (error) {
      this.logger.warn(
        'The rotation of the JWT signing key could not be started, the current key keeps signing: ' +
          (error instanceof Error ? error.message : 'Unknown error'),
      );
    }
    this.jwksSweep = scheduleExpirySweep('iam-jwks', maintain, { logger: this.logger });
  }

  /** Better-Auth's adapter while it holds the signing keys itself, else `undefined` */
  private async jwksAdapter(): Promise<JwksAdapter | undefined> {
    const context = await (this.getInstance() as { $context?: Promise<{ adapter?: JwksAdapter }> } | null)?.$context;
    return this.getJwtPluginOptions()?.adapter?.getJwks ? undefined : context?.adapter;
  }

  /** Deletes the signing keys whose grace period is over: they verify nothing any more */
  protected async deleteRetiredJwks(): Promise<void> {
    const adapter = await this.jwksAdapter();
    const value = new Date(Date.now() - (this.getJwksOptions().gracePeriod ?? DEFAULT_JWKS_GRACE_PERIOD) * 1000);
    await adapter?.deleteMany({ model: 'jwks', where: [{ field: 'expiresAt', operator: 'lte', value }] });
  }

  /**
   * Gives signing keys without an expiry one: creation plus interval, at the earliest now. Better-Auth stamps
   * `expiresAt` only on keys it mints while the rotation is on and signs with a key without one forever. At the earliest
   * now, because the grace period counts from the expiry: a date in the past could refuse JWTs that are still valid.
   */
  protected async expireJwksWithoutExpiry(): Promise<void> {
    const adapter = await this.jwksAdapter();
    const interval = this.getJwksOptions().rotationInterval;
    if (!adapter || !interval) {
      return;
    }
    const now = Date.now();
    const rows: JwksRow[] =
      (await adapter.findMany({ model: 'jwks', sortBy: { direction: 'desc', field: 'createdAt' } })) ?? [];
    for (const row of rows.filter((candidate) => !candidate?.expiresAt)) {
      const created = new Date(row.createdAt).getTime();
      const expiresAt = new Date(Math.max(now, (Number.isNaN(created) ? now : created) + interval * 1000));
      await adapter.update({ model: 'jwks', update: { expiresAt }, where: [{ field: 'id', value: row.id }] });
      this.logger.log(`JWT signing key ${row.id} had no expiry and now expires ${expiresAt.toISOString()}`);
    }
  }

  /**
   * Clears the keys a burst left behind (12.22.0), before they fill the one page of 100 keys Better-Auth reads. Only with
   * more than 75 keys. Better-Auth signs with the newest key of that page, which with more than 100 keys need not be the
   * newest one stored. So per algorithm that key stays, and the newest one from before the cutoff with all newer ones.
   * The cutoff is the grace period, at most half the interval, so that the pile is gone before its keys expire together;
   * never less than a day, unless the grace period is shorter. With an interval below a day a pile heals after that day.
   */
  protected async deleteSupersededJwks(): Promise<void> {
    const adapter = await this.jwksAdapter();
    const { gracePeriod = DEFAULT_JWKS_GRACE_PERIOD, rotationInterval } = this.getJwksOptions();
    if (!adapter || !rotationInterval) {
      return;
    }
    // Unsorted and without a limit, as Better-Auth reads the keys to pick the one it signs with
    const page: JwksRow[] = (await adapter.findMany({ model: 'jwks' })) ?? [];
    if (page.length <= JWKS_PILE) {
      return;
    }
    const createdAt = (row: JwksRow) => new Date(row.createdAt).getTime();
    const age = Math.min(gracePeriod, Math.max(rotationInterval / 2, JWKS_SUPERSEDED_MIN_AGE));
    const cutoff = new Date(Date.now() - age * 1000);
    for (const alg of new Set(page.map((row) => row.alg).filter(Boolean))) {
      const ofAlg = { field: 'alg', value: alg };
      const [successor] =
        (await adapter.findMany({
          limit: 1,
          model: 'jwks',
          sortBy: { direction: 'desc', field: 'createdAt' },
          where: [ofAlg, { field: 'createdAt', operator: 'lte', value: cutoff }],
        })) ?? [];
      if (!successor) {
        continue;
      }
      const signing = page.filter((row) => row.alg === alg).sort((a, b) => createdAt(b) - createdAt(a))[0];
      await adapter.deleteMany({
        model: 'jwks',
        where: [
          ofAlg,
          { field: 'createdAt', operator: 'lt', value: new Date(successor.createdAt) },
          { field: 'id', operator: 'ne', value: signing.id },
        ],
      });
      this.logger.warn(`More than ${JWKS_PILE} JWT signing keys stored: the superseded ${alg} keys were deleted`);
    }
  }

  /**
   * Mints the next signing key while the current one is still valid (12.22.0). Better-Auth mints it only when a request
   * finds no valid key, and without a lock: every request arriving in that moment mints a key of its own. More than 100
   * of them fill the one page of keys Better-Auth reads; once they expire together it finds no live key any more and
   * mints one per JWT. Several replicas may still mint one key each, which is harmless.
   */
  protected async renewSigningJwk(): Promise<void> {
    const adapter = await this.jwksAdapter();
    const interval = this.getJwksOptions().rotationInterval;
    if (!adapter || !interval) {
      return;
    }
    const validUntil = Date.now() + Math.min(JWKS_RENEW_BEFORE, interval / 2) * 1000;
    // Newest first: the adapter returns at most 100 rows, and the newest key is the one that lasts longest
    const rows: JwksRow[] =
      (await adapter.findMany({ model: 'jwks', sortBy: { direction: 'desc', field: 'createdAt' } })) ?? [];
    if (rows.some((row) => !row.expiresAt || new Date(row.expiresAt).getTime() > validUntil)) {
      return;
    }
    const context = await (this.getInstance() as { $context?: Promise<unknown> } | null)?.$context;
    const key = await createJwk(
      { context } as Parameters<typeof createJwk>[0],
      this.getJwtPluginOptions() as Parameters<typeof createJwk>[1],
    );
    this.logger.log(`JWT signing key ${key.id} minted ahead of the expiry, it signs from now on`);
  }

  /** The options the JWT plugin runs with — also when the project registered the plugin itself */
  private getJwtPluginOptions(): JwtPluginOptions | undefined {
    const plugins = (
      this.getInstance() as { options?: { plugins?: { id?: string; options?: JwtPluginOptions }[] } } | null
    )?.options?.plugins;
    return plugins?.find((plugin) => plugin?.id === 'jwt')?.options;
  }

  private getJwksOptions(): NonNullable<JwtPluginOptions['jwks']> {
    return this.getJwtPluginOptions()?.jwks ?? {};
  }

  /**
   * Logs ONE error at boot when data Better-Auth encrypted with its secret no longer decrypts with the secret in use
   * (12.15.5): the private key of the newest JWT signing key (`jwks`) and the TOTP secrets of two-factor users
   * (`twoFactor`, up to five rows). Both are encrypted with Better-Auth's `secretConfig`, so a deployment that took
   * over its database under a NEW `betterAuth.secret` boots without complaint, and the only symptom is a 500 on
   * every `GET <basePath>/token` ("Failed to decrypt private key"), or two-factor users who cannot sign in, possibly
   * for months. Reads through Better-Auth's own adapter, so MongoDB and SQL sources alike. Never deletes anything and
   * never logs key material or the secret; a failure of the check itself only goes to the debug log.
   */
  protected async checkStoredSecretsDecrypt(): Promise<void> {
    if (!this.isEnabled()) {
      return;
    }
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      const key = context?.secretConfig ?? context?.secret;
      const adapter = context?.adapter;
      if (!key || typeof adapter?.findMany !== 'function') {
        return;
      }
      const plugins: { id?: string; options?: any }[] = context.options?.plugins ?? [];
      const decrypts = async (data: () => string): Promise<boolean> => {
        try {
          await symmetricDecrypt({ data: data(), key });
          return true;
        } catch {
          return false;
        }
      };
      const basePath = this.getBasePath();

      const jwtPlugin = plugins.find((plugin) => plugin?.id === 'jwt');
      if (jwtPlugin && !jwtPlugin.options?.jwks?.disablePrivateKeyEncryption && !jwtPlugin.options?.adapter?.getJwks) {
        const now = Date.now();
        const latest = ((await adapter.findMany({ model: 'jwks' })) ?? [])
          .filter((row: any) => !row?.expiresAt || new Date(row.expiresAt).getTime() > now)
          .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
        if (latest?.privateKey && !(await decrypts(() => JSON.parse(latest.privateKey)))) {
          this.logger.error(
            'Better-Auth cannot decrypt the private key of its newest JWT signing key (`jwks`) with the secret in use: ' +
              'the key was written under a different `betterAuth.secret`. Every `GET ' +
              `${basePath}/token\` answers 500 ("Failed to decrypt private key"), so clients that sign in with JWTs ` +
              'stay on cookies or fail. Fix: restore the previous secret as `betterAuth.secret` (to change the secret, ' +
              'name the new one in `betterAuth.secrets` and keep the old one there), or delete the rows of `jwks`. ' +
              'Better-Auth then mints a new key on the next request, and JWTs issued under the old key stop verifying.',
          );
        }
      }

      if (plugins.some((plugin) => plugin?.id === 'two-factor')) {
        const rows = ((await adapter.findMany({ limit: 5, model: 'twoFactor' })) ?? []).filter(
          (row: any) => typeof row?.secret === 'string' && row.secret,
        );
        let failed = 0;
        for (const row of rows) {
          if (!(await decrypts(() => row.secret))) {
            failed++;
          }
        }
        if (failed) {
          this.logger.error(
            `Better-Auth cannot decrypt the two-factor secrets (\`twoFactor\`) with the secret in use: ${failed} of ` +
              `${rows.length} checked rows were written under a different \`betterAuth.secret\`. These users cannot ` +
              'complete a sign-in that asks for their second factor. Fix: restore the previous secret as ' +
              '`betterAuth.secret` (to change the secret, name the new one in `betterAuth.secrets` and keep the old ' +
              'one there). Deleting the rows is no fix: each affected user then needs two-factor authentication reset ' +
              'and enrolls again.',
          );
        }
      }
    } catch (error) {
      this.logger.debug(
        `Check of the stored Better-Auth secrets skipped: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /**
   * Reports at boot that Better-Auth's own rate limit runs (on by default in production) while `trustProxy` is not set:
   * a warning (12.15.4), and since 12.25.0 a deployment behind Express refuses to start. nest-server then forwards `X-Forwarded-For` as it arrived (`betterAuthForwardedFor()`), and
   * Better-Auth takes a client IP from it only when it holds exactly one address: behind a proxy that appends to the
   * header, and for requests reaching the API without one (server-side rendering over an internal URL), every client
   * shares one counter per path. Nothing in the request path shows that, so the first symptom would be users refused
   * with 429. Silent when the project set `advanced.ipAddress` itself or Express' `trust proxy` in `main.ts`.
   */
  protected async warnUndecidedClientIp(): Promise<void> {
    if (!this.isEnabled() || ConfigService.getFastButReadOnly('trustProxy') !== undefined) {
      return;
    }
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      const ipAddress = context?.options?.advanced?.ipAddress;
      if (
        !context?.rateLimit?.enabled ||
        ipAddress?.ipAddressHeaders?.length ||
        ipAddress?.trustedProxies?.length ||
        ipAddress?.disableIpTracking
      ) {
        return;
      }
    } catch {
      return;
    }
    const app = expressAppOf(this.httpAdapterHost);
    if (app?.get('trust proxy')) {
      return;
    }
    if (app && isDeployedEnv(ConfigService.getFastButReadOnly<string>('env'))) {
      throw new TrustProxyUndecidedError(["Better-Auth's own rate limit"]);
    }
    this.logger.warn(
      "Better-Auth's own rate limit is active and `trustProxy` is not set: Better-Auth takes the client IP from " +
        'X-Forwarded-For only when that header holds exactly one address. Behind a proxy that appends to it, and for ' +
        'requests reaching the API without it (server-side rendering over an internal URL), all clients share ONE ' +
        'counter per path: 3 per 10 s on sign-in, two-factor and change-password, 3 per 60 s on password-reset and ' +
        'verification mails. Set `trustProxy` to the number of proxy hops in front of this app (e.g. `trustProxy: 1`), ' +
        'or `trustProxy: false` if nothing proxies it: nest-server then hands Better-Auth request.ip.',
    );
  }

  /** `revokeSessionsOnPasswordReset: false` leaves whoever took an account over signed in after the reset (12.25.0) */
  protected warnSurvivingSessions(): void {
    const options = (this.getInstance() as null | { options?: { emailAndPassword?: Record<string, unknown> } })?.options
      ?.emailAndPassword;
    if (this.isEnabled() && options?.enabled !== false && options?.revokeSessionsOnPasswordReset === false) {
      this.logger.warn(
        'SECURITY WARNING: betterAuth.emailAndPassword.revokeSessionsOnPasswordReset is false, so existing sessions ' +
          'and API tokens survive a password reset: whoever took an account over stays signed in. Remove the setting ' +
          '(default: true).',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    // Before the data sources close their connections (onApplicationShutdown)
    await this.expirySweep?.stop();
    await this.jwksSweep?.stop();
  }

  /**
   * On a SQL source, removes expired sessions and verification values periodically (`scheduleExpirySweep()`): there is
   * no TTL index, and Better-Auth deletes neither an expired session nor, unless one is looked up, an expired
   * verification value. MongoDB keeps its TTL index and gets no sweep.
   */
  protected startExpirySweep(): void {
    const sql = getBetterAuthSqlStore();
    if (!this.isEnabled() || !sql || this.expirySweep) {
      return;
    }
    this.expirySweep = scheduleExpirySweep(
      'iam',
      async () => {
        const { sessions, verificationValues } = await sql.deleteExpired();
        if (sessions || verificationValues) {
          this.logger.debug(`Removed ${sessions} expired session(s) and ${verificationValues} verification value(s)`);
        }
      },
      { logger: this.logger },
    );
  }

  /**
   * The OpenAPI description of the routes Better-Auth serves itself under the base path — exactly the
   * ones the configured plugins add (paths relative to the base path, OpenAPI 3.1). `undefined` when
   * Better-Auth is disabled or the description could not be generated.
   */
  getOpenApiSchema(): IBetterAuthOpenApiDocument | undefined {
    return this.openApiSchema;
  }

  /**
   * Operations under the base path that the running Better-Auth options make answer an error for every
   * caller (`unavailableBetterAuthOperations()`), read from the live instance at bootstrap — so options a
   * project passes through `betterAuth.options` count too. `setupSwagger()` applies them to the
   * controller's own routes as well. `undefined` before bootstrap or when Better-Auth is disabled.
   */
  getUnavailableOperations(): Set<string> | undefined {
    return this.unavailableOperations;
  }

  /**
   * Runs Better-Auth's OpenAPI generator, which it exposes through the `openAPI()` plugin
   * `buildPlugins()` registers. A failure costs the Swagger document its generated routes, never the boot.
   */
  /**
   * The operations (`<method> <openapi path>`) Better-Auth answers only with a session: a session
   * middleware in the endpoint's `use` chain (directly or nested), a check in its handler
   * (`HANDLER_SESSION_PATHS`), or — unknowable, so assumed — a plugin nest-server does not register
   * itself (`BUILT_IN_BETTER_AUTH_PLUGIN_IDS`).
   *
   * `undefined` when no endpoint carries one of the middlewares — then the instance's middlewares are
   * not the ones imported here (two copies of better-auth), the distinction cannot be made, and every
   * route keeps the global requirement. A public route documented as authenticated costs a header; a
   * session route documented as public sends clients without one.
   */
  protected sessionGuardedOperations(): Set<string> | undefined {
    const middlewares = new Set<unknown>([
      freshSessionMiddleware,
      requestOnlySessionMiddleware,
      sensitiveSessionMiddleware,
      sessionMiddleware,
    ]);
    // A middleware guards when it IS one of them or runs one itself — `organization()` nests
    // sessionMiddleware inside its own. Depth-bounded, so a cyclic chain cannot hang the bootstrap.
    const guards = (middleware: unknown, depth = 0): boolean =>
      depth < 5 &&
      (middlewares.has(middleware) ||
        ((middleware as { options?: { use?: unknown[] } })?.options?.use ?? []).some((inner) =>
          guards(inner, depth + 1),
        ));
    // Routes of plugins nest-server does not register itself keep the global requirement: their own
    // middleware may check the session in its body (`admin()` does), which nothing here can see.
    const plugins = ((this.getInstance() as unknown as { options?: { plugins?: unknown[] } })?.options?.plugins ??
      []) as { endpoints?: Record<string, { path?: unknown }>; id?: string }[];
    const foreignPaths = new Set(
      plugins
        .filter((plugin) => !BUILT_IN_BETTER_AUTH_PLUGIN_IDS.includes(String(plugin?.id)))
        .flatMap((plugin) => Object.values(plugin?.endpoints ?? {}).map((endpoint) => endpoint?.path)),
    );
    const endpoints = Object.values((this.getApi() ?? {}) as Record<string, unknown>) as {
      options?: { method?: string | string[]; use?: unknown[] };
      path?: string;
    }[];
    const operations = new Set<string>();
    let middlewareSeen = false;
    for (const endpoint of endpoints) {
      if (typeof endpoint?.path !== 'string') continue;
      const byMiddleware = !!endpoint.options?.use?.some((middleware) => guards(middleware));
      middlewareSeen ||= byMiddleware;
      if (!byMiddleware && !HANDLER_SESSION_PATHS.includes(endpoint.path) && !foreignPaths.has(endpoint.path)) {
        continue;
      }
      for (const method of ([] as string[]).concat(endpoint.options?.method ?? [])) {
        operations.add(`${method.toLowerCase()} ${toOpenApiPath(endpoint.path)}`);
      }
    }
    if (!middlewareSeen) {
      this.logger.warn(
        "Could not tell which Better-Auth routes need a session (no endpoint uses better-auth's session " +
          'middleware as imported here); Swagger documents all of them as authenticated',
      );
      return undefined;
    }
    return operations;
  }

  protected async prepareOpenApiSchema(): Promise<void> {
    if (!this.isEnabled()) return;
    const api = this.getApi() as { generateOpenAPISchema?: () => Promise<unknown> } | null;
    if (typeof api?.generateOpenAPISchema !== 'function') return;
    try {
      const schema = (await api.generateOpenAPISchema()) as IBetterAuthOpenApiDocument;
      // The generator lists every registered endpoint, including those the running options make
      // answer an error for everybody (POST /get-session without deferSessionRefresh, social routes
      // without a provider, OTP routes without sendOTP, …). Only what can succeed is described.
      const context = (await (this.getInstance() as unknown as { $context?: Promise<IBetterAuthRuntime> })
        ?.$context) as IBetterAuthRuntime | undefined;
      const unavailable = unavailableBetterAuthOperations(context);
      this.unavailableOperations = unavailable;
      // The generator also marks every route bearer-only, public ones included. What a route needs is
      // what Better-Auth enforces on it, so that replaces the generator's guess: `security: []` for a
      // public route, none (the document's global requirement) for one that needs a session.
      const sessionGuarded = this.sessionGuardedOperations();
      for (const [path, item] of Object.entries(schema.paths ?? {})) {
        for (const method of Object.keys(item)) {
          if (isUnavailableOperation(unavailable, method, path)) {
            delete item[method];
            continue;
          }
          const operation = item[method] as { security?: unknown[] } | undefined;
          if (operation && typeof operation === 'object') {
            if (!sessionGuarded || sessionGuarded.has(`${method} ${path}`)) {
              delete operation.security;
            } else {
              operation.security = [];
            }
          }
        }
        if (!Object.keys(item).length) {
          delete schema.paths[path];
        }
      }
      this.openApiSchema = schema;
    } catch (error) {
      this.logger.warn(
        `Could not describe Better-Auth's routes for Swagger: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  /**
   * Ensures the indices this module relies on exist on the session, users, account and verification collections.
   *
   * Better-Auth creates indices of its own, under its own names (`account_userId_idx`, `session_token_uidx`, …), and
   * MongoDB refuses a second index on the same key under another name. An index that already serves the purpose is
   * therefore left alone, whoever created it. Every index is ensured and reported on its own: one warning for all of
   * them hid whether the TTL index was missing.
   */
  protected async ensureIndices(): Promise<void> {
    const db = this.connection?.db;
    if (!db) return;

    const wanted: {
      collection: string;
      key: Record<string, 1>;
      options?: { expireAfterSeconds?: number; sparse?: boolean };
    }[] = [
      // Session: token lookup (getSessionByToken) and user+expiry lookup (getActiveSessionForUser)
      { collection: 'session', key: { token: 1 } },
      { collection: 'session', key: { userId: 1, expiresAt: 1 } },
      // Users: iamId lookup (mapSessionUser uses $or with email and iamId)
      { collection: 'users', key: { iamId: 1 }, options: { sparse: true } },
      // Account: userId lookup ($lookup in getMigrationStatus) and providerId filtering
      { collection: 'account', key: { userId: 1 } },
      { collection: 'account', key: { providerId: 1, userId: 1 } },
      // Verification: identifier lookup (findVerificationValue runs on every verify/reset).
      { collection: 'verification', key: { identifier: 1 } },
      // Verification TTL — this one is correctness, not just speed. Better-Auth writes a
      // verification document per email-verification AND per password-reset request, and removes
      // it only when the token is CONSUMED. `POST /iam/request-password-reset` is unauthenticated,
      // so every un-clicked request left a row that nothing would ever delete. The documents
      // already carry `expiresAt`; `expireAfterSeconds: 0` makes MongoDB honour it.
      { collection: 'verification', key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } },
    ];

    // Independent of each other — run in parallel
    await Promise.all(
      wanted.map(async ({ collection, key, options }) => {
        const target = db.collection(collection);
        const isServed = async () => {
          try {
            const existing = await target.indexes();
            return existing.some((index) => servesIndex(index, key, options));
          } catch {
            // No collection yet, or not readable: createIndex decides
            return false;
          }
        };
        try {
          if (await isServed()) return;
          await target.createIndex(key, options ?? {});
        } catch (error) {
          // Better-Auth or another replica may have created it in the meantime
          if (await isServed()) return;
          // Non-fatal: the server works without the index
          this.logger.warn(
            `Could not create the index on ${collection}(${Object.keys(key).join(', ')}): ${error instanceof Error ? error.message : 'unknown'}`,
          );
        }
      }),
    );
  }

  /**
   * Backfills `account.issuer` on rows written before better-auth 1.7.
   *
   * From 1.7 an account is keyed by (issuer, accountId), and sign-in filters on
   * it verbatim:
   *
   *   account.providerId === 'credential' && account.issuer === credentialIssuer
   *
   * A row written by 1.6 has no `issuer` at all, so that comparison can never
   * hold: every existing password user would be locked out by the upgrade
   * itself, with a 401 and nothing in the logs to explain it. This closes that
   * gap on the first boot after the upgrade.
   *
   * Idempotent — the filter only matches rows still missing the field, so the
   * second start updates nothing.
   *
   * Scope is deliberately limited to credential accounts, where the issuer is
   * derivable without guessing. OAuth accounts are NOT touched: their issuer
   * depends on the provider (a real OIDC issuer, or the synthetic
   * `local:oauth:<id>` fallback), and writing the wrong one would not fail
   * loudly — it would create a second account on the next social sign-in. Those
   * rows are reported instead, so the decision stays with the project.
   *
   * ONE THING NOT TO "TIDY UP": this package's own reads of the `account`
   * collection filter on `providerId` alone — `syncPasswordChangeToIam`,
   * `migrateAccountToIam` and `getMigrationStatus` in
   * core-better-auth-user.mapper.ts. Adding `issuer` to those filters looks like
   * consistency and is a regression. This backfill is deliberately NON-FATAL: if
   * it fails, the server still boots and logs an error. Reads that do not require
   * the field keep working on un-backfilled rows — `getMigrationStatus` would
   * otherwise report zero migrated users, and `syncPasswordChangeToIam` would
   * stop finding the account it is meant to update. Only better-auth's own
   * sign-in path needs the issuer, and that one is better-auth's code, not ours.
   */
  protected async backfillAccountIssuers(): Promise<void> {
    if (!this.isEnabled() || !this.connection?.db) return;

    // Only better-auth 1.7.0–1.7.2 key accounts by issuer. On 1.7.3+ there is nothing to backfill —
    // and nothing to derive the value from.
    const credentialIssuer = legacyCredentialAccountIssuer();
    if (!credentialIssuer) return;

    const db = this.connection.db;

    // The consumer can rename both of these through `betterAuth.options.account`, which
    // better-auth.config.ts spreads onto the resolved config verbatim. Hardcoding them turns this
    // whole method into a silent no-op on such a project: nothing matches, `modifiedCount` is 0,
    // neither log line fires, and every password user is locked out while the operator's upgrade
    // checklist is satisfied by silence in both directions.
    const accountOptions = (this.authInstance as any)?.options?.account;
    const modelName: string = accountOptions?.modelName ?? DEFAULT_ACCOUNT_MODEL_NAME;
    const issuerField: string = accountOptions?.fields?.issuer ?? DEFAULT_ACCOUNT_ISSUER_FIELD;

    try {
      const accounts = db.collection(modelName);

      // A completion marker, checked before anything expensive. Without it both queries below run
      // on EVERY boot of EVERY replica, forever — and neither is indexable (`$exists: false` cannot
      // appear in a partialFilterExpression, `$ne` is not selective), so each is a full pass over
      // the account collection, awaited before the app starts listening. With the marker the steady
      // state is a single `_id` lookup. `system-setup-locks` in CoreSystemSetupService is the
      // precedent for this kind of once-per-deployment boot state.
      const markers = db.collection(BACKFILL_MARKER_COLLECTION);
      if (await markers.findOne({ _id: ACCOUNT_ISSUER_BACKFILL_ID as any })) {
        this.logger.debug(`account.${issuerField} backfill already completed — skipping.`);
        return;
      }

      if (modelName !== DEFAULT_ACCOUNT_MODEL_NAME || issuerField !== DEFAULT_ACCOUNT_ISSUER_FIELD) {
        this.logger.warn(
          `Backfilling the account issuer against a customised schema (collection "${modelName}", ` +
            `field "${issuerField}"). Verify these match what better-auth actually writes.`,
        );
      }

      const pending = await accounts
        .find({ [issuerField]: { $exists: false }, providerId: 'credential' }, { projection: { _id: 1 } })
        .toArray();

      let backfilled = 0;

      if (pending.length) {
        // `ordered: false` is load-bearing. better-auth declares a UNIQUE index on
        // (issuer, accountId); a single pre-existing duplicate would abort an ordered write and
        // leave every row after it untouched — those users stay locked out, with one log line and
        // a green boot. Unordered, one bad row costs only itself.
        const result = await accounts.bulkWrite(
          pending.map((doc) => ({
            updateOne: {
              filter: { _id: doc._id },
              update: { $set: { [issuerField]: credentialIssuer } },
            },
          })),
          { ordered: false },
        );

        backfilled = result.modifiedCount;

        if (backfilled > 0) {
          this.logger.log(
            `Backfilled account.${issuerField} on ${backfilled} credential account(s) for better-auth >= 1.7. ` +
              'Without it these users could not sign in.',
          );
        }

        if (backfilled < pending.length) {
          // Do NOT write the marker in this case — the next boot must retry the remainder.
          this.logger.error(
            `Backfilled ${backfilled}/${pending.length} credential accounts. ` +
              `${pending.length - backfilled} user(s) CANNOT sign in until this is resolved manually. ` +
              'The most likely cause is a duplicate (issuer, accountId) pair from an earlier partial migration.',
          );
          return;
        }
      } else {
        this.logger.debug(`No account.${issuerField} backfill needed — no credential rows predate better-auth 1.7.`);
      }

      // Only a complete run earns the marker.
      await markers.updateOne(
        { _id: ACCOUNT_ISSUER_BACKFILL_ID as any },
        { $set: { backfilled, completedAt: new Date(), issuerField, modelName } },
        { upsert: true },
      );

      // Existence probe rather than a count: `$ne` cannot use an index, so counting to the end is a
      // guaranteed collection scan for a log line. "At least one" is all the message needs to say.
      const staleOther = await accounts.findOne(
        { [issuerField]: { $exists: false }, providerId: { $ne: 'credential' } },
        { projection: { _id: 1 } },
      );

      if (staleOther) {
        this.logger.warn(
          `At least one non-credential account has no "${issuerField}". better-auth >= 1.7 will not match it by ` +
            '(issuer, accountId) — and such a sign-in does NOT simply fail: it falls back to matching the user by ' +
            'the provider-asserted email and implicitly links a SECOND account row. If the provider-side email has ' +
            'changed, a NEW user is created instead and the existing account is orphaned, together with the provider ' +
            'tokens on the old row, which no unlink will ever remove. Set the issuer per provider BEFORE the first ' +
            "social sign-in after this upgrade: the provider's real OIDC issuer, or the synthetic " +
            '"local:oauth:<providerId>".',
        );
      }
    } catch (error) {
      // Correctness, not performance — say so loudly, but do not stop the boot:
      // a server that starts with a warning beats one that will not start at all.
      this.logger.error(
        `Could not backfill the account issuer: ${error instanceof Error ? error.message : 'unknown'}. ` +
          'Existing password users may be unable to sign in until this succeeds.',
      );
    }
  }

  /**
   * Drops the unique `(issuer, accountId)` index better-auth 1.7.0–1.7.2 created on the account
   * collection, and forgets the issuer-backfill marker. Runs on better-auth 1.7.3+ only.
   *
   * better-auth 1.7.0 keyed accounts by `(issuer, accountId)`, and its MongoDB adapter created that
   * index lazily. 1.7.3 restored the 1.6 schema — `(providerId, accountId)` — and no longer writes
   * `issuer`. The index stays behind in every database that ran those versions (this framework
   * required them from 11.37.0 to 11.41.7), and with the field gone it treats every new account as
   * having the same, missing issuer: a user who holds the same account ID at two providers can no
   * longer link the second one. MongoDB has no `NOT NULL`, so dropping the index is the whole
   * cleanup — upstream's 1.7 upgrade guide, "Account identity keeps the provider key". Existing
   * `issuer` values are inert and stay, which also keeps a rollback possible.
   *
   * The marker is deleted for the same rollback: back on a better-auth that needs the issuer, the
   * backfill must run again and repair the accounts written in the meantime instead of being
   * skipped as "already completed".
   *
   * The index is recognised by its SHAPE — unique, keyed exactly on the issuer and account-id fields
   * — not by name: better-auth derives the name from the collection and field names (by default
   * `account_issuer_accountId_uidx`), and a consumer can rename both through
   * `betterAuth.options.account`.
   *
   * Idempotent and cheap: one `listIndexes` and one `deleteOne` per boot. Never fatal — a failure is
   * logged as an error and the server still starts.
   */
  protected async dropLegacyAccountIssuerIndex(): Promise<void> {
    if (!this.isEnabled() || !this.connection?.db) return;

    const db = this.connection.db;
    const accountOptions = (this.authInstance as any)?.options?.account;
    const modelName: string = accountOptions?.modelName ?? DEFAULT_ACCOUNT_MODEL_NAME;
    const issuerField: string = accountOptions?.fields?.issuer ?? DEFAULT_ACCOUNT_ISSUER_FIELD;
    const accountIdField: string = accountOptions?.fields?.accountId ?? DEFAULT_ACCOUNT_ACCOUNT_ID_FIELD;

    try {
      await db.collection(BACKFILL_MARKER_COLLECTION).deleteOne({ _id: ACCOUNT_ISSUER_BACKFILL_ID as any });

      const accounts = db.collection(modelName);
      let indexes: { key?: Record<string, unknown>; name?: string; unique?: boolean }[];
      try {
        indexes = await accounts.indexes();
      } catch (error) {
        // A collection that does not exist yet has no index to drop (NamespaceNotFound).
        if ((error as { code?: number })?.code === 26) return;
        throw error;
      }

      const legacy = indexes.filter(
        (index) =>
          index.unique === true &&
          !!index.name &&
          Object.keys(index.key ?? {}).join(',') === `${issuerField},${accountIdField}`,
      );
      for (const index of legacy) {
        await accounts.dropIndex(index.name as string);
        this.logger.log(
          `Dropped the unique index "${index.name}" on ${modelName}(${issuerField}, ${accountIdField}): ` +
            'better-auth >= 1.7.3 no longer writes the issuer, and the index would refuse new accounts.',
        );
      }
    } catch (error) {
      this.logger.error(
        `Could not drop the legacy unique (${issuerField}, ${accountIdField}) index on "${modelName}": ` +
          `${error instanceof Error ? error.message : 'unknown'}. Linking an account whose ID another ` +
          'provider already uses will fail until it is dropped by hand.',
      );
    }
  }

  /**
   * Checks if better-auth is enabled and initialized
   * Returns true only if:
   * 1. The better-auth instance was successfully created (not null/undefined)
   * 2. Better-Auth was not explicitly disabled (enabled !== false)
   *
   * Better-Auth is enabled by default unless explicitly set to enabled: false
   */
  isEnabled(): boolean {
    // First check: authInstance must exist (not null or undefined)
    if (!this.authInstance) {
      return false;
    }
    // Second check: must not be explicitly disabled
    return this.config?.enabled !== false;
  }

  /**
   * Gets the better-auth instance
   * Returns null if better-auth is disabled
   */
  getInstance(): BetterAuthInstance | null {
    return this.authInstance ?? null;
  }

  /**
   * Gets the better-auth API for direct access to endpoints
   * Returns null if better-auth is disabled
   */
  getApi(): BetterAuthInstance['api'] | null {
    return this.authInstance?.api || null;
  }

  /**
   * Gets the current better-auth configuration
   */
  getConfig(): IBetterAuth {
    return this.config;
  }

  /**
   * Checks if the JWT plugin is enabled (`isBetterAuthJwtEnabled()`):
   * - `jwt: false` / `{ enabled: false }` → disabled
   * - `true`, `{}`, `{ expiresIn: '...' }` → enabled
   * - unset → enabled only while cookies are off (12.16.0; before, always enabled)
   */
  isJwtEnabled(): boolean {
    if (!this.isEnabled()) return false;
    // The rule the plugin registration follows (12.16.0): explicit wins, unset is on only while cookies are off
    return isBetterAuthJwtEnabled(
      this.config.jwt,
      ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined,
    );
  }

  /**
   * Checks if 2FA is enabled: on by default, off with `false` / `{ enabled: false }` — and since 12.11.0 off while
   * sign-in runs through a provider alone, unless switched on with `true` / `{ enabled: true }` (`isSignInFactorEnabled()`).
   */
  isTwoFactorEnabled(): boolean {
    return this.isEnabled() && isTwoFactorConfigured(this.config);
  }

  /**
   * The second factors this server offers (12.20.1, `GET /iam/features` → `twoFactorMethods`): `otp` while
   * `betterAuth.twoFactor.otp` is on, `totp` while the authenticator app is on; empty while 2FA is off. Whether a
   * user is asked for one depends on their setup — the sign-in response names theirs.
   */
  getTwoFactorMethods(): TwoFactorMethod[] {
    return this.isTwoFactorEnabled() ? offeredTwoFactorMethods(this.getTwoFactorSettings()) : [];
  }

  /**
   * `betterAuth.twoFactor`'s methods, resolved (12.20.1) — the reading the plugin registration used. Its problems were
   * logged at boot.
   */
  getTwoFactorSettings(): ResolvedTwoFactorMethods {
    return resolveTwoFactorMethods(this.config?.twoFactor);
  }

  /**
   * Checks if Passkey/WebAuthn is enabled: on by default, off with `false` / `{ enabled: false }` — and since 12.11.0
   * off while sign-in runs through a provider alone, unless switched on with `true` / `{ enabled: true }`
   * (`isSignInFactorEnabled()`).
   */
  isPasskeyEnabled(): boolean {
    return this.isEnabled() && isPasskeyConfigured(this.config);
  }

  /**
   * Checks if e-mail and password sign-in is enabled: on by default, off with `emailAndPassword.enabled: false`
   * (reported by `GET /iam/features` as `emailAndPassword` since 12.11.0, so a frontend that signs in through a
   * provider alone can hide the form).
   */
  isEmailAndPasswordEnabled(): boolean {
    return this.isEnabled() && isEmailAndPasswordSignInEnabled(this.config);
  }

  /**
   * Checks if sign-up is enabled.
   * Sign-up is enabled by default unless explicitly disabled via
   * emailAndPassword.disableSignUp: true
   */
  isSignUpEnabled(): boolean {
    if (!this.isEnabled()) return false;
    return this.config.emailAndPassword?.disableSignUp !== true;
  }

  /**
   * Throws BadRequestException if sign-up is disabled.
   * Used by Controller and Resolver as a guard before sign-up logic.
   */
  ensureSignUpEnabled(): void {
    if (!this.isSignUpEnabled()) {
      throw new BadRequestException(ErrorCode.SIGNUP_DISABLED);
    }
  }

  /**
   * Gets the list of enabled social providers
   * Dynamically iterates over all configured providers.
   *
   * A provider is considered enabled if:
   * - It has clientId and clientSecret configured
   * - It is NOT explicitly disabled (enabled !== false)
   *
   * This follows the same "enabled by default" pattern as Better-Auth itself.
   */
  getEnabledSocialProviders(): string[] {
    if (!this.isEnabled()) {
      return [];
    }

    const providers: string[] = [];

    // Dynamically iterate over all configured social providers
    if (this.config.socialProviders) {
      for (const [name, provider] of Object.entries(this.config.socialProviders)) {
        // Provider is enabled if: has credentials AND not explicitly disabled
        if (provider?.clientId && provider?.clientSecret && provider?.enabled !== false) {
          providers.push(name);
        }
      }
    }

    return providers;
  }

  /**
   * Gets the base path for better-auth endpoints
   */
  getBasePath(): string {
    return this.config.basePath || '/iam';
  }

  /**
   * Gets the base URL Better-Auth runs on: the ORIGIN of the `baseURL` the live instance was built with.
   *
   * Read off the instance rather than off `betterAuth.baseUrl`, because `createBetterAuthInstance()`
   * resolves it as `betterAuth.baseUrl` → the server's `baseUrl` → localhost default. Better-Auth signs
   * every JWT with the origin of that value as `iss` and `aud` (`createAuthContext()` stores
   * `new URL(baseURL).origin`), so this answers the origin too — a trailing slash, a path or a default
   * port in the configured string is not part of the claim. Until 11.43.1 this read only
   * `betterAuth.baseUrl` and answered `http://localhost:3000` whenever just the server's `baseUrl` was
   * set (`NSC__BASE_URL`, and every `lt dev up`), so the framework refused every Bearer JWT Better-Auth
   * had issued. Without an instance (Better-Auth disabled) it falls back to the configured value.
   */
  getBaseUrl(): string {
    const instanceBaseUrl = (this.getInstance() as unknown as { options?: { baseURL?: unknown } } | null)?.options
      ?.baseURL;
    if (typeof instanceBaseUrl === 'string' && instanceBaseUrl) {
      try {
        return new URL(instanceBaseUrl).origin;
      } catch {
        // Not an absolute URL: Better-Auth cannot derive an origin from it either, so use the configured value.
      }
    }
    return this.config.baseUrl || 'http://localhost:3000';
  }

  /**
   * Whether Better-Auth's own handlers set `Secure` on the cookies they write, read off the live
   * instance.
   *
   * `createBetterAuthInstance()` pins `useSecureCookies: false` (for the cookie NAME) and restores
   * the transport flag through `advanced.defaultCookieAttributes.secure` on an `https://` base URL;
   * a project may override either. Reading the instance rather than re-deriving from a URL gives
   * exactly the answer Better-Auth applies — including the base URL it actually uses, the same source
   * {@link getBaseUrl} reads since 11.43.1.
   *
   * The framework's own cookie helper mirrors this, so a session cookie carries `Secure` no matter
   * which path wrote it.
   *
   * @since 11.42.12
   */
  usesSecureCookies(): boolean {
    const advanced = (
      this.getInstance() as unknown as {
        options?: { advanced?: { defaultCookieAttributes?: { secure?: unknown }; useSecureCookies?: unknown } };
      } | null
    )?.options?.advanced;
    return advanced?.useSecureCookies === true || advanced?.defaultCookieAttributes?.secure === true;
  }

  /**
   * Gets the resolved cookie domain for cross-subdomain cookie sharing.
   *
   * Returns the domain that was resolved during Better-Auth instance creation.
   * The resolution follows the Boolean Shorthand Pattern and is performed once
   * by `createBetterAuthInstance()` in `better-auth.config.ts`.
   *
   * @returns The cookie domain string, or undefined if cross-subdomain cookies are disabled
   * @since 11.15.1
   */
  getCookieDomain(): string | undefined {
    return this.cookieDomain ?? undefined;
  }

  /**
   * Gets the session cookie name based on the configured base path.
   *
   * The cookie name follows the pattern: `{basePath}.session_token`
   * For example, with basePath '/iam', the cookie name is 'iam.session_token'
   *
   * @returns The session cookie name
   */
  getSessionCookieName(): string {
    return `${this.getCookiePrefix()}.session_token`;
  }

  /**
   * Applies the sign-in token policy to a response Better-Auth's own handler produced (12.6.1).
   *
   * Routes the framework forwards to Better-Auth — two-factor verify, passkey verify, OTP and magic-link sign-in,
   * get-session — answered with the opaque session token in the body, also in the default cookie mode, where the
   * framework's own sign-in keeps it in an httpOnly cookie only, and as the raw token where sign-in hands out a JWT.
   * See `presentSessionTokens()` (`core-better-auth-session-token.helper.ts`) for the rules.
   *
   * `requestSessionToken` is the session token the request was forwarded with (12.11.1): an answer that replaced that
   * session without naming a token (two-factor disable) then carries the JWT of the new session where the body may carry
   * a token.
   *
   * Override to present tokens differently; keep the cookie-mode rule, it is what keeps the session out of scripts.
   */
  async presentSessionTokens(
    response: globalThis.Response,
    options?: { requestSessionToken?: null | string },
  ): Promise<globalThis.Response> {
    const cookiesConfig = ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined;
    return presentSessionTokens(response, {
      cookieName: await this.sessionCookieNameOfInstance(),
      isSessionToken: async (token) => !!(await this.getSessionByToken(token))?.session,
      requestSessionToken: options?.requestSessionToken,
      resolveJwt: (sessionToken) => this.resolveJwtToken(sessionToken),
      tokenInBody: !isCookiesEnabled(cookiesConfig) || isExposeTokenInBodyEnabled(cookiesConfig),
    });
  }

  /**
   * The session cookie's name as the running Better-Auth instance sets it — `__Secure-` prefixed under
   * `advanced.useSecureCookies`, renamed under `advanced.cookies.session_token.name` — falling back to
   * {@link getSessionCookieName} when the instance cannot say.
   */
  protected async sessionCookieNameOfInstance(): Promise<string> {
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      const name = context?.authCookies?.sessionToken?.name;
      if (typeof name === 'string' && name) {
        return name;
      }
    } catch {
      // The configured name below is what the framework writes itself
    }
    return this.getSessionCookieName();
  }

  /**
   * Sends a response of Better-Auth's handler to the client, through {@link presentSessionTokens}. Every place that
   * forwards to the handler (the API middleware, the controller's catch-all) sends through here, so a forwarded route
   * cannot hand a client a token the framework's own sign-in would not. Pass the session token the request was
   * forwarded with (`requestSessionToken`), so an answer that replaced that session carries the new one's JWT (12.11.1).
   */
  async sendBetterAuthResponse(
    res: ExpressResponse,
    response: globalThis.Response,
    options?: { requestSessionToken?: null | string },
  ): Promise<void> {
    // A failure of Better-Auth's own route because the database is unreachable answers 503, like every other route
    // (12.16.0): thrown, the outage reaches DatabaseUnavailableFilter
    if (response.status >= 500) {
      const outage = takeBetterAuthDatabaseOutage();
      if (outage) {
        throw outage;
      }
    }
    await sendWebResponse(res, await this.presentSessionTokens(response, options));
  }

  /**
   * Gets the cookie prefix (the `iam` in `iam.session_token`).
   *
   * Single source of truth: honours the `COOKIE_PREFIX` env override and falls
   * back to the basePath-derived prefix. Every session-cookie call site must
   * resolve the name through this (or {@link getSessionCookieName}) so the name
   * stays in lockstep across the whole auth pipeline.
   *
   * The resolved value is cached on first read and reused for the lifetime of
   * the service so it cannot drift away from the Better-Auth instance, which
   * captures the prefix once at bootstrap. A late mutation of
   * `process.env.COOKIE_PREFIX` (typical in tests / forked workers) would
   * otherwise make set, read and clear use different names.
   */
  getCookiePrefix(): string {
    if (this.cachedCookiePrefix === null) {
      this.cachedCookiePrefix = resolveBetterAuthCookiePrefix(this.getBasePath() || '/iam');
    }
    return this.cachedCookiePrefix;
  }

  // ===================================================================================================================
  // JWT Token Methods
  // ===================================================================================================================

  /**
   * Resolves a session token to a JWT when JWT conversion is needed.
   *
   * JWT conversion is performed when:
   * - Cookies are disabled (JWT-only mode) — clients need a JWT in the response body
   * - exposeTokenInBody is true — clients need a JWT alongside cookies for parallel auth
   *
   * When cookies are enabled WITHOUT exposeTokenInBody, the token stays as a session token
   * (it's delivered via cookie, not the response body).
   *
   * On conversion failure (BetterAuth JWT plugin not warmed up, transient error, etc.),
   * this method returns `undefined` rather than the raw session token. Returning the raw
   * session token in a body meant for a JWT would expose a database-backed opaque identifier
   * outside the httpOnly cookie boundary (see SEC-005, v11.25.0). Callers must handle
   * `undefined` by forcing client retry / re-authentication.
   *
   * @param token - The token from BetterAuth response (may be session token or JWT)
   * @returns A proper JWT, the original token if conversion is not needed, or `undefined`
   *          when conversion was needed but failed.
   */
  async resolveJwtToken(token: string | undefined): Promise<string | undefined> {
    if (!token) return undefined;

    const cookiesConfig = ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined;

    // Skip conversion when cookies-only mode or JWT plugin disabled
    if (!shouldConvertSessionTokenToJwt(cookiesConfig, this.isJwtEnabled())) {
      return token;
    }

    // Already a JWT (three base64url segments separated by dots). Shares ONE definition with the
    // session-cookie guard — two copies of this predicate would let the conversion path and the
    // cookie path disagree about the same token, silently.
    if (isJwtShaped(token)) {
      return token;
    }

    // Convert session token to JWT via BetterAuth JWT plugin
    // BetterAuth identifies sessions via the session cookie, so we pass
    // the session token as a cookie header (signed, as BetterAuth expects)
    const cookieName = this.getSessionCookieName();
    const secret = this.config?.secret || '';
    const signedToken = secret ? signCookieValueIfNeeded(token, secret, true) : encodeURIComponent(token);
    const jwt = await this.getToken({
      headers: { cookie: `${cookieName}=${signedToken}` },
    });

    if (jwt) {
      this.logger.debug('Resolved session token to JWT for cookie-less mode');
      return jwt;
    }

    // Do NOT return the raw session token as fallback — that would leak an opaque
    // DB identifier into the response body where clients expect a JWT. Force the
    // caller to either retry or surface an auth error to the client.
    this.logger.warn('Failed to resolve session token to JWT - returning undefined to avoid session token exposure');
    return undefined;
  }

  /**
   * Gets a fresh JWT token for the current session.
   *
   * Use this when your JWT has expired but your session is still valid.
   * The JWT can be used for stateless authentication with other services
   * that verify tokens via JWKS (`/iam/jwks`).
   *
   * @param req - Express request object with session cookie/header
   * @returns Fresh JWT token or null if no valid session or JWT is disabled
   *
   * @example
   * ```typescript
   * const token = await betterAuthService.getToken(req);
   * if (token) {
   *   // Use token for microservice calls
   *   await fetch('https://api.example.com/data', {
   *     headers: { Authorization: `Bearer ${token}` }
   *   });
   * }
   * ```
   */
  async getToken(req: Request | { headers: Record<string, string | string[] | undefined> }): Promise<null | string> {
    if (!this.isEnabled() || !this.isJwtEnabled()) {
      return null;
    }

    const api = this.getApi();
    if (!api) {
      return null;
    }

    try {
      // Convert headers to the format Better-Auth expects
      const reqHeaders = 'headers' in req ? req.headers : {};
      const headers = convertExpressHeaders(reqHeaders as Record<string, string | string[] | undefined>);

      // Call the token endpoint via Better-Auth API
      // The jwt plugin adds a getToken method to the API
      const response = await (api as any).getToken({ headers });

      if (response && typeof response === 'object' && 'token' in response) {
        return response.token as string;
      }

      return null;
    } catch (error) {
      this.logger.debug(`getToken error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }

  // ===================================================================================================================
  // Session Management Methods
  // ===================================================================================================================

  /**
   * Gets the current session from request headers
   *
   * @param req - Express request object or headers object
   * @returns Session and user data, or null values if no valid session
   *
   * @example
   * ```typescript
   * const { session, user } = await betterAuthService.getSession(req);
   * if (session) {
   *   console.log('User:', user.email);
   *   console.log('Session expires:', session.expiresAt);
   * }
   * ```
   */
  async getSession(req: Request | { headers: Record<string, string | string[] | undefined> }): Promise<SessionResult> {
    if (!this.isEnabled()) {
      return { session: null, user: null };
    }

    const api = this.getApi();
    if (!api) {
      return { session: null, user: null };
    }

    try {
      // Convert headers to the format Better-Auth expects
      const reqHeaders = 'headers' in req ? req.headers : {};
      const headers = convertExpressHeaders(reqHeaders as Record<string, string | string[] | undefined>);

      // Sign cookies before sending to Better-Auth API
      // Browser clients send unsigned cookies, but Better-Auth expects signed cookies
      const cookieHeader = headers.get('cookie');
      if (cookieHeader && this.config?.secret) {
        const sessionCookieName = this.getSessionCookieName();
        const cookies = parseCookieHeader(cookieHeader);
        let modified = false;

        for (const [name, value] of Object.entries(cookies)) {
          // Sign the session token cookie if it's not already signed
          if (name === sessionCookieName || name === 'token') {
            const signedValue = signCookieValueIfNeeded(value, this.config.secret);
            if (signedValue !== value) {
              cookies[name] = signedValue;
              modified = true;
            }
          }
        }

        if (modified) {
          const signedCookieHeader = Object.entries(cookies)
            .map(([name, value]) => `${name}=${value}`)
            .join('; ');
          headers.set('cookie', signedCookieHeader);
        }
      }

      const response = await api.getSession({ headers });

      if (response && typeof response === 'object' && 'user' in response) {
        return response as SessionResult;
      }

      return { session: null, user: null };
    } catch (error) {
      this.logger.debug(`getSession error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return { session: null, user: null };
    }
  }

  /**
   * The token of the session `sessionId` — only when that session belongs to `userId` (12.7.0).
   *
   * `list-sessions` hands out session ids, no tokens, so a client revokes a session by its id; the API middleware asks
   * this to turn `POST /revoke-session { sessionId }` into the `{ token }` Better-Auth expects. Asked through
   * Better-Auth's own adapter (`internalAdapter.listSessions()`), so it reads wherever Better-Auth keeps its sessions.
   *
   * @returns the token, or `undefined` for an unknown id, a session of another user, or a failed lookup
   */
  async sessionTokenOfUser(userId: string, sessionId: string): Promise<string | undefined> {
    if (!userId || !sessionId) {
      return undefined;
    }
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      // Active sessions only — the query Better-Auth's own list-sessions runs. Without the filter the adapter's default
      // cap (100 rows, oldest first) could hide every current session behind expired rows MongoDB never removes.
      const sessions: unknown = await context?.internalAdapter?.listSessions?.(userId, { onlyActiveSessions: true });
      const match = (Array.isArray(sessions) ? sessions : []).find(
        (session: { id?: unknown; userId?: unknown }) =>
          String(session?.id) === sessionId && String(session?.userId) === String(userId),
      );
      return typeof match?.token === 'string' && match.token ? match.token : undefined;
    } catch (error) {
      this.logger.debug(`sessionTokenOfUser error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return undefined;
    }
  }

  /**
   * Whether Better-Auth has stored the user `userId` — false for the placeholder it answers a sign-up with when the
   * address is already registered (12.8.1).
   *
   * With `emailAndPassword.requireEmailVerification: true` or `autoSignIn: false`, Better-Auth answers a sign-up for a
   * known address like a new one (enumeration protection): `{ token: null, user: <a generated id, the given address> }`.
   * That user exists nowhere. The sign-up paths linked it to the app user found by address — the real account then
   * carried the placeholder's id and `verified: false`, its legacy password became the one the caller chose, and the
   * answer carried its roles. A sign-up therefore writes only for a user this confirms. Asked through Better-Auth's own
   * adapter (`internalAdapter.findUserById()`), so it reads wherever Better-Auth keeps its users.
   *
   * @returns `false` for an unknown id, an empty id, and a failed lookup — a sign-up that cannot confirm the user writes
   *   nothing rather than guessing
   */
  async isPersistedUser(userId: string): Promise<boolean> {
    if (typeof userId !== 'string' || !userId) {
      return false;
    }
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      const user: unknown = await context?.internalAdapter?.findUserById?.(userId);
      return !!user && String((user as { id?: unknown }).id) === userId;
    } catch (error) {
      this.logger.error(`isPersistedUser error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return false;
    }
  }

  /**
   * Revokes a specific session (logout for that session)
   *
   * This should be called when a user wants to log out from a specific device/session.
   * The session token is typically stored in a cookie or sent as a bearer token.
   *
   * @param sessionToken - The session token to revoke
   * @returns true if session was revoked, false otherwise
   *
   * @example
   * ```typescript
   * // Get session token from cookie (using basePath-based name)
   * const sessionToken = req.cookies['iam.session_token'];
   * const success = await betterAuthService.revokeSession(sessionToken);
   * if (success) {
   *   res.clearCookie('iam.session_token');
   * }
   * ```
   */
  async revokeSession(sessionToken: string): Promise<boolean> {
    if (!this.isEnabled() || !sessionToken) {
      return false;
    }

    const api = this.getApi();
    if (!api) {
      return false;
    }

    try {
      // Better-Auth's signOut finds the session through its SIGNED session cookie. An `Authorization`
      // header is read only by its `bearer` plugin, which the framework does not install — so until
      // 11.42.3 this call deleted nothing: the caller got `true`, the controller cleared the cookies,
      // and the session stayed valid server-side, authenticating the same token until it expired.
      // The header stays for projects that added the bearer plugin themselves.
      const headers = new Headers();
      headers.set('Authorization', `Bearer ${sessionToken}`);
      const secret = this.config?.secret;
      if (secret) {
        headers.set('cookie', `${this.getSessionCookieName()}=${signCookieValueIfNeeded(sessionToken, secret, true)}`);
      }

      // Call Better-Auth's signOut endpoint
      await api.signOut({ headers });
      return true;
    } catch (error) {
      this.logger.debug(`revokeSession error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return false;
    }
  }

  /**
   * Checks if a session is close to expiring
   *
   * @param session - The session object from getSession()
   * @param thresholdMinutes - Minutes before expiry to consider "close to expiring" (default: 5)
   * @returns true if session expires within the threshold
   *
   * @example
   * ```typescript
   * const { session } = await betterAuthService.getSession(req);
   * if (session && betterAuthService.isSessionExpiringSoon(session)) {
   *   // Prompt user to refresh their session
   * }
   * ```
   */
  isSessionExpiringSoon(session: SessionResult['session'], thresholdMinutes: number = 5): boolean {
    if (!session?.expiresAt) {
      return true; // No session or no expiry = treat as expiring
    }

    const expiresAt = new Date(session.expiresAt);
    const now = new Date();
    const thresholdMs = thresholdMinutes * 60 * 1000;

    return expiresAt.getTime() - now.getTime() < thresholdMs;
  }

  /**
   * Gets the remaining session time in seconds
   *
   * @param session - The session object from getSession()
   * @returns Seconds until session expires, or 0 if expired/invalid
   */
  getSessionTimeRemaining(session: SessionResult['session']): number {
    if (!session?.expiresAt) {
      return 0;
    }

    const expiresAt = new Date(session.expiresAt);
    const now = new Date();
    const remaining = Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));

    return remaining;
  }

  /**
   * Gets a session by token directly from the database.
   *
   * This method looks up the session in Better-Auth's session collection
   * and returns the associated user. Useful for verifying session tokens
   * passed via Authorization header.
   *
   * A value that is not a non-empty string finds no session (DEV-4138): `token` reaches a raw `$match` below, so an
   * object such as `{ $ne: null }` — what cookie-parser makes of a `j:` cookie — would be read as a query operator and
   * select somebody else's session; on MySQL / MariaDB a number (`j:7`) is compared numerically and matches every token
   * starting with `7`. The check sits here, before both branches, because projects call this method with cookie values
   * of their own.
   *
   * @param token - The session token to look up
   * @returns Session and user data, or null if not found/expired
   */
  async getSessionByToken(token: string): Promise<SessionResult> {
    if (!isQueryableString(token) || !this.isEnabled()) {
      return { session: null, user: null };
    }
    const sql = getBetterAuthSqlStore();
    if (sql) {
      return this.liveSession(() => sql.findSession(token), 'getSessionByToken');
    }
    if (!this.connection?.db) {
      return { session: null, user: null };
    }

    try {
      const db = this.connection.db;
      const sessionsCollection = db.collection('session');

      // Use aggregation pipeline for single-query lookup with automatic userId type handling
      // This handles both ObjectId and string userId formats efficiently
      const results = await sessionsCollection
        .aggregate([
          // Match session by token
          { $match: { token } },
          // Join with users collection - handles both ObjectId and string userId
          {
            $lookup: {
              as: 'userDoc',
              from: 'users',
              let: { sessionUserId: '$userId' },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $or: [
                        // Match by _id (ObjectId comparison)
                        { $eq: ['$_id', '$$sessionUserId'] },
                        // Match by _id with string conversion
                        { $eq: [{ $toString: '$_id' }, { $toString: '$$sessionUserId' }] },
                        // Match by id field (string field)
                        { $eq: ['$id', { $toString: '$$sessionUserId' }] },
                      ],
                    },
                  },
                },
              ],
            },
          },
          // Unwind user document (results in null if no match)
          { $unwind: { path: '$userDoc', preserveNullAndEmptyArrays: true } },
          // Project final result
          { $limit: 1 },
        ])
        .toArray();

      const result = results[0];

      if (!result) {
        this.logger.debug(`getSessionByToken: session not found for token ${maskToken(token)}`);
        return { session: null, user: null };
      }

      // Check if session is expired
      if (result.expiresAt && new Date(result.expiresAt) < new Date()) {
        this.logger.debug(`getSessionByToken: session expired`);
        return { session: null, user: null };
      }

      const user = result.userDoc;
      if (!user) {
        this.logger.debug(`getSessionByToken: user not found for session`);
        return { session: null, user: null };
      }

      this.logger.debug(`getSessionByToken: found session for user ${maskEmail(user.email)}`);

      return {
        session: {
          expiresAt: result.expiresAt,
          id: result.id || result._id?.toString(),
          token: result.token,
          userId: result.userId?.toString(),
        },
        user: {
          email: user.email,
          emailVerified: user.emailVerified,
          // The row's id: `_id` on MongoDB — the id every session, account and membership references. A STORED `id` is
          // the random value the legacy→IAM migration wrote before 12.17.1; preferring it handed consumers an id that
          // matches nothing (`id` alone is the SQL row's id)
          id: user._id?.toString() || user.id,
          name: user.name,
        },
      };
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`getSessionByToken error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return { session: null, user: null };
    }
  }

  /**
   * Gets the most recent active (non-expired) session for a user.
   *
   * This is needed in JWT mode where the client only has a JWT but BetterAuth's
   * plugin endpoints (2FA, Passkey, etc.) need a real session token for authentication.
   *
   * @param userId - The user ID to find an active session for
   * @returns Session result with token, or null if no active session exists
   */
  async getActiveSessionForUser(userId: string): Promise<SessionResult> {
    if (!this.isEnabled()) {
      return { session: null, user: null };
    }
    const sql = getBetterAuthSqlStore();
    if (sql) {
      return this.liveSession(() => sql.findActiveSession(userId), 'getActiveSessionForUser');
    }
    if (!this.connection?.db) {
      return { session: null, user: null };
    }

    try {
      const db = this.connection.db;
      const sessionsCollection = db.collection('session');

      // Find the most recent non-expired session for this user
      const results = await sessionsCollection
        .aggregate([
          {
            $match: {
              $expr: {
                $or: [{ $eq: ['$userId', userId] }, { $eq: [{ $toString: '$userId' }, userId] }],
              },
              expiresAt: { $gt: new Date() },
            },
          },
          { $sort: { createdAt: -1 } },
          { $limit: 1 },
          {
            $lookup: {
              as: 'userDoc',
              from: 'users',
              let: { sessionUserId: '$userId' },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $or: [
                        { $eq: ['$_id', '$$sessionUserId'] },
                        { $eq: [{ $toString: '$_id' }, { $toString: '$$sessionUserId' }] },
                        { $eq: ['$id', { $toString: '$$sessionUserId' }] },
                      ],
                    },
                  },
                },
              ],
            },
          },
          { $unwind: { path: '$userDoc', preserveNullAndEmptyArrays: true } },
        ])
        .toArray();

      const result = results[0];

      if (!result) {
        this.logger.debug(`getActiveSessionForUser: no active session for user ${userId}`);
        return { session: null, user: null };
      }

      const user = result.userDoc;

      return {
        session: {
          expiresAt: result.expiresAt,
          id: result.id || result._id?.toString(),
          token: result.token,
          userId: result.userId?.toString(),
        },
        user: user
          ? {
              email: user.email,
              emailVerified: user.emailVerified,
              id: user._id?.toString() || user.id,
              name: user.name,
            }
          : null,
      };
    } catch (error) {
      this.logger.debug(`getActiveSessionForUser error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return { session: null, user: null };
    }
  }

  /**
   * A session from the SQL store, refused once expired — the check the MongoDB lookups make on the document
   */
  protected async liveSession(lookup: () => Promise<null | SessionResult>, caller: string): Promise<SessionResult> {
    try {
      const found = await lookup();
      if (!found?.session || (found.session.expiresAt && new Date(found.session.expiresAt) < new Date())) {
        this.logger.debug(`${caller}: no live session`);
        return { session: null, user: null };
      }
      return found;
    } catch (error) {
      // As on MongoDB (12.16.0): an unreachable database is no answer about the session — 503, never "no session"
      rethrowDatabaseOutage(error);
      this.logger.debug(`${caller} error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return { session: null, user: null };
    }
  }

  // ===================================================================================================================
  // User Lookup Methods
  // ===================================================================================================================

  /**
   * Checks whether a user's email is verified via Better-Auth's internal adapter.
   *
   * Returns:
   * - `true` if the user exists and their email is verified
   * - `false` if the user exists and their email is NOT verified
   * - `null` if the user could not be found or Better-Auth is not available
   *
   * This method is used by controller and resolver to check email verification
   * in the 2FA path, where the sign-in response does not include user data.
   *
   * @param email - The email address to look up
   * @returns `true`, `false`, or `null`
   */
  async isUserEmailVerified(email: string): Promise<boolean | null> {
    const authInstance = this.getInstance();
    if (!authInstance) {
      return null;
    }

    try {
      const context = await authInstance.$context;
      const result = await context.internalAdapter.findUserByEmail(email);
      if (!result?.user) {
        return null;
      }
      return !!result.user.emailVerified;
    } catch (error) {
      this.logger.debug(
        `isUserEmailVerified error for ${maskEmail(email)}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }

  // ===================================================================================================================
  // JWT Token Verification (for BetterAuth JWT tokens using JWKS)
  // ===================================================================================================================

  /**
   * Verifies a BetterAuth JWT token using JWKS public keys from the database.
   *
   * BetterAuth JWT tokens are signed with asymmetric keys (EdDSA/RSA/EC) stored in the
   * `jwks` collection. This method verifies the token signature using the public key
   * and returns the payload if valid.
   *
   * This enables stateless JWT verification without requiring a session cookie.
   *
   * @param token - The JWT token to verify (from Authorization header)
   * @param context - Optional facts about the request, named in the warning when the token is rejected (12.14.1)
   * @returns The JWT payload with user info, or null if verification fails
   *
   * @example
   * ```typescript
   * const token = req.headers.authorization?.replace('Bearer ', '');
   * if (token) {
   *   const payload = await betterAuthService.verifyJwtToken(token);
   *   if (payload) {
   *     console.log('User ID:', payload.sub);
   *   }
   * }
   * ```
   */
  async verifyJwtToken(
    token: string,
    context?: JwtVerificationContext,
  ): Promise<null | {
    [key: string]: any;
    email?: string;
    sub: string;
  }> {
    if (!this.isEnabled() || !this.isJwtEnabled()) {
      return null;
    }

    try {
      // Parse JWT header to determine algorithm
      const parts = token.split('.');
      if (parts.length !== 3) {
        this.logger.debug('Invalid JWT format');
        return null;
      }

      // Decode header (base64url)
      const headerStr = Buffer.from(parts[0], 'base64url').toString('utf-8');
      const header = JSON.parse(headerStr);
      const alg = header.alg;
      const kid = header.kid;

      let payload: null | { [key: string]: any; email?: string; sub: string } = null;
      if (alg === 'HS256') {
        // For HS256 (symmetric), verify with the BetterAuth secret
        payload = await this.verifyHs256Token(token);
      } else if (kid) {
        // For asymmetric algorithms (EdDSA, RS256, ES256), use JWKS — from MongoDB or the SQL source, whichever holds them
        payload = await this.verifyJwksToken(token, kid, context);
      } else {
        this.logger.debug(`JWT verification: unsupported algorithm=${alg} or missing kid`);
        return null;
      }

      // A signature and an expiry are not enough (12.11.0): the session the JWT was issued from must still live
      return payload && (await this.isJwtSessionLive(payload)) ? payload : null;
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`JWT verification failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }

  /**
   * The session a Better-Auth JWT was issued from, with its user (12.11.0) — what the middleware hands Better-Auth's
   * plugin routes (`req.betterAuthSession`) for a JWT request.
   *
   * Before 12.11.0 the middleware took the user's NEWEST active session instead (`getActiveSessionForUser()`), whatever
   * session the JWT came from: `POST /iam/sign-out` with the JWT of one device signed out the device that signed in
   * last, and the first device's JWT kept working. Asked through Better-Auth's own adapter by the JWT's `sid`, and
   * cached with the liveness answer of {@link isJwtSessionLive} for {@link jwtSessionCacheTtlMs}.
   *
   * @returns the session and its user, or nulls for a JWT without `sid`, a session that is gone, expired or belongs to
   *   another user, and a failed lookup
   */
  async getJwtSession(payload: { [key: string]: any; sub: string } | null | undefined): Promise<SessionResult> {
    const none: SessionResult = { session: null, user: null };
    const sessionId: unknown = payload?.sid;
    const userId = payload?.sub ? String(payload.sub) : '';
    if (!this.isEnabled() || typeof sessionId !== 'string' || !sessionId || !userId) {
      return none;
    }
    const now = Date.now();
    if (this.jwtSessionCacheTtlMs > 0) {
      const cached = cachedJwtSessionRecord(sessionId, userId, now) as SessionResult | undefined;
      if (cached) {
        return cached;
      }
    }
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      const session = await context?.adapter?.findOne?.({
        model: 'session',
        where: [{ field: 'id', value: sessionId }],
      });
      const expiresAt = session?.expiresAt ? new Date(session.expiresAt).getTime() : NaN;
      if (!session || String(session.userId) !== userId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        return none;
      }
      const user = await context.internalAdapter?.findUserById?.(userId);
      if (!user) {
        return none;
      }
      const result: SessionResult = {
        session: {
          expiresAt: new Date(expiresAt),
          id: String(session.id),
          token: session.token,
          userId,
        },
        user: { email: user.email, emailVerified: user.emailVerified, id: String(user.id), name: user.name },
      };
      if (this.jwtSessionCacheTtlMs > 0) {
        rememberJwtSession(sessionId, userId, true, Math.min(now + this.jwtSessionCacheTtlMs, expiresAt), result);
      }
      return result;
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`getJwtSession error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return none;
    }
  }

  /**
   * How long the answer "this JWT's session lives" is kept before the session is asked again, in milliseconds
   * (12.11.0). A deleted session is forgotten at once, so this bounds only what no deletion hook reports — a session
   * removed directly in the database, a broadcast lost while Redis was down. A subclass may set another value; `0`
   * asks for every request.
   */
  protected jwtSessionCacheTtlMs = 10_000;

  /**
   * Whether the session a Better-Auth JWT was issued from still lives (12.11.0): it exists, belongs to the token's
   * subject and has not expired.
   *
   * Before 12.11.0 the JWT carried no reference to its session and was accepted on its signature and expiry alone:
   * after `POST /iam/sign-out`, a revoked session or a deleted user it kept reading and writing for the rest of its
   * lifetime (15 minutes by default), and so did a copy of it. A JWT without `sid` — issued before 12.11.0 — is refused;
   * a client fetches a new one with its session (`GET /iam/token`), which the frontend libraries do on the 401.
   *
   * Asked through Better-Auth's own adapter by the session id, so it reads wherever Better-Auth keeps its sessions;
   * with sessions held only in `secondaryStorage` through the user's session list. The answer is cached for
   * {@link jwtSessionCacheTtlMs} in `core-better-auth-jwt-session.cache.ts`, and a deleted session is forgotten at once
   * there (on every replica with `redis`). A failed lookup refuses the JWT and is not cached.
   */
  protected async isJwtSessionLive(payload: { [key: string]: any; sub: string }): Promise<boolean> {
    const sessionId: unknown = payload.sid;
    const userId = String(payload.sub);
    if (typeof sessionId !== 'string' || !sessionId) {
      this.logger.debug('JWT without a session reference refused (issued before 12.11.0)');
      return false;
    }
    const now = Date.now();
    const cached = this.jwtSessionCacheTtlMs > 0 ? cachedJwtSession(sessionId, userId, now) : undefined;
    if (cached !== undefined) {
      return cached;
    }

    let session: undefined | { expiresAt?: unknown; id?: unknown; userId?: unknown };
    try {
      const context = await (this.getInstance() as { $context?: Promise<any> } | null)?.$context;
      if (!context) {
        return false;
      }
      const options = context.options ?? {};
      if (options.secondaryStorage && !options.session?.storeSessionInDatabase) {
        const sessions: unknown = await context.internalAdapter?.listSessions?.(userId, { onlyActiveSessions: true });
        session = (Array.isArray(sessions) ? sessions : []).find(
          (candidate: { id?: unknown }) => String(candidate?.id) === sessionId,
        );
      } else {
        session =
          (await context.adapter?.findOne?.({ model: 'session', where: [{ field: 'id', value: sessionId }] })) ??
          undefined;
      }
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.warn(
        `JWT refused: its session could not be looked up (${error instanceof Error ? error.message : 'Unknown error'})`,
      );
      return false;
    }

    const expiresAt = session?.expiresAt ? new Date(session.expiresAt as Date | number | string).getTime() : NaN;
    const live = !!session && String(session.userId) === userId && Number.isFinite(expiresAt) && expiresAt > Date.now();
    if (this.jwtSessionCacheTtlMs > 0) {
      const until = Math.min(now + this.jwtSessionCacheTtlMs, live ? expiresAt : Number.POSITIVE_INFINITY);
      rememberJwtSession(sessionId, userId, live, until);
    }
    return live;
  }

  /**
   * Verifies an HS256 JWT token using the BetterAuth secret, for this API's issuer and audience only (12.20.0)
   */
  private async verifyHs256Token(token: string): Promise<null | {
    [key: string]: any;
    email?: string;
    sub: string;
  }> {
    try {
      const secret = this.config.secret;

      if (!secret) {
        this.logger.debug('HS256 verification failed: no secret configured');
        return null;
      }

      // Create secret key from the BetterAuth secret
      const secretKey = new TextEncoder().encode(secret);

      // Verify the token
      const baseUrl = this.getBaseUrl();
      const { payload } = await jwtVerify(token, secretKey, {
        algorithms: ['HS256'],
        audience: baseUrl,
        issuer: baseUrl,
      });

      if (!payload.sub) {
        this.logger.debug('JWT payload missing sub claim');
        return null;
      }

      return payload as { [key: string]: any; email?: string; sub: string };
    } catch (error) {
      this.logger.debug(`HS256 verification error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }

  /**
   * Verifies a JWT token using JWKS public keys from the database. The stored key names the algorithm, never the token,
   * and a key whose grace period is over verifies nothing (12.20.0).
   */
  private async verifyJwksToken(
    token: string,
    kid: string,
    context?: JwtVerificationContext,
  ): Promise<null | {
    [key: string]: any;
    email?: string;
    sub: string;
  }> {
    const sql = getBetterAuthSqlStore();
    if (!this.connection && !sql) {
      this.logger.debug('JWKS verification failed: no database connection');
      return null;
    }

    try {
      // Fetch the JWKS public key from database (on SQL through Better-Auth's adapter, by its logical names)
      const jwksCollection = this.connection?.collection('jwks');
      let keyRecord = sql ? await sql.findJwk(kid) : await jwksCollection?.findOne({ id: kid });

      if (!keyRecord && sql) {
        this.reportRejectedJwt('unknown signing key', token, context, kid);
        return null;
      }
      if (!keyRecord && jwksCollection) {
        // Try with _id as fallback (MongoDB ObjectId)
        const allKeys = await jwksCollection.find({}).toArray();
        const matchingKey = allKeys.find((k) => k.id === kid || k._id?.toString() === kid);
        if (!matchingKey) {
          this.reportRejectedJwt('unknown signing key', token, context, kid);
          return null;
        }
        keyRecord = matchingKey;
      }

      if (!keyRecord?.publicKey) {
        this.logger.debug('JWKS key has no public key');
        return null;
      }

      // /iam/jwks no longer publishes this key either
      if (isRetiredJwk(keyRecord, this.getJwksOptions().gracePeriod)) {
        this.reportRejectedJwt('unknown signing key', token, context, kid);
        return null;
      }

      // Parse the public key and import it
      const publicKey = JSON.parse(keyRecord.publicKey);
      const algorithm = jwkAlgorithm(keyRecord, publicKey, this.getJwksOptions().keyPairConfig?.alg);
      if (!algorithm) {
        this.logger.debug('JWKS key names no algorithm');
        return null;
      }
      const key = await importJWK(publicKey, algorithm);

      // Verify the JWT - issuer and audience default to baseUrl in Better-Auth
      const baseUrl = this.getBaseUrl();
      const { payload } = await jwtVerify(token, key, {
        algorithms: [algorithm],
        audience: baseUrl,
        issuer: baseUrl,
      });

      if (!payload.sub) {
        this.logger.debug('JWT payload missing sub claim');
        return null;
      }

      return payload as { [key: string]: any; email?: string; sub: string };
    } catch (error) {
      // A token signed by our own key but issued for another address, a forged signature, or a token from an unknown
      // key points at a misconfiguration or an attack, so it is a warning. An expired token is routine (12.14.1).
      if (error instanceof joseErrors.JWTClaimValidationFailed && (error.claim === 'iss' || error.claim === 'aud')) {
        this.reportRejectedJwt('issuer or audience mismatch', token, context);
        return null;
      }
      if (error instanceof joseErrors.JWSSignatureVerificationFailed || error instanceof joseErrors.JOSEAlgNotAllowed) {
        this.reportRejectedJwt('invalid signature', token, context, kid);
        return null;
      }
      rethrowDatabaseOutage(error);
      this.logger.debug(`JWKS verification error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }

  /**
   * Warns about a rejected JWT with the facts needed to find its source (12.14.1): never the token, the subject or any
   * other claim beyond issuer, audience and times. Throttled to one warning per hour and issuer or stored key, and one
   * per hour in all for unknown key ids (the caller chooses those); the next warning names how many were held back. Before 12.14.1 every rejection was logged at debug level only, so a client
   * holding tokens of another issuer stayed invisible in production.
   */
  protected reportRejectedJwt(
    kind: JwtRejectionKind,
    token: string,
    context?: JwtVerificationContext,
    kid?: string,
  ): void {
    const { key, message } = describeRejectedJwt(kind, token, this.getBaseUrl(), context, kid);
    const suppressed = this.jwtRejectionThrottle.take(key);
    if (suppressed === null) {
      return;
    }
    this.logger.warn(suppressed > 0 ? `${message} (${suppressed} more since the last warning)` : message);
  }

  /**
   * Extracts and verifies a JWT token from a request's Authorization header,
   * or verifies a directly provided token.
   *
   * @param req - Express request object
   * @param token - Optional JWT token to verify directly (bypasses header extraction)
   * @returns The JWT payload with user info, or null if no valid token
   */
  async verifyJwtFromRequest(
    req: Request,
    token?: string,
  ): Promise<null | {
    [key: string]: any;
    email?: string;
    sub: string;
  }> {
    if (!token) {
      token = bearerTokenFromHeader(req.headers.authorization) ?? undefined;
      if (!token) {
        return null;
      }
    }

    return this.verifyJwtToken(token, jwtVerificationContextFromRequest(req));
  }
}
