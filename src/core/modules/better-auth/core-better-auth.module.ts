import {
  DynamicModule,
  Global,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  OnModuleInit,
  Optional,
  Provider,
  Type,
} from '@nestjs/common';
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core';
import { getConnectionToken } from '../../common/persistence/mongo/mongoose-compat.js';
import type { Connection } from 'mongoose';

import { maskEmail } from '../../common/helpers/logging.helper.js';
import { getPersistenceRuntime } from '../../common/persistence/persistence-runtime.registry.js';
import { IBetterAuth, ICookiesConfig, ICorsConfig } from '../../common/interfaces/server-options.interface.js';
import { BrevoService } from '../../common/services/brevo.service.js';
import { ConfigService } from '../../common/services/config.service.js';
import { RolesGuardRegistry } from '../auth/guards/roles-guard-registry.js';
import { ROLE_GUARD } from '../auth/guards/role-guard.token.js';
import { isLegacyEndpointEnabled } from '../auth/helpers/legacy-endpoints.helper.js';
import { BetterAuthRolesGuard } from './better-auth-roles.guard.js';
import { BetterAuthTokenService } from './better-auth-token.service.js';
import {
  AuthEmailCallbackOptions,
  BetterAuthInstance,
  buildBetterAuthOptions,
  type CreateBetterAuthOptions,
  CreateBetterAuthResult,
  instantiateBetterAuth,
  OnPasswordResetCallback,
  type SendTwoFactorOtpEmailCallback,
} from './better-auth.config.js';
import { sealVerificationToken } from './core-better-auth-verification-link.helper.js';
import { applyBetterAuthSchema } from './better-auth-sql.helper.js';
import { getBetterAuthSqlStore, setBetterAuthSqlStore } from './core-better-auth-sql.registry.js';
import { BetterAuthSqlStore } from './core-better-auth-sql.store.js';
import { DefaultBetterAuthResolver } from './better-auth.resolver.js';
import { CoreBetterAuthApiMiddleware } from './core-better-auth-api.middleware.js';
import { CoreBetterAuthChallengeService } from './core-better-auth-challenge.service.js';
import { CoreBetterAuthEmailVerificationService } from './core-better-auth-email-verification.service.js';
import { CoreBetterAuthPathGuardMiddleware } from './core-better-auth-path-guard.middleware.js';
import { CoreBetterAuthRateLimitMiddleware } from './core-better-auth-rate-limit.middleware.js';
import { CoreBetterAuthRateLimiter } from './core-better-auth-rate-limiter.service.js';
import { isBetterAuthJwtEnabled } from './core-better-auth-jwt-default.helper.js';
import { resolveBetterAuthSigningSecret } from './core-better-auth-signing-secret.helper.js';
import { revokeApiTokensOfUser } from '../api-token/core-api-token.registry.js';
import { getInFlightResetPassword } from './core-better-auth-password-reset.registry.js';
import { CoreBetterAuthSignUpValidatorService } from './core-better-auth-signup-validator.service.js';
import { CoreBetterAuthUserMapper } from './core-better-auth-user.mapper.js';
import { BETTER_AUTH_CONFIG, BETTER_AUTH_COOKIE_DOMAIN, BETTER_AUTH_INSTANCE } from './core-better-auth.constants.js';
import { CoreBetterAuthController } from './core-better-auth.controller.js';
import { CoreBetterAuthMiddleware } from './core-better-auth.middleware.js';
import {
  getBetterAuthTokenService,
  resetBetterAuthRegistry,
  setBetterAuthTokenService,
} from './core-better-auth.registry.js';
import { CoreBetterAuthResolver } from './core-better-auth.resolver.js';
import { CoreBetterAuthService } from './core-better-auth.service.js';
import { newObjectId } from '../../common/persistence/mongo/mongoose-compat.js';
import { requireMongoPackages } from '../../common/persistence/mongo/mongo-packages.js';

/**
 * @deprecated Import from `./core-better-auth.constants` instead. Re-exported only
 * so existing deep imports keep working; it will be dropped in a future MINOR.
 *
 * Do NOT import this token from here inside the better-auth module itself — the
 * token must come from the constants leaf, or module and service start importing
 * each other again and SWC builds crash with a temporal-dead-zone ReferenceError
 * (see core-better-auth.constants.ts).
 *
 * NOTE: the `@deprecated` tag above is documentation only — TypeScript does not
 * honor JSDoc on an `export … from` declaration. Do NOT try to "fix" that by
 * re-declaring the token as a local `const`: that would give the barrel two
 * distinct declarations of the same name and turn its `export *` into a TS2308
 * ambiguity error. The mechanical guards are `pnpm run check:swc-tdz` and
 * `tests/unit/better-auth-di-tokens.spec.ts`.
 */
export { BETTER_AUTH_INSTANCE } from './core-better-auth.constants.js';

/**
 * Options for CoreBetterAuthModule.forRoot()
 */
export interface CoreBetterAuthModuleOptions {
  /**
   * Better-auth configuration (optional - auto-read from ConfigService).
   * Accepts:
   * - `true`: Enable with all defaults (including JWT)
   * - `false`: Disable BetterAuth
   * - `{ ... }`: Enable with custom configuration
   * - `undefined`: Auto-read from ConfigService (Zero-Config)
   */
  config?: boolean | IBetterAuth;

  /**
   * Custom controller class to use instead of the default CoreBetterAuthController.
   * The class must extend CoreBetterAuthController.
   *
   * @example
   * ```typescript
   * // Your custom controller
   * @Controller('iam')
   * export class MyBetterAuthController extends CoreBetterAuthController {
   *   override async signUp(res: Response, input: BetterAuthSignUpInput) {
   *     const result = await super.signUp(res, input);
   *     await this.emailService.sendWelcomeEmail(result.user?.email);
   *     return result;
   *   }
   * }
   *
   * // In your module
   * CoreBetterAuthModule.forRoot({
   *   config: environment.betterAuth,
   *   controller: MyBetterAuthController,
   * })
   * ```
   */
  controller?: Type<CoreBetterAuthController>;

  /**
   * Fallback secrets to try if no betterAuth.secret is configured.
   * The array is iterated and the first valid secret (≥32 chars) is used.
   *
   * @example
   * ```typescript
   * fallbackSecrets: [config.jwt?.secret, config.jwt?.refresh?.secret]
   * ```
   */
  fallbackSecrets?: (string | undefined)[];

  /**
   * Register RolesGuard as a global guard.
   *
   * When `true`, all `@Roles()` decorators will be enforced automatically without
   * needing explicit `@UseGuards(RolesGuard)` on each endpoint.
   *
   * **Important:** This should be `false` in Legacy mode (3-parameter CoreModule.forRoot)
   * because CoreAuthModule already registers RolesGuard globally. Setting it to `true`
   * in Legacy mode would cause duplicate guard registration.
   *
   * @default true (secure by default - ensures @Roles() decorators are enforced)
   */
  registerRolesGuardGlobally?: boolean;

  /**
   * Custom resolver class to use instead of the default DefaultBetterAuthResolver.
   * The class must extend CoreBetterAuthResolver.
   *
   * @example
   * ```typescript
   * // Your custom resolver
   * @Resolver(() => BetterAuthAuthModel)
   * export class MyDefaultBetterAuthResolver extends CoreBetterAuthResolver {
   *   override async betterAuthSignUp(...) {
   *     const result = await super.betterAuthSignUp(...);
   *     await this.sendWelcomeEmail(result.user);
   *     return result;
   *   }
   * }
   *
   * // In your module
   * CoreBetterAuthModule.forRoot({
   *   config: environment.betterAuth,
   *   resolver: MyDefaultBetterAuthResolver,
   * })
   * ```
   */
  resolver?: Type<CoreBetterAuthResolver>;

  /**
   * Server-level app/frontend URL (from IServerOptions.appUrl).
   * This is the frontend application URL where the browser runs.
   *
   * Used for:
   * - CORS trustedOrigins
   * - Passkey/WebAuthn origin
   *
   * Auto-Detection:
   * - If not set, derived from `serverBaseUrl`:
   *   - 'https://api.example.com' → 'https://example.com'
   *   - 'https://example.com' → 'https://example.com'
   * - When `serverEnv: 'local'` and not set: defaults to 'http://localhost:3001'
   *
   * @example 'https://example.com'
   */
  serverAppUrl?: string;

  /**
   * Server-level base URL (from IServerOptions.baseUrl).
   * This is the API server URL.
   *
   * Used for:
   * - Email links (password reset, verification)
   * - OAuth callback URLs
   * - As fallback for betterAuth.baseUrl
   *
   * Auto-Detection:
   * - When `serverEnv: 'local'` and not set: defaults to 'http://localhost:3000'
   *
   * @example 'https://api.example.com'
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
   * Server environment (from IServerOptions.env).
   * Used for local environment defaults:
   * - When `env: 'local'` and no URLs are set:
   *   - `serverBaseUrl` defaults to 'http://localhost:3000'
   *   - `serverAppUrl` defaults to 'http://localhost:3001'
   */
  serverEnv?: string;
}

/**
 * Normalizes betterAuth config from boolean | IBetterAuth to IBetterAuth | null
 * - `true` → `{}` (enabled with defaults)
 * - `false` → `null` (disabled)
 * - `undefined` → `{}` (enabled by default - zero-config)
 * - `{ enabled: false }` → `null` (disabled)
 * - `{ ... }` → `{ ... }` (pass through)
 */
function normalizeBetterAuthConfig(config: boolean | IBetterAuth | undefined): IBetterAuth | null {
  // BetterAuth is enabled by default (zero-config)
  if (config === undefined || config === null) return {};
  if (config === true) return {};
  if (config === false) return null;
  // Check for explicit { enabled: false }
  if (typeof config === 'object' && config.enabled === false) return null;
  return config;
}

/** The secret Better-Auth actually signs with (see {@link resolveBetterAuthSigningSecret}) */
function resolveSigningSecret(
  authInstance: BetterAuthInstance | null,
  config: IBetterAuth,
  fallbackSecrets?: (string | undefined)[],
): string | undefined {
  return resolveBetterAuthSigningSecret(authInstance, config, fallbackSecrets);
}

/**
 * CoreBetterAuthModule provides integration with the better-auth authentication framework.
 *
 * This module:
 * - Creates and configures a better-auth instance based on server configuration
 * - Provides REST controller (CoreBetterAuthController) and GraphQL resolver (CoreBetterAuthResolver)
 * - Supports JWT, 2FA, Passkey, and Social Login based on configuration
 * - Enabled by default (zero-config) - set `enabled: false` to disable explicitly
 * - Uses the global mongoose connection for MongoDB access
 *
 * @example
 * ```typescript
 * // In your AppModule - import after CoreModule so mongoose is connected
 * @Module({
 *   imports: [
 *     CoreModule.forRoot(...),
 *     CoreBetterAuthModule.forRoot({ config: environment.betterAuth }),
 *   ],
 * })
 * export class AppModule {}
 * ```
 */
@Global()
@Module({})
export class CoreBetterAuthModule implements NestModule, OnModuleInit {
  private static logger = new Logger(CoreBetterAuthModule.name);
  private static authInstance: BetterAuthInstance | null = null;
  private static initialized = false;
  private static initLogged = false;
  private static betterAuthEnabled = false;
  private static currentConfig: IBetterAuth | null = null;
  private static customController: null | Type<CoreBetterAuthController> = null;
  private static customResolver: null | Type<CoreBetterAuthResolver> = null;
  private static shouldRegisterRolesGuardGlobally = false;
  // Track if registerRolesGuardGlobally was explicitly set to false (for warning)
  private static rolesGuardExplicitlyDisabled = false;
  // Static reference to email verification service for Better-Auth hooks (outside DI context)
  private static emailVerificationService: CoreBetterAuthEmailVerificationService | null = null;
  private static mongoConnection: Connection | null = null;
  /**
   * Config reference for the Better-Auth callbacks, which run OUTSIDE the DI context.
   * Set from the same factories that build the auth instance.
   */
  private static configServiceInstance: ConfigService | null = null;
  // Safety Net: Track if forRoot() has already been called to detect duplicate registration
  private static forRootCalled = false;
  private static cachedDynamicModule: DynamicModule | null = null;
  // Static references for lazy GraphQL driver (autoRegister: false).
  // The BetterAuthTokenService reference lives in core-better-auth.registry.ts instead,
  // so BetterAuthRolesGuard can read it without importing this module (cycle-free).
  private static serviceInstance: CoreBetterAuthService | null = null;
  private static userMapperInstance: CoreBetterAuthUserMapper | null = null;
  private static resolvedCookieDomain: string | undefined = undefined;

  /**
   * Gets the controller class to use (custom or default)
   */
  private static getControllerClass(): Type<CoreBetterAuthController> {
    return this.customController || CoreBetterAuthController;
  }

  /**
   * Gets the resolver class to use (custom or default)
   */
  private static getResolverClass(): Type<CoreBetterAuthResolver> {
    return this.customResolver || DefaultBetterAuthResolver;
  }

  /**
   * Gets the static CoreBetterAuthService instance.
   * Used by the lazy GraphQL driver when autoRegister: false.
   * Safe because onConnect is called only after module initialization.
   */
  static getServiceInstance(): CoreBetterAuthService | null {
    return this.serviceInstance;
  }

  /**
   * Gets the static CoreBetterAuthUserMapper instance.
   * Used by the lazy GraphQL driver when autoRegister: false.
   * Safe because onConnect is called only after module initialization.
   */
  static getUserMapperInstance(): CoreBetterAuthUserMapper | null {
    return this.userMapperInstance;
  }

  /**
   * Gets the static BetterAuthTokenService instance.
   * Safe because guards are invoked only after module initialization.
   *
   * Delegates to the core-better-auth.registry leaf module, which is the single
   * source of truth. BetterAuthRolesGuard reads the registry directly instead of
   * calling this method, so that guard and module never import each other.
   */
  static getTokenServiceInstance(): BetterAuthTokenService | null {
    return getBetterAuthTokenService();
  }

  /**
   * Gets the resolved cookie domain for cross-subdomain cookie sharing.
   * Returns the domain resolved during Better-Auth instance creation, or undefined if disabled.
   */
  static getCookieDomain(): string | undefined {
    return this.resolvedCookieDomain;
  }

  constructor(
    @Optional() private readonly betterAuthService?: CoreBetterAuthService,
    @Optional() private readonly rateLimiter?: CoreBetterAuthRateLimiter,
    @Optional() private readonly userMapper?: CoreBetterAuthUserMapper,
    @Optional() private readonly tokenService?: BetterAuthTokenService,
  ) {}

  onModuleInit() {
    if (CoreBetterAuthModule.authInstance && !CoreBetterAuthModule.initialized) {
      CoreBetterAuthModule.initialized = true;
      CoreBetterAuthModule.logger.log('CoreBetterAuthModule ready');
    }

    // Store static references for lazy GraphQL driver (autoRegister: false) and BetterAuthRolesGuard
    if (this.betterAuthService) {
      CoreBetterAuthModule.serviceInstance = this.betterAuthService;
    }
    if (this.userMapper) {
      CoreBetterAuthModule.userMapperInstance = this.userMapper;
    }
    if (this.tokenService) {
      setBetterAuthTokenService(this.tokenService);
    }

    // Configure rate limiter with stored config
    if (this.rateLimiter && CoreBetterAuthModule.currentConfig?.rateLimit) {
      this.rateLimiter.configure(CoreBetterAuthModule.currentConfig.rateLimit);
    }

    // Configuration warning: cookies: false without jwt enabled
    // When cookies are disabled, BetterAuth needs JWT plugin to issue tokens via Authorization header
    // JWT is enabled by default (same logic as CoreBetterAuthService.isJwtEnabled()),
    // so only warn when explicitly disabled via `jwt: false` or `jwt: { enabled: false }`
    if (CoreBetterAuthModule.currentConfig) {
      const globalConfig = ConfigService.configFastButReadOnly;
      const cookiesDisabled = globalConfig?.cookies === false;
      const jwtExplicitlyDisabled =
        CoreBetterAuthModule.currentConfig.jwt === false ||
        (typeof CoreBetterAuthModule.currentConfig.jwt === 'object' &&
          CoreBetterAuthModule.currentConfig.jwt?.enabled === false);

      if (cookiesDisabled && jwtExplicitlyDisabled) {
        CoreBetterAuthModule.logger.warn(
          'CONFIGURATION WARNING: cookies is set to false, but betterAuth.jwt is not enabled. ' +
            'Without cookies, BetterAuth cannot establish sessions via Set-Cookie headers. ' +
            'Enable betterAuth.jwt (set jwt: true in betterAuth config) to use Bearer token authentication, ' +
            'or set cookies: true to use cookie-based sessions.',
        );
      }
    }

    // Security warning: Check if RolesGuard is registered when explicitly disabled
    // This warning helps developers identify potential security misconfigurations
    if (CoreBetterAuthModule.rolesGuardExplicitlyDisabled && !RolesGuardRegistry.isRegistered()) {
      CoreBetterAuthModule.logger.warn(
        '⚠️ SECURITY WARNING: registerRolesGuardGlobally is explicitly set to false, ' +
          'but no RolesGuard is registered globally. @Roles() decorators will NOT enforce access control! ' +
          'Either set registerRolesGuardGlobally: true, or ensure CoreAuthModule (Legacy) is imported.',
      );
    }
  }

  /**
   * Configure middleware for Better-Auth session validation, API handling, and rate limiting.
   *
   * Middleware order (important!):
   * 1. CoreBetterAuthMiddleware - Session validation and user mapping for all routes
   *    Must run FIRST so that req.betterAuthSession is available for downstream middleware.
   *    In JWT mode, this resolves the JWT to its own DB session (via getJwtSession(), by its `sid`).
   * 2. CoreBetterAuthPathGuardMiddleware - Refuses a non-canonical path under the base path (400), before
   *    anything below reads it
   * 3. CoreBetterAuthRateLimitMiddleware - Rate limiting for auth endpoints
   * 4. CoreBetterAuthApiMiddleware - Forwards plugin endpoints (passkey, 2FA, etc.) to Better Auth's native handler
   *    Runs AFTER session middleware so it can use req.betterAuthSession.session.token
   *    to authenticate requests in JWT mode.
   */
  configure(consumer: MiddlewareConsumer) {
    // Only apply middleware if Better-Auth is enabled.
    // We rely on the service-level check (this.betterAuthService?.isEnabled()) because it checks
    // the injected authInstance, which is the definitive source of truth. The static
    // betterAuthEnabled field can be stale after reset() since the createDeferredModule()
    // factory may not have re-set it before configure() is called.
    if (this.betterAuthService?.isEnabled()) {
      const basePath = CoreBetterAuthModule.currentConfig?.basePath || '/iam';

      // Apply session middleware to all routes FIRST
      // This resolves JWT tokens to DB sessions, making req.betterAuthSession available
      // for the API middleware to use when forwarding to Better Auth's native handler.
      // `{*path}` — path-to-regexp 8's named, optional wildcard: every route, the root included. The old
      // `(.*)` only worked because Nest's LegacyRouteConverter rewrites it to exactly this.
      consumer.apply(CoreBetterAuthMiddleware).forRoutes('{*path}');
      CoreBetterAuthModule.logger.debug('CoreBetterAuthMiddleware registered for all routes');

      // Refuse a non-canonical path (`.` / `..` segments, also encoded, backslashes, encoded slashes) before anything
      // under the base path reads it: every check below reads the path as SENT, while Better-Auth routes the one
      // `new URL()` resolved — `/callback/../sign-in/email` would pass the rate limiter as a callback and run as a
      // sign-in. Registered unconditionally and FIRST, so it guards the limiter, the controller routes and the
      // forwarding alike.
      consumer.apply(CoreBetterAuthPathGuardMiddleware).forRoutes(`${basePath}/*path`);

      // Apply rate limiting to Better-Auth endpoints only.
      // Mirrors the "presence implies enabled" contract `CoreBetterAuthRateLimiter.configure()`
      // implements. Gating the MOUNT on `.enabled` alone made that fix unobservable: the limiter
      // would report itself enabled while no middleware was ever registered.
      if (
        CoreBetterAuthModule.currentConfig?.rateLimit &&
        CoreBetterAuthModule.currentConfig.rateLimit.enabled !== false
      ) {
        consumer.apply(CoreBetterAuthRateLimitMiddleware).forRoutes(`${basePath}/*path`);
        CoreBetterAuthModule.logger.debug(`Rate limiting middleware registered for ${basePath}/*path endpoints`);
      }

      // Apply API middleware to Better-Auth endpoints LAST
      // This handles plugin endpoints (passkey, 2FA, social login, etc.) that are not defined in the controller.
      // It uses req.betterAuthSession (set by session middleware above) for JWT mode authentication.
      consumer.apply(CoreBetterAuthApiMiddleware).forRoutes(`${basePath}/*path`);
      CoreBetterAuthModule.logger.debug(`CoreBetterAuthApiMiddleware registered for ${basePath}/*path endpoints`);
    }
  }

  /**
   * Better-Auth on the database the `users` table lives in (one row per user, shared with the user model): on a SQL
   * source its adapter runs on that source's application pool, and its tables are brought up to date before the
   * instance exists — Better-Auth validates its schema as it starts.
   */
  private static async createInstance(options: CreateBetterAuthOptions): Promise<CreateBetterAuthResult | null> {
    const storage = await getPersistenceRuntime()?.iamStorage();
    setBetterAuthSqlStore(undefined);
    const built = buildBetterAuthOptions({ ...options, sqlPool: storage?.pool });
    if (!built) {
      return null;
    }
    if (storage) {
      await applyBetterAuthSchema(built.options, storage);
    }
    const result = instantiateBetterAuth(built);
    if (storage) {
      setBetterAuthSqlStore(new BetterAuthSqlStore(storage.users, result.instance, storage));
    }
    return result;
  }

  /** The MongoDB database Better-Auth's adapter runs on, once the connection is up */
  private static async mongoDatabase(): Promise<unknown> {
    await this.waitForMongoConnection();
    const db = requireMongoPackages('Better-Auth on MongoDB').mongoose.connection.db;
    if (!db) {
      throw new Error('MongoDB database not available');
    }
    return db;
  }

  /**
   * Waits for mongoose connection to be ready using polling
   * This is more reliable than event-based waiting in test environments
   * @throws Error if connection times out or fails
   */
  private static async waitForMongoConnection(): Promise<void> {
    const maxAttempts = 60; // 60 attempts * 500ms = 30 seconds max
    const pollInterval = 500;
    const { mongoose } = requireMongoPackages('Better-Auth on MongoDB (the user model is not routed to a SQL source)');

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Check if already connected
      if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
        return;
      }

      // Check for error state
      if (mongoose.connection.readyState === 0) {
        // Disconnected - wait for reconnection
        this.logger.debug(`MongoDB not connected (attempt ${attempt + 1}/${maxAttempts})`);
      }

      // Wait before next check
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    throw new Error('MongoDB connection timeout - ensure MongoDB is running and accessible');
  }

  /**
   * Creates a dynamic module for BetterAuth (synchronous)
   * Note: This requires mongoose connection to be already established.
   * For async initialization, use forRootAsync.
   *
   * @param options - Configuration options
   * @returns Dynamic module configuration
   */
  static forRoot(options: CoreBetterAuthModuleOptions): DynamicModule {
    // Safety Net: Detect duplicate forRoot() calls
    // NestJS deduplicates DynamicModules by module class — the FIRST import wins,
    // subsequent imports are silently ignored. This means custom controller/resolver
    // from the second call would be lost. Return cached module with a warning.
    if (this.forRootCalled && !process.env.VITEST) {
      this.logger.warn(
        'CoreBetterAuthModule.forRoot() was called more than once. ' +
          'The second call is ignored by NestJS (DynamicModule deduplication). ' +
          'Custom controller/resolver from the second call will NOT be registered. ' +
          'Solutions: (1) Use betterAuth.controller/resolver in config, or ' +
          '(2) Set betterAuth.autoRegister: false and import your module separately.',
      );
      if (this.cachedDynamicModule) {
        return this.cachedDynamicModule;
      }
    }
    this.forRootCalled = true;

    const {
      config: rawConfig,
      controller,
      fallbackSecrets,
      registerRolesGuardGlobally,
      resolver,
      serverAppUrl,
      serverBaseUrl,
      serverCorsConfig,
      serverEnv,
    } = options;

    // Auto-read from global ConfigService if not explicitly provided
    // This allows projects to use BetterAuthModule.forRoot({}) for true Zero-Config
    // as all values are already available from CoreModule.forRoot(envConfig)
    const globalConfig = ConfigService.configFastButReadOnly;

    // Auto-detect config from ConfigService if not explicitly provided
    const effectiveRawConfig = rawConfig ?? globalConfig?.betterAuth;

    // Auto-detect fallbackSecrets from ConfigService if not explicitly provided
    const effectiveFallbackSecrets =
      fallbackSecrets ??
      (globalConfig?.jwt ? [globalConfig.jwt.secret, globalConfig.jwt.refresh?.secret].filter(Boolean) : undefined);

    // Auto-detect server URLs from ConfigService if not explicitly provided
    const effectiveServerAppUrl = serverAppUrl ?? globalConfig?.appUrl;
    const effectiveServerBaseUrl = serverBaseUrl ?? globalConfig?.baseUrl;
    const effectiveServerEnv = serverEnv ?? globalConfig?.env;

    // Normalize config: true → {}, false/undefined → null
    const config = normalizeBetterAuthConfig(effectiveRawConfig);

    // Store config for middleware configuration
    this.currentConfig = config;
    // Store custom controller if provided
    this.customController = controller || null;
    // Store custom resolver if provided
    this.customResolver = resolver || null;
    // Store whether to register RolesGuard globally
    // Default is true (secure by default) - ensures @Roles() decorators are enforced
    // CoreModule.forRoot sets this to false in Legacy mode (where CoreAuthModule handles it)
    this.shouldRegisterRolesGuardGlobally = registerRolesGuardGlobally ?? true;
    // Track if explicitly disabled (for security warning in onModuleInit)
    this.rolesGuardExplicitlyDisabled = registerRolesGuardGlobally === false;

    // If better-auth is disabled (config is null or enabled: false), return minimal module
    // Note: We don't provide middleware classes when disabled because they depend on CoreBetterAuthService
    // and won't be used anyway (middleware is only applied when enabled)
    // Note: EmailVerificationService and SignUpValidatorService are not provided in disabled mode
    // because they require ConfigService and are only useful when BetterAuth is enabled
    if (config === null || config?.enabled === false) {
      this.logger.debug('BetterAuth is disabled - skipping initialization');
      this.betterAuthEnabled = false;
      this.cachedDynamicModule = {
        exports: [
          BETTER_AUTH_INSTANCE,
          CoreBetterAuthService,
          CoreBetterAuthUserMapper,
          CoreBetterAuthRateLimiter,
          BetterAuthTokenService,
          CoreBetterAuthChallengeService,
        ],
        module: CoreBetterAuthModule,
        providers: [
          {
            provide: BETTER_AUTH_INSTANCE,
            useValue: null,
          },
          // Note: ConfigService is provided globally by CoreModule
          // Tests need to provide their own ConfigService
          CoreBetterAuthService,
          CoreBetterAuthUserMapper,
          CoreBetterAuthRateLimiter,
          BetterAuthTokenService,
          CoreBetterAuthChallengeService,
          // Note: EmailVerificationService and SignUpValidatorService are NOT provided when disabled
          // because they require ConfigService and have no purpose when BetterAuth is disabled
        ],
      };
      return this.cachedDynamicModule;
    }

    // Enable middleware registration
    this.betterAuthEnabled = true;

    // Note: Secret validation is now handled in createBetterAuthInstance
    // with fallback to jwt.secret, jwt.refresh.secret, or auto-generation

    // Always use deferred initialization to ensure MongoDB is ready
    // This prevents timing issues during application startup
    // Pass server-level URLs for Passkey auto-detection (using effective values from ConfigService fallback)
    // Auto-detect server CORS config from ConfigService if not explicitly provided
    const effectiveServerCorsConfig = serverCorsConfig ?? globalConfig?.cors;

    this.cachedDynamicModule = this.createDeferredModule(config, {
      fallbackSecrets: effectiveFallbackSecrets,
      serverAppUrl: effectiveServerAppUrl,
      serverBaseUrl: effectiveServerBaseUrl,
      serverCookiesConfig: globalConfig?.cookies,
      serverCorsConfig: effectiveServerCorsConfig,
      serverEnv: effectiveServerEnv,
    });
    return this.cachedDynamicModule;
  }

  /**
   * Creates an async dynamic module for BetterAuth
   * This is the preferred method as it properly waits for mongoose connection.
   *
   * @returns Dynamic module configuration
   */
  static forRootAsync(): DynamicModule {
    return {
      controllers: [this.getControllerClass()],
      exports: [
        BETTER_AUTH_INSTANCE,
        CoreBetterAuthService,
        CoreBetterAuthUserMapper,
        CoreBetterAuthRateLimiter,
        BetterAuthTokenService,
        CoreBetterAuthChallengeService,
        CoreBetterAuthEmailVerificationService,
        CoreBetterAuthSignUpValidatorService,
      ],
      imports: [],
      module: CoreBetterAuthModule,
      providers: [
        // Optional BrevoService: uses factory to avoid constructor error when brevo config is missing
        {
          inject: [ConfigService],
          provide: CoreBetterAuthEmailVerificationService.BREVO_SERVICE_TOKEN,
          useFactory: (configService: ConfigService) => {
            if (configService.configFastButReadOnly?.brevo?.apiKey) {
              return new BrevoService(configService);
            }
            return null;
          },
        },
        // Email verification service - must be initialized early for callbacks
        CoreBetterAuthEmailVerificationService,
        // Sign-up validator service
        CoreBetterAuthSignUpValidatorService,
        {
          inject: [ConfigService, CoreBetterAuthEmailVerificationService],
          provide: BETTER_AUTH_INSTANCE,
          useFactory: async (
            configService: ConfigService,
            emailVerificationService: CoreBetterAuthEmailVerificationService,
          ) => {
            // Set static reference for callbacks BEFORE creating Better-Auth instance
            this.setEmailVerificationService(emailVerificationService);

            // Get raw config (can be boolean or object)
            const rawConfig = configService.get<boolean | IBetterAuth>('betterAuth');
            // Normalize: true → {}, false/undefined → null
            const config = normalizeBetterAuthConfig(rawConfig);

            // BetterAuth is disabled if config is null or enabled: false
            if (config === null || config?.enabled === false) {
              this.logger.debug('BetterAuth is disabled');
              this.betterAuthEnabled = false;
              this.currentConfig = config;
              return null;
            }

            // Enable middleware registration
            this.betterAuthEnabled = true;

            // On a SQL source Better-Auth runs on that source's pool (createInstance()); MongoDB is neither awaited
            // nor needed then — a project on PostgreSQL alone has none
            const db = (await getPersistenceRuntime()?.iamStorage()) ? undefined : await this.mongoDatabase();

            this.configServiceInstance = configService;

            // Get JWT secrets from config for backwards compatibility fallback
            const jwtConfig = configService.get<{ refresh?: { secret?: string }; secret?: string }>('jwt');
            const fallbackSecrets = [jwtConfig?.secret, jwtConfig?.refresh?.secret];

            // Create email verification callbacks that delegate to the NestJS service
            const {
              onEmailVerified,
              onPasswordReset,
              sendResetPasswordEmail,
              sendTwoFactorOtpEmail,
              sendVerificationEmail,
            } = this.createEmailVerificationCallbacks();

            // Note: Secret validation is now handled in createBetterAuthInstance
            // with fallback to jwt.secret, jwt.refresh.secret, or auto-generation
            const result = await this.createInstance({
              config,
              db,
              fallbackSecrets,
              onEmailVerified,
              onPasswordReset,
              sendResetPasswordEmail,
              sendTwoFactorOtpEmail,
              sendVerificationEmail,
            });
            this.authInstance = result?.instance ?? null;
            this.resolvedCookieDomain = result?.cookieDomain;

            // Store a config copy with the resolved secret so that consumers
            // (CoreBetterAuthService, CoreBetterAuthController) can sign cookies.
            // The original config object may be frozen (from ConfigService), so we
            // create a shallow copy with the resolved (fallback or generated) secret applied.
            const resolvedSecret = resolveSigningSecret(this.authInstance, config, fallbackSecrets);
            this.currentConfig =
              resolvedSecret && resolvedSecret !== config.secret ? { ...config, secret: resolvedSecret } : config;

            if (this.authInstance) {
              this.logger.log('BetterAuth initialized successfully');
              this.logEnabledFeatures(config);
            }

            return this.authInstance;
          },
        },
        // Provide the resolved config for CoreBetterAuthService
        // IMPORTANT: Must depend on BETTER_AUTH_INSTANCE to ensure currentConfig is set
        {
          inject: [BETTER_AUTH_INSTANCE],
          provide: BETTER_AUTH_CONFIG,
          useFactory: () => this.currentConfig,
        },
        // Provide the resolved cookie domain for cross-subdomain cookie sharing
        // IMPORTANT: Must depend on BETTER_AUTH_INSTANCE to ensure resolvedCookieDomain is set
        {
          inject: [BETTER_AUTH_INSTANCE],
          provide: BETTER_AUTH_COOKIE_DOMAIN,
          useFactory: () => this.resolvedCookieDomain,
        },
        this.serviceProvider(),
        CoreBetterAuthUserMapper,
        CoreBetterAuthMiddleware,
        CoreBetterAuthApiMiddleware,
        CoreBetterAuthRateLimiter,
        CoreBetterAuthRateLimitMiddleware,
        // BetterAuthTokenService needs explicit factory to ensure proper dependency injection
        {
          inject: [CoreBetterAuthService, getConnectionToken()],
          provide: BetterAuthTokenService,
          useFactory: (betterAuthService: CoreBetterAuthService, connection: Connection) => {
            return new BetterAuthTokenService(betterAuthService, connection);
          },
        },
        CoreBetterAuthChallengeService,
        this.getResolverClass(),
      ],
    };
  }

  /**
   * CoreBetterAuthService as a factory that explicitly depends on BETTER_AUTH_INSTANCE, to ensure proper initialization
   * order
   */
  private static serviceProvider(): Provider {
    return {
      inject: [
        BETTER_AUTH_INSTANCE,
        BETTER_AUTH_CONFIG,
        getConnectionToken(),
        BETTER_AUTH_COOKIE_DOMAIN,
        { optional: true, token: HttpAdapterHost },
      ],
      provide: CoreBetterAuthService,
      useFactory: (
        authInstance: BetterAuthInstance | null,
        resolvedConfig: IBetterAuth | null,
        connection: Connection,
        cookieDomain: string | undefined,
        httpAdapterHost?: HttpAdapterHost,
      ) => {
        const service = new CoreBetterAuthService(authInstance, connection, resolvedConfig, undefined, cookieDomain);
        // Nest injects no properties into what a factory returns; without the host the service cannot see Express
        return Object.assign(service, { httpAdapterHost });
      },
    };
  }

  /**
   * Gets the current better-auth instance
   * Useful for accessing the auth API directly
   */
  static getInstance(): BetterAuthInstance | null {
    return this.authInstance;
  }

  /**
   * Resets the static state of CoreBetterAuthModule
   * This is primarily useful for testing to ensure clean state between tests
   *
   * @example
   * ```typescript
   * afterEach(() => {
   *   CoreBetterAuthModule.reset();
   * });
   * ```
   */
  static reset(): void {
    this.authInstance = null;
    setBetterAuthSqlStore(undefined);
    this.initialized = false;
    this.initLogged = false;
    this.betterAuthEnabled = false;
    this.currentConfig = null;
    this.customController = null;
    this.customResolver = null;
    this.shouldRegisterRolesGuardGlobally = false;
    this.rolesGuardExplicitlyDisabled = false;
    this.emailVerificationService = null;
    this.mongoConnection = null;
    // Safety Net: Reset duplicate-call detection
    this.forRootCalled = false;
    this.cachedDynamicModule = null;
    // Lazy GraphQL driver: Reset service references
    this.serviceInstance = null;
    this.userMapperInstance = null;
    this.resolvedCookieDomain = undefined;
    // Reset the BetterAuthTokenService reference used by BetterAuthRolesGuard.
    // Without this a token service from a previous testing module leaks into the next one.
    resetBetterAuthRegistry();
    // Reset shared RolesGuard registry (shared with CoreAuthModule)
    RolesGuardRegistry.reset();
  }

  /**
   * Set the email verification service instance for Better-Auth hooks.
   * Called internally during module initialization.
   * @internal
   */
  static setEmailVerificationService(service: CoreBetterAuthEmailVerificationService): void {
    this.emailVerificationService = service;
  }

  /**
   * Get the email verification service instance.
   * @internal
   */
  static getEmailVerificationService(): CoreBetterAuthEmailVerificationService | null {
    return this.emailVerificationService;
  }

  /**
   * Create email verification callbacks that delegate to the NestJS service.
   * These callbacks are passed to Better-Auth during initialization.
   * They access the service via static reference since Better-Auth hooks run outside DI context.
   * @internal
   */
  /**
   * Revoke the user's API tokens after an IAM password reset — only when the reset also ends the
   * user's sessions (`betterAuth.emailAndPassword.revokeSessionsOnPasswordReset`, on unless `false`). A no-op without
   * `apiTokens`. Never fails the reset: the credential is already written, so a failure is reported,
   * not thrown. `protected` so a project can decide differently.
   */
  protected static async revokeApiTokensAfterPasswordReset(
    user: { email?: string; id?: string } | undefined,
  ): Promise<void> {
    const revokeSessions =
      this.configServiceInstance?.getFastButReadOnly('betterAuth.emailAndPassword.revokeSessionsOnPasswordReset') !==
      false;
    if (!revokeSessions || (!user?.email && !user?.id)) {
      return;
    }
    try {
      const revoked = await revokeApiTokensOfUser({ email: user.email, iamId: user.id });
      if (revoked) {
        this.logger.log(`Revoked ${revoked} API token(s) after the password reset of ${maskEmail(user.email ?? '')}`);
      }
    } catch (error) {
      this.logger.error(
        `Could not revoke the API tokens after a password reset: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * End the user's legacy sessions after an IAM password reset (12.25.0), under the same setting as the API tokens. A
   * legacy refresh token is stored on the user and Better-Auth knows nothing of it. Never fails the reset.
   */
  protected static async revokeLegacySessionsAfterPasswordReset(user: { id?: string } | undefined): Promise<void> {
    const revokeSessions =
      this.configServiceInstance?.getFastButReadOnly('betterAuth.emailAndPassword.revokeSessionsOnPasswordReset') !==
      false;
    if (!revokeSessions || !user?.id) {
      return;
    }
    try {
      await this.userMapperInstance?.revokeLegacySessionsOfUser?.(user.id);
    } catch (error) {
      this.logger.error(
        `Could not end the legacy sessions after a password reset: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * The verification mail's token and link with the token sealed (core-better-auth-verification-link.helper.ts). The
   * API middleware opens it again for `GET /verify-email`, and `POST /iam/resend-verification-email` does too.
   * Without an instance (cannot happen while Better-Auth sends) the mail goes out unsealed rather than not at all.
   */
  protected static async sealVerificationMail(options: AuthEmailCallbackOptions): Promise<AuthEmailCallbackOptions> {
    const secret = (await this.authInstance?.$context)?.secret;
    if (!secret || !options.token) {
      return options;
    }
    const sealed = await sealVerificationToken(secret, options.token);
    return { ...options, token: sealed, url: options.url?.split(options.token).join(sealed) };
  }

  /**
   * `protected` rather than `private`: the callbacks it returns include `onPasswordReset`, which
   * decides what mirroring a reset into the legacy store means for a deployment. A project with a
   * different answer (a different store, an extra audit record, skipping it entirely) must be able
   * to say so through the Module Inheritance Pattern rather than by reaching for
   * `options.emailAndPassword` — which cannot replace the hook anyway, since the two are chained.
   */
  protected static createEmailVerificationCallbacks(): {
    onEmailVerified: (userId: string) => Promise<void>;
    onPasswordReset: OnPasswordResetCallback;
    sendResetPasswordEmail: (options: AuthEmailCallbackOptions) => Promise<void>;
    sendTwoFactorOtpEmail: SendTwoFactorOtpEmailCallback;
    sendVerificationEmail: (options: AuthEmailCallbackOptions) => Promise<void>;
  } {
    return {
      onEmailVerified: async (userId: string) => {
        // This callback is called by Better-Auth when email is verified
        // Sync nest-server's verified/verifiedAt fields with Better-Auth's emailVerified
        try {
          const sql = getBetterAuthSqlStore();
          const db = this.mongoConnection?.db;
          if (sql) {
            // One row per user on SQL: Better-Auth's user id is the row's id
            await sql.updateUser({ id: userId }, { verified: true, verifiedAt: new Date() });
            this.logger.debug(`Email verified for user ${userId} - synced verified/verifiedAt`);
          } else if (db) {
            await db
              .collection('users')
              .updateOne({ _id: newObjectId(userId) }, { $set: { verified: true, verifiedAt: new Date() } });
            this.logger.debug(`Email verified for user ${userId} - synced verified/verifiedAt`);
          } else {
            this.logger.warn(`Cannot sync verifiedAt for user ${userId} - no database connection`);
          }
        } catch (error) {
          this.logger.error(
            `Failed to sync verifiedAt for user ${userId}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
        }
      },
      onPasswordReset: async ({ user }) => {
        // A reset that ends the user's sessions ends their API tokens too — a user token is a session
        // in all but lifetime, and left alive it keeps the credential the reset was meant to retire
        // working. Before the legacy mirror below, which returns early on IAM-only deployments.
        await this.revokeApiTokensAfterPasswordReset(user);
        await this.revokeLegacySessionsAfterPasswordReset(user);

        // Mirror the new password into the legacy bcrypt store, so a deployment running
        // Legacy Auth next to IAM does not keep the OLD password valid on the legacy path
        // after a reset — including a reset performed BECAUSE the old one leaked.
        //
        // The password is not in Better-Auth's callback payload: it comes from the API
        // middleware through the reset registry, already normalized, i.e. byte-identical
        // to what Better-Auth just hashed for IAM.
        // Skip entirely where there is no legacy surface to keep in step. On an IAM-only
        // deployment the mirror would maintain a bcrypt credential nothing ever reads, and its
        // "the legacy password now differs" warning would name a consequence that cannot occur.
        // Gated on the same resolver the endpoints themselves use, so the two cannot drift.
        const legacyConfig = this.configServiceInstance?.getFastButReadOnly('auth')?.legacyEndpoints;
        if (!isLegacyEndpointEnabled(legacyConfig, 'graphql') && !isLegacyEndpointEnabled(legacyConfig, 'rest')) {
          return;
        }

        const normalizedPassword = getInFlightResetPassword();
        if (!normalizedPassword) {
          // Not a reset whose body we saw. Skipping is the only safe answer — writing a
          // guessed hash would lock the account out of the legacy path.
          this.logger.debug('Password reset without an in-flight password — skipping the legacy mirror.');
          return;
        }
        if (!user?.email) {
          this.logger.warn('Password reset without a user email — cannot mirror it to the legacy store.');
          return;
        }

        const mirrored = await this.userMapperInstance?.syncPasswordToLegacy(user.id, user.email, normalizedPassword);
        if (mirrored) {
          this.logger.debug(`Mirrored IAM password reset to the legacy store for ${maskEmail(user.email)}`);
        } else {
          // Report the miss. A silent `false` here is exactly how the opposite direction of
          // this sync stayed broken unnoticed: the endpoint answers success either way.
          this.logger.warn(
            `Could not mirror the IAM password reset to the legacy store for ${maskEmail(user.email)} — ` +
              'the legacy password now differs from the IAM credential.',
          );
        }
      },
      sendResetPasswordEmail: async (options) => {
        // Delegate to the NestJS service
        if (this.emailVerificationService) {
          await this.emailVerificationService.sendPasswordResetEmail(options);
        } else {
          // Report the failure, never the capability. The reset URL is a bearer token for account
          // takeover, this branch has no environment gate, and `this.logger` feeds
          // `HubLogBufferService`'s ring buffer — which is readable over HTTP by any ADMIN. The
          // operator needs to know delivery is broken, not to be handed the victim's token.
          this.logger.error(
            `Password reset requested for ${maskEmail(options.user.email)} but CoreBetterAuthEmailVerificationService ` +
              'is not available — NO mail was sent. Register the service, or disable the flow via ' +
              'betterAuth.emailAndPassword.passwordReset: false.',
          );
        }
      },
      sendTwoFactorOtpEmail: async (options) => {
        // Delegate to the NestJS service (12.20.1)
        if (this.emailVerificationService) {
          await this.emailVerificationService.sendTwoFactorOtpEmail(options);
        } else {
          // Never the code: this logger feeds the ADMIN-readable Hub log buffer
          this.logger.error(
            `Two-factor code requested for ${maskEmail(options.user.email)} but ` +
              'CoreBetterAuthEmailVerificationService is not available — NO mail was sent.',
          );
        }
      },
      sendVerificationEmail: async (options) => {
        // Delegate to the NestJS service — with the token sealed, because Better-Auth's own token is a readable JWT
        // that carries the address, and the link goes into mails, browser histories and access logs (DEV-4056)
        if (this.emailVerificationService) {
          await this.emailVerificationService.sendVerificationEmail(await this.sealVerificationMail(options));
        } else {
          // Same reasoning as the password-reset branch above: the URL carries a token and this
          // logger feeds the ADMIN-readable Hub log buffer, so report the breakage instead.
          this.logger.error(
            `Verification mail requested for ${maskEmail(options.user.email)} but ` +
              'CoreBetterAuthEmailVerificationService is not available — NO mail was sent.',
          );
        }
      },
    };
  }

  /**
   * Creates a deferred initialization module that waits for mongoose connection
   * By injecting the Connection token, NestJS ensures Mongoose is ready first
   *
   * @param config - BetterAuth configuration
   * @param options - Optional deferred module options (fallback secrets, server URLs)
   */
  private static createDeferredModule(
    config: IBetterAuth,
    options?: {
      fallbackSecrets?: (string | undefined)[];
      serverAppUrl?: string;
      serverBaseUrl?: string;
      serverCookiesConfig?: boolean | ICookiesConfig;
      serverCorsConfig?: boolean | ICorsConfig;
      serverEnv?: string;
    },
  ): DynamicModule {
    return {
      controllers: [this.getControllerClass()],
      exports: [
        BETTER_AUTH_INSTANCE,
        CoreBetterAuthService,
        CoreBetterAuthUserMapper,
        CoreBetterAuthRateLimiter,
        BetterAuthTokenService,
        CoreBetterAuthChallengeService,
        CoreBetterAuthEmailVerificationService,
        CoreBetterAuthSignUpValidatorService,
      ],
      module: CoreBetterAuthModule,
      providers: [
        // Optional BrevoService: uses factory to avoid constructor error when brevo config is missing
        {
          inject: [ConfigService],
          provide: CoreBetterAuthEmailVerificationService.BREVO_SERVICE_TOKEN,
          useFactory: (configService: ConfigService) => {
            if (configService.configFastButReadOnly?.brevo?.apiKey) {
              return new BrevoService(configService);
            }
            return null;
          },
        },
        // Email verification service - must be initialized early for callbacks
        CoreBetterAuthEmailVerificationService,
        // Sign-up validator service
        CoreBetterAuthSignUpValidatorService,
        {
          // Inject Mongoose Connection to ensure NestJS waits for it to be ready
          // Also inject EmailVerificationService to set static reference before Better-Auth init
          inject: [getConnectionToken(), CoreBetterAuthEmailVerificationService, ConfigService],
          provide: BETTER_AUTH_INSTANCE,
          useFactory: async (
            connection: Connection | null,
            emailVerificationService: CoreBetterAuthEmailVerificationService,
            configService: ConfigService,
          ) => {
            // Set static references for callbacks BEFORE creating Better-Auth instance
            this.setEmailVerificationService(emailVerificationService);
            this.mongoConnection = connection;
            this.configServiceInstance = configService;

            // Create email verification callbacks that delegate to the NestJS service
            const {
              onEmailVerified,
              onPasswordReset,
              sendResetPasswordEmail,
              sendTwoFactorOtpEmail,
              sendVerificationEmail,
            } = this.createEmailVerificationCallbacks();

            // Build shared instance options
            const sharedInstanceOptions = {
              config,
              fallbackSecrets: options?.fallbackSecrets,
              onEmailVerified,
              onPasswordReset,
              sendResetPasswordEmail,
              sendTwoFactorOtpEmail,
              sendVerificationEmail,
              serverAppUrl: options?.serverAppUrl,
              serverBaseUrl: options?.serverBaseUrl,
              serverCookiesConfig: options?.serverCookiesConfig,
              serverCorsConfig: options?.serverCorsConfig,
              serverEnv: options?.serverEnv,
            };

            // On a SQL source Better-Auth runs on that source's pool; on MongoDB on the injected connection, falling
            // back to the global mongoose connection while its database is not yet available
            const sqlStorage = await getPersistenceRuntime()?.iamStorage();
            const result: CreateBetterAuthResult | null = await this.createInstance({
              ...sharedInstanceOptions,
              db: sqlStorage ? undefined : (connection?.db ?? (await this.mongoDatabase())),
            });
            this.authInstance = result?.instance ?? null;
            this.resolvedCookieDomain = result?.cookieDomain;

            // Store a config copy with the resolved secret (same as first forRoot variant)
            const resolvedSecret2 = resolveSigningSecret(this.authInstance, config, options?.fallbackSecrets);
            this.currentConfig =
              resolvedSecret2 && resolvedSecret2 !== config.secret ? { ...config, secret: resolvedSecret2 } : config;

            // Keep static betterAuthEnabled in sync with the authInstance state.
            // This is important because forRoot() sets it synchronously, but reset()
            // clears it and this factory needs to re-establish it.
            this.betterAuthEnabled = !!this.authInstance;

            if (this.authInstance && !this.initLogged) {
              this.initLogged = true;
              this.logger.log('BetterAuth initialized');
              this.logEnabledFeatures(config);
            }

            return this.authInstance;
          },
        },
        // Provide the resolved config for CoreBetterAuthService
        // IMPORTANT: Must depend on BETTER_AUTH_INSTANCE to ensure currentConfig is set
        {
          inject: [BETTER_AUTH_INSTANCE],
          provide: BETTER_AUTH_CONFIG,
          useFactory: () => this.currentConfig,
        },
        // Provide the resolved cookie domain for cross-subdomain cookie sharing
        // IMPORTANT: Must depend on BETTER_AUTH_INSTANCE to ensure resolvedCookieDomain is set
        {
          inject: [BETTER_AUTH_INSTANCE],
          provide: BETTER_AUTH_COOKIE_DOMAIN,
          useFactory: () => this.resolvedCookieDomain,
        },
        this.serviceProvider(),
        CoreBetterAuthUserMapper,
        CoreBetterAuthMiddleware,
        CoreBetterAuthApiMiddleware,
        CoreBetterAuthRateLimiter,
        CoreBetterAuthRateLimitMiddleware,
        // BetterAuthTokenService needs explicit factory to ensure proper dependency injection
        {
          inject: [CoreBetterAuthService, getConnectionToken()],
          provide: BetterAuthTokenService,
          useFactory: (betterAuthService: CoreBetterAuthService, connection: Connection) => {
            return new BetterAuthTokenService(betterAuthService, connection);
          },
        },
        CoreBetterAuthChallengeService,
        this.getResolverClass(),
        // Conditionally register BetterAuthRolesGuard globally for IAM-only setups
        // In Legacy mode, RolesGuard is registered globally via CoreAuthModule instead
        // Uses shared RolesGuardRegistry to prevent duplicate registration across modules
        //
        // Note: We use BetterAuthRolesGuard (not RolesGuard) in IAM-only mode because:
        // - RolesGuard extends AuthGuard (a Passport mixin) which has DI metadata conflicts
        // - BetterAuthRolesGuard is a simpler guard that only checks roles
        // - Authentication is handled by CoreBetterAuthMiddleware (JWT/session validation)
        ...(this.shouldRegisterRolesGuardGlobally && !RolesGuardRegistry.isRegistered()
          ? (() => {
              RolesGuardRegistry.markRegistered('CoreBetterAuthModule');
              return [
                BetterAuthRolesGuard,
                { provide: APP_GUARD, useExisting: BetterAuthRolesGuard },
                // How CoreTenantGuard reaches it
                { provide: ROLE_GUARD, useExisting: BetterAuthRolesGuard },
              ];
            })()
          : []),
      ],
    };
  }

  /**
   * Logs which features are enabled.
   * Features are enabled by default when their config block is present,
   * unless explicitly disabled with enabled: false.
   */
  private static logEnabledFeatures(config: IBetterAuth): void {
    const features: string[] = [];

    // Helper to check if a plugin is explicitly disabled
    const isExplicitlyDisabled = <T extends { enabled?: boolean }>(value: boolean | T | undefined): boolean => {
      if (value === false) return true;
      if (typeof value === 'object' && value?.enabled === false) return true;
      return false;
    };

    // JWT by the rule the plugin registration follows (12.16.0: unset → on only while cookies are off), 2FA by default
    if (
      isBetterAuthJwtEnabled(
        config.jwt,
        ConfigService.configFastButReadOnly?.cookies as boolean | ICookiesConfig | undefined,
      )
    ) {
      features.push('JWT');
    }
    if (!isExplicitlyDisabled(config.twoFactor)) {
      features.push('2FA/TOTP');
    }
    // Passkey is enabled by default, unless explicitly set to false
    if (config.passkey !== false && !(typeof config.passkey === 'object' && config.passkey?.enabled === false)) {
      const passkeyConfig = typeof config.passkey === 'object' ? config.passkey : null;
      // Challenge storage is 'database' by default, can be overridden via config
      const challengeStorage = passkeyConfig?.challengeStorage || 'database';
      features.push(`Passkey/WebAuthn (challenges: ${challengeStorage})`);
    }

    // Dynamically collect enabled social providers
    // Providers are enabled by default if they have credentials configured
    // Only disabled when explicitly set to enabled: false
    const socialProviders: string[] = [];
    if (config.socialProviders) {
      for (const [name, provider] of Object.entries(config.socialProviders)) {
        if (provider?.clientId && provider?.clientSecret && provider?.enabled !== false) {
          // Capitalize first letter for display
          socialProviders.push(name.charAt(0).toUpperCase() + name.slice(1));
        }
      }
    }

    if (socialProviders.length > 0) {
      features.push(`Social Login (${socialProviders.join(', ')})`);
    }

    // Rate limiting still requires explicit enabled: true
    if (config.rateLimit?.enabled) {
      features.push(`Rate Limiting (${config.rateLimit.max || 10}/${config.rateLimit.windowSeconds || 60}s)`);
    }

    // Email verification is enabled by default unless explicitly disabled
    if (!isExplicitlyDisabled(config.emailVerification)) {
      features.push('Email Verification');
    }

    // Sign-up checks are enabled by default unless explicitly disabled
    if (!isExplicitlyDisabled(config.signUpChecks)) {
      features.push('Sign-Up Checks');
    }

    if (config.emailAndPassword?.disableSignUp) {
      features.push('Sign-Up Disabled');
    }

    if (features.length > 0) {
      this.logger.log(`Enabled features: ${features.join(', ')}`);
    }
  }
}
