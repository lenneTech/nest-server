import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { DynamicModule, Global, Logger, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_PIPE, DiscoveryModule } from '@nestjs/core';
import { GraphQLModule } from '@nestjs/graphql';
import type { Context } from 'graphql-ws';
import graphqlUploadExpress from 'graphql-upload/graphqlUploadExpress.mjs';

import { DatabaseUnavailableFilter } from './core/common/filters/database-unavailable.filter.js';
import { MongooseCastErrorFilter } from './core/common/filters/mongoose-cast-error.filter.js';
import { merge } from './core/common/helpers/config.helper.js';
import { assertDeploymentSecrets } from './core/common/helpers/deployment-secrets.helper.js';
import { installErrorLogMasking } from './core/common/helpers/error-log.helper.js';
import { processGraphQlUploadRequest } from './core/common/helpers/graphql-upload.helper.js';
import { refuseWsHandshake, registerWsConnection } from './core/common/helpers/graphql-ws-connection.helper.js';
import {
  buildRequestContextAwareExecute,
  buildRequestContextAwareSubscribe,
} from './core/common/helpers/graphql-ws-context.helper.js';
import { CheckResponseInterceptor } from './core/common/interceptors/check-response.interceptor.js';
import { CheckSecurityInterceptor } from './core/common/interceptors/check-security.interceptor.js';
import { ResponseModelInterceptor } from './core/common/interceptors/response-model.interceptor.js';
import { TranslateResponseInterceptor } from './core/common/interceptors/translate-response.interceptor.js';
import {
  assertCookiesProductionSafe,
  buildCorsConfig,
  isCookiesEnabled,
  isCorsDisabled,
  defaultEnvironment,
  isDeployedEnv,
  isExposeTokenInBodyEnabled,
} from './core/common/helpers/cookies.helper.js';
import {
  ICookiesConfig,
  ICoreModuleOverrides,
  IServerOptions,
} from './core/common/interfaces/server-options.interface.js';
import { RequestContextMiddleware } from './core/common/middleware/request-context.middleware.js';
import { SecurityHeadersMiddleware } from './core/common/middlewares/security-headers.middleware.js';
import { StringCookiesMiddleware } from './core/common/middlewares/string-cookies.middleware.js';
import { CorePersistenceLifecycle } from './core/common/persistence/core-persistence.lifecycle.js';
import { CorePersistenceModule } from './core/common/persistence/core-persistence.module.js';
import {
  assertDataSourcesSupported,
  DataSourceConfigError,
  hasSqlSource,
  usesMongoDb,
  resolveDataSources,
} from './core/common/persistence/data-source.config.js';
import { DataSourceRuntime } from './core/common/persistence/data-source.runtime.js';
import { requireMongoPackages } from './core/common/persistence/mongo/mongo-packages.js';
import { NoMongoConnectionModule } from './core/common/persistence/mongo/no-mongo-connection.module.js';
import { setPersistenceRuntime } from './core/common/persistence/persistence-runtime.registry.js';
import { MapAndValidatePipe } from './core/common/pipes/map-and-validate.pipe.js';
import { ComplexityPlugin } from './core/common/plugins/complexity.plugin.js';
import { mongooseIdPlugin } from './core/common/plugins/mongoose-id.plugin.js';
import { mongooseAuditFieldsPlugin } from './core/common/plugins/mongoose-audit-fields.plugin.js';
import { mongoosePasswordPlugin } from './core/common/plugins/mongoose-password.plugin.js';
import { mongooseRoleGuardPlugin } from './core/common/plugins/mongoose-role-guard.plugin.js';
import { mongooseSystemRolePlugin } from './core/common/plugins/mongoose-system-role.plugin.js';
import { mongooseTenantPlugin } from './core/common/plugins/mongoose-tenant.plugin.js';
import { ConfigService } from './core/common/services/config.service.js';
import { CoreBodyParserInitializer } from './core/common/services/core-body-parser.initializer.js';
import { CoreCronJobsInitializer } from './core/common/services/core-cron-jobs.initializer.js';
import { CoreRedisService } from './core/common/services/core-redis.service.js';
import { CoreS3Service } from './core/common/services/core-s3.service.js';
import { CoreRouteRolesAuditInitializer } from './core/common/services/core-route-roles-audit.initializer.js';
import { CoreSmtpCheckService } from './core/common/services/core-smtp-check.service.js';
import { CoreTrustProxyInitializer } from './core/common/services/core-trust-proxy.initializer.js';
import { EmailService } from './core/common/services/email.service.js';
import { MailjetService } from './core/common/services/mailjet.service.js';
import { ModelDocService } from './core/common/services/model-doc.service.js';
import { TemplateService } from './core/common/services/template.service.js';
import { CoreAiModule } from './core/modules/ai/core-ai.module.js';
import { CoreAuditLogModule } from './core/modules/audit-log/core-audit-log.module.js';
import { isLegacyJwt } from './core/modules/better-auth/core-better-auth-token.helper.js';
import { NoAuthRolesModule } from './core/modules/better-auth/no-auth-roles.module.js';
import { CoreBetterAuthUserMapper } from './core/modules/better-auth/core-better-auth-user.mapper.js';
import {
  betterAuthRotationSecret,
  normalizeBetterAuthSecrets,
} from './core/modules/better-auth/core-better-auth-signing-secret.helper.js';
import { CoreBetterAuthModule } from './core/modules/better-auth/core-better-auth.module.js';
import { CoreBetterAuthService } from './core/modules/better-auth/core-better-auth.service.js';
import { ErrorCodeModule } from './core/modules/error-code/error-code.module.js';
import { CoreFileAccessAuditInitializer } from './core/modules/file/core-file-access-audit.initializer.js';
import { FILE_METADATA_MODELS } from './core/modules/file/file-metadata.models.js';
import { applyFileRoles, warnOnPresignedDownloadsWithRestrictedRoles } from './core/modules/file/file-roles.helper.js';
import { CoreHealthCheckModule } from './core/modules/health-check/core-health-check.module.js';
import { CoreHubModule } from './core/modules/hub/core-hub.module.js';
import { isHubEnabled, isHubQueriesEnabled } from './core/modules/hub/hub-config.helper.js';
import { CoreDownloadTicketModule } from './core/modules/download-ticket/core-download-ticket.module.js';
import { CoreMailOutboxModule } from './core/modules/mail-outbox/core-mail-outbox.module.js';
import { CorePermissionsModule } from './core/modules/permissions/core-permissions.module.js';
import { CoreSystemSetupModule } from './core/modules/system-setup/core-system-setup.module.js';
import { CoreApiTokenModule } from './core/modules/api-token/core-api-token.module.js';
import { CoreSyncModule } from './core/modules/sync/core-sync.module.js';
import { CoreTenantModule } from './core/modules/tenant/core-tenant.module.js';
import { resolveThrottlerConfig } from './core/modules/throttler/core-throttler.config.js';
import { CoreThrottlerModule } from './core/modules/throttler/core-throttler.module.js';

/** Configuration warnings of `forRoot()`, through Nest's logger so log levels and a project's logger apply. */
const coreModuleLogger = new Logger('CoreModule');

/**
 * Core module (dynamic)
 *
 * Which includes the following standard modules and services:
 * - MongooseModule
 * - GraphQL
 * - ConfigService
 *
 * and sets the following services as globals:
 * - ConfigService
 * - EmailService
 * - TemplateService
 */
@Global()
@Module({})
export class CoreModule implements NestModule {
  private static graphQlEnabled = true;

  /**
   * Integrate middleware, e.g. GraphQL upload handing for express
   */
  configure(consumer: MiddlewareConsumer) {
    // RequestContext middleware must run for all routes to provide AsyncLocalStorage context
    consumer.apply(RequestContextMiddleware).forRoutes('*');

    // No non-string values in the parsed cookies (cookie-parser turns `j:{...}` into an object, the shape of a MongoDB
    // operator — DEV-4138 / DEV-4144). Before every other middleware and every guard, so none of them sees one.
    consumer.apply(StringCookiesMiddleware).forRoutes('*');

    // Security headers on EVERY response, guards' rejections included. Middleware rather than an
    // interceptor for exactly that reason: an interceptor never runs for a request a guard turns
    // away, and those are the ones an attacker generates most of. The middleware itself decides
    // whether it is enabled — keeping the policy in one file rather than splitting it between a
    // config read here and the values there.
    consumer.apply(SecurityHeadersMiddleware).forRoutes('*');
    if (CoreModule.graphQlEnabled) {
      // The framework's processRequest, never graphql-upload's default: the default (graphql-upload < 18.0.2) lets
      // one anonymous multipart request crash the process (GHSA-5vm7-vc2x-p3w2) and leaks temporary files on
      // duplicate file fields (GHSA-qwwm-252j-9whw). This middleware runs before any authentication.
      consumer.apply(graphqlUploadExpress({ processRequest: processGraphQlUploadRequest })).forRoutes('graphql');
    }
  }

  /**
   * Convert array with key value entries to header object
   * e.g. ['Sec-WebSocket-Version', '13', 'Sec-WebSocket-Key', 'Yu4Lewa60jLk41YXcVrw0w==']
   * => {
   *   'Sec-WebSocket-Version': '13',
   *   'Sec-WebSocket-Key': 'Yu4Lewa60jLk41YXcVrw0w==',
   * }
   */
  static getHeaderFromArray(array): Record<string, string> {
    const result: Record<string, string> = {};
    if (!array.length) {
      return result;
    }
    for (let i = 0; i < array.length; i += 2) {
      const key = array[i];
      result[key] = array[i + 1];
    }
    return result;
  }

  /**
   * Dynamic module initialization
   *
   * @see https://docs.nestjs.com/modules#dynamic-modules
   *
   * ## Signatures
   *
   * ### IAM-Only Signature (Recommended for new projects)
   *
   * ```typescript
   * CoreModule.forRoot(envConfig)
   *
   * // With module overrides (custom controllers/resolvers/services)
   * CoreModule.forRoot(envConfig, {
   *   errorCode: { controller: ErrorCodeController, service: ErrorCodeService },
   *   betterAuth: { resolver: BetterAuthResolver },
   * })
   * ```
   *
   * Use this for new projects that only use BetterAuth (IAM) for authentication.
   * GraphQL Subscription authentication uses BetterAuth JWT tokens.
   *
   * **Requirements:**
   * - Configure `betterAuth` in your config (enabled by default)
   * - Create CoreBetterAuthModule, Resolver, and Controller in your project
   * - Inject CoreBetterAuthUserMapper in UserService
   *
   * ### Legacy + IAM Signature (For existing projects)
   *
   * ```typescript
   * CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(envConfig.jwt), envConfig)
   *
   * // With module overrides
   * CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(envConfig.jwt), envConfig, {
   *   errorCode: { controller: ErrorCodeController, service: ErrorCodeService },
   * })
   * ```
   *
   * Use this for existing projects that need Legacy Auth for backwards compatibility.
   * Both Legacy Auth and BetterAuth (IAM) can run in parallel.
   *
   * ## Migration Path
   *
   * 1. **Existing projects**: Use the 3-parameter signature, run Legacy + IAM in parallel
   * 2. **Monitor**: Use `betterAuthMigrationStatus` query to track user migration
   * 3. **Disable Legacy**: Set `auth.legacyEndpoints.enabled: false` after all users migrated
   * 4. **New projects**: Use the single-parameter signature with IAM only
   *
   * @see https://github.com/lenneTech/nest-server/blob/develop/.claude/rules/module-deprecation.md
   */
  static forRoot(options: Partial<IServerOptions>, overrides?: ICoreModuleOverrides): DynamicModule;
  /**
   * @deprecated Use the single-parameter signature `CoreModule.forRoot(envConfig)` for new projects.
   * This 3-parameter signature is for existing projects during migration to IAM.
   */
  static forRoot(
    AuthService: any,
    AuthModule: any,
    options: Partial<IServerOptions>,
    overrides?: ICoreModuleOverrides,
  ): DynamicModule;
  static forRoot(
    authServiceOrOptions: any,
    authModuleOrUndefined?: any,
    optionsOrUndefined?: Partial<IServerOptions>,
    overridesOrUndefined?: ICoreModuleOverrides,
  ): DynamicModule {
    // Detect which signature was used:
    // IAM-only: forRoot(config, overrides?) — first arg is a plain object (config)
    // Legacy:   forRoot(AuthService, AuthModule, config, overrides?) — first arg is a class (function)
    const isIamOnlyMode = typeof authServiceOrOptions !== 'function';
    const AuthService = isIamOnlyMode ? null : authServiceOrOptions;
    const AuthModule = isIamOnlyMode ? null : authModuleOrUndefined;
    const options: Partial<IServerOptions> = isIamOnlyMode ? authServiceOrOptions : optionsOrUndefined;
    // For IAM-only mode: overrides is the 2nd param; for legacy mode: it's the 4th param.
    // The cast is safe: the public overloads guarantee the 2nd arg is ICoreModuleOverrides | undefined
    // in IAM-only mode (typeof first arg !== 'function'), never a DynamicModule (AuthModule).
    const overrides: ICoreModuleOverrides | undefined = isIamOnlyMode
      ? (authModuleOrUndefined as ICoreModuleOverrides | undefined)
      : overridesOrUndefined;

    // Guard against unsafe cookie configuration in production/staging.
    // Throws if `cookies.exposeTokenInBody: true` is set in a production-like environment.
    assertCookiesProductionSafe(options?.cookies, options?.env);

    // Process CORS config (unified across GraphQL, REST, and BetterAuth).
    // When CORS is explicitly disabled, pass `false` to Apollo — not `{}`.
    // Apollo treats `cors: {}` as "open CORS with no credentials" (via Express cors() defaults),
    // so we must distinguish the "disabled" case from the "no origins configured" case.
    const cors: false | object = isCorsDisabled(options?.cors) ? false : buildCorsConfig(options);

    // Determine if GraphQL is enabled (false means explicitly disabled)
    const isGraphQlEnabled = options.graphQl !== false;
    CoreModule.graphQlEnabled = isGraphQlEnabled;

    // Check if autoRegister: false for IAM-only mode (project imports its own BetterAuth module)
    const rawBetterAuth = options?.betterAuth;
    const isAutoRegisterDisabledEarly = typeof rawBetterAuth === 'object' && rawBetterAuth?.autoRegister === false;
    // Better-Auth switched off: nobody provides CoreBetterAuthService, so a driver factory that injects it cannot be
    // resolved and the application would not start
    const isBetterAuthDisabledEarly =
      rawBetterAuth === false || (typeof rawBetterAuth === 'object' && rawBetterAuth?.enabled === false);

    // Build GraphQL driver configuration based on auth mode (only if GraphQL is enabled)
    let graphQlDriverConfig = {};
    if (isGraphQlEnabled) {
      graphQlDriverConfig = isIamOnlyMode
        ? isAutoRegisterDisabledEarly || isBetterAuthDisabledEarly
          ? this.buildLazyIamGraphQlDriver(cors, options)
          : this.buildIamOnlyGraphQlDriver(cors, options)
        : this.buildLegacyGraphQlDriver(AuthService, AuthModule, cors, options);
    }

    const config: IServerOptions = merge(
      {
        env: defaultEnvironment(),
        ...(isGraphQlEnabled
          ? {
              graphQl: {
                driver: graphQlDriverConfig,
                enableSubscriptionAuth: true,
              },
            }
          : {}),
        mongoose: {
          options: {
            connectionFactory: (connection) => {
              connection.plugin(mongooseIdPlugin);
              return connection;
            },
          },
          uri: process.env.NSC__MONGOOSE__URI || 'mongodb://localhost/nest-server-default',
        },
        port: Number(process.env.PORT) || 3000,
      } as IServerOptions,
      options,
    );

    // Resolve where models are stored, and refuse what this version cannot wire before anything connects.
    // `explicitMongoose` separates a project's own mongoose config from the fallback URI merged in above.
    const dataSources = resolveDataSources({
      database: options?.database,
      explicitMongoose: !!options?.mongoose,
      mongooseUri: config.mongoose?.uri,
    });
    assertDataSourcesSupported(dataSources);
    // A MongoDB default source set through `database` is the database Mongoose connects to. Without this the
    // URL passed the guard and the connection still used the fallback URI — another database, silently.
    const defaultSource = dataSources.defaultSource ? dataSources.sources[dataSources.defaultSource] : undefined;
    if (defaultSource?.driver === 'mongodb') {
      config.mongoose.uri = defaultSource.url;
    }
    // A SQL source routes the models registered with CorePersistenceModule.forFeature() to it; without one, nothing
    // is installed and every model keeps its Mongoose store
    const sqlSources = hasSqlSource(dataSources);
    setPersistenceRuntime(sqlSources ? new DataSourceRuntime(dataSources) : undefined);

    // Wrap connectionFactory to add security plugins (password hashing, role guard)
    const originalConnectionFactory = config.mongoose?.options?.connectionFactory;
    config.mongoose.options = config.mongoose.options || {};
    config.mongoose.options.connectionFactory = (connection, name) => {
      // Run original factory first (includes mongooseIdPlugin from defaults)
      if (originalConnectionFactory) {
        connection = originalConnectionFactory(connection, name);
      }
      // Add password hashing plugin (enabled by default, opt-out via config)
      if (config.security?.mongoosePasswordPlugin !== false) {
        connection.plugin(mongoosePasswordPlugin);
      }
      // Add role guard plugin (enabled by default, opt-out via config)
      if (config.security?.mongooseRoleGuardPlugin !== false) {
        connection.plugin(mongooseRoleGuardPlugin);
      }
      // Refuse to store system roles (s_*) in a roles array. Deliberately NOT configurable and
      // registered independently of the role guard above: that one decides WHO may change roles
      // (and can be switched off), this one decides WHICH values may exist at all. A stored
      // 's_self' satisfies every S_SELF check on arbitrary users, so there is no configuration
      // under which writing one is legitimate.
      connection.plugin(mongooseSystemRolePlugin);
      // Add audit fields plugin (enabled by default, opt-out via config)
      if (config.security?.mongooseAuditFieldsPlugin !== false) {
        connection.plugin(mongooseAuditFieldsPlugin);
      }
      // Add tenant isolation plugin (opt-in via multiTenancy config)
      if (config.multiTenancy && config.multiTenancy.enabled !== false) {
        connection.plugin(mongooseTenantPlugin);
      }
      return connection;
    };

    // Apply the configured roles to the core file endpoints.
    //
    // The file module ships abstract classes only — there is no CoreFileModule
    // with its own forRoot() — so this is the one place that runs early enough
    // to rewrite the role metadata before Nest builds its route table.
    // Consumers that OVERRIDE a member re-declare the metadata on their own
    // function and opt out of this; see applyFileRoles() for why.
    applyFileRoles(config.file);

    // Presigned downloads hand out a bearer URL that ignores roles after it is issued, so pairing
    // them with a restricted downloadRoles is usually an oversight. Warn rather than fail — the
    // combination has legitimate uses, it just should not be reached by accident.
    warnOnPresignedDownloadsWithRestrictedRoles(config.s3, config.file);

    // Rate limit for a project's routes (`throttler`, presence implies enabled). Resolved here so an explicit storage that
    // cannot work stops the boot before anything connects.
    const throttlerConfig = resolveThrottlerConfig(config);

    // Refuse a deployment whose secrets protect nothing: public defaults, too short, or one value for two purposes
    const betterAuthOptions = typeof config.betterAuth === 'object' ? config.betterAuth : undefined;
    const secretWarning = assertDeploymentSecrets(
      config,
      betterAuthRotationSecret(
        betterAuthOptions?.options?.secrets ?? normalizeBetterAuthSecrets(betterAuthOptions?.secrets),
      ) ||
        (betterAuthOptions?.options?.secret as string | undefined) ||
        betterAuthOptions?.secret,
      process.env,
      !isIamOnlyMode,
    );
    if (secretWarning) {
      coreModuleLogger.warn(secretWarning);
    }
    if (config.security?.filterFieldRestrictions === false) {
      coreModuleLogger.warn(
        'SECURITY WARNING: security.filterFieldRestrictions is false, so clients can filter and sort by fields they may ' +
          'not read and find out their values that way. Remove the setting (default: true).',
      );
    }
    // Errors nobody handled are logged without credentials and personal data
    installErrorLogMasking(config.security?.maskErrorLogs !== false);
    if (config.security?.maskErrorLogs === false) {
      coreModuleLogger.warn(
        'SECURITY WARNING: security.maskErrorLogs is false, so errors are logged with the values they quote: ' +
          'credentials, e-mail addresses, stored data. Remove the setting (default: true).',
      );
    }
    const jwtConfig = config.jwt;
    if (!isDeployedEnv(config.env) && jwtConfig?.secret && jwtConfig.refresh?.secret === jwtConfig.secret) {
      coreModuleLogger.warn('JWT secret and refresh secret are equal: a deployment refuses to start with them.');
    }

    // Set providers
    const providers: any[] = [
      // The ConfigService provides access to the current configuration of the module
      {
        provide: ConfigService,
        useValue: new ConfigService(config),
      },

      // Core Services
      // Applies `bodyParser` limits and answers a body-parser 413 with an error code. Swaps the
      // parser layers NestJS registered in place, during module init — see the initializer.
      CoreBodyParserInitializer,
      CoreCronJobsInitializer,
      // Audits the file endpoints the project actually REGISTERED. applyFileRoles() above can only
      // reach the base-class members; a subclass that re-declares one keeps its own @Roles() and the
      // configuration never reaches that route. Only a bootstrap-time look at the registered class
      // can tell those apart — see the initializer.
      CoreFileAccessAuditInitializer,
      CoreRedisService,
      // Reports routes whose roles are decided differently than they read (security.routeRoles): a handler narrower
      // than its class, @Restricted() standing in for a missing @Roles(). Only reports — see the initializer.
      CoreRouteRolesAuditInitializer,
      CoreS3Service,
      // Signs in to the mail server once a day and writes one line about it, only where email.smtpCheck switches it on
      { provide: CoreSmtpCheckService, useClass: overrides?.smtpCheck?.service ?? CoreSmtpCheckService },
      CoreTrustProxyInitializer,
      EmailService,
      TemplateService,
      MailjetService,
    ];
    if (sqlSources) {
      providers.push(CorePersistenceLifecycle);
    }

    // Add ComplexityPlugin only if not in Vitest (Vitest has dual GraphQL loading issue) and GraphQL is enabled
    if (!process.env.VITEST && isGraphQlEnabled) {
      providers.push(ComplexityPlugin);
    }

    if (config.security?.checkResponseInterceptor ?? true) {
      // Check restrictions for output (models and output objects)
      providers.push({
        provide: APP_INTERCEPTOR,
        useClass: CheckResponseInterceptor,
      });
    }

    if (config.security?.checkSecurityInterceptor ?? true) {
      // Process securityCheck() methode of Object before response
      providers.push({
        provide: APP_INTERCEPTOR,
        useClass: CheckSecurityInterceptor,
      });
    }

    if (config.security?.mapAndValidatePipe ?? true) {
      // [Global] Map plain objects to meta-type and validate
      providers.push({
        provide: APP_PIPE,
        useClass: MapAndValidatePipe,
      });
    }

    // TranslateResponseInterceptor: Applies _translations based on Accept-Language header
    // Registered after security interceptors → runs before them on response
    // Translation happens before security checks strip restricted fields
    if (config.security?.translateResponseInterceptor !== false) {
      providers.push({
        provide: APP_INTERCEPTOR,
        useClass: TranslateResponseInterceptor,
      });
    }

    // ResponseModelInterceptor: Auto-converts plain objects to model instances
    // Registered last → runs first on response (NestJS reverse order for interceptors)
    // This ensures plain objects get securityCheck() and @Restricted metadata before other interceptors check them
    if (config.security?.responseModelInterceptor !== false) {
      providers.push({
        provide: APP_INTERCEPTOR,
        useClass: ResponseModelInterceptor,
      });
    }

    // DatabaseUnavailableFilter (12.16.0): an error that means the database was briefly unreachable answers 503 instead
    // of 500, wherever it was thrown (middleware, guard, handler). It claims only such errors, so every other error
    // reaches the filters it reached before.
    if (config.security?.databaseUnavailableFilter !== false) {
      providers.push({
        provide: APP_FILTER,
        useClass: DatabaseUnavailableFilter,
      });
    }

    // MongooseCastErrorFilter: a malformed id from the request answers 404 (route parameter) or 400
    // (query/body) instead of escaping every @Catch(HttpException) filter as a 500. A cast failure on a
    // value the request does not contain stays a 500. Registered here rather than in main.ts so that
    // test setups built with Test.createTestingModule() get it too.
    if (config.security?.mongooseCastErrorFilter !== false) {
      providers.push({
        provide: APP_FILTER,
        useClass: MongooseCastErrorFilter,
      });
    }

    if (config.mongoose?.modelDocumentation) {
      providers.push(ModelDocService);
    }

    // MongoDB is connected only where a source uses it — the `mongoose` configuration, or `database` naming MongoDB (or
    // absent, which keeps today's single MongoDB). A project on PostgreSQL alone connects to no MongoDB and needs none
    // of its libraries (optional peers since 12.1.0); configured without them, the boot fails with what to install.
    const mongoPackages = usesMongoDb(dataSources)
      ? requireMongoPackages('The MongoDB data source (the `mongoose` configuration, or `database` naming MongoDB)')
      : undefined;

    // Set strict query to false by default
    // See: https://github.com/Automattic/mongoose/issues/10763
    // and: https://mongoosejs.com/docs/guide.html#strictQuery
    mongoPackages?.mongoose.set('strictQuery', config.mongoose.strictQuery || false);

    // Opt the MongoDB driver into command monitoring only when the Hub query profiler is enabled
    // (zero cost otherwise). An explicit `monitorCommands: false` by the consumer wins — the profiler
    // then warns once and stays inert.
    if (isHubQueriesEnabled(config.hub)) {
      config.mongoose.options = config.mongoose.options || {};
      if ((config.mongoose.options as { monitorCommands?: boolean }).monitorCommands === undefined) {
        (config.mongoose.options as { monitorCommands?: boolean }).monitorCommands = true;
      }
    }

    // DiscoveryModule: CoreFileAccessAuditInitializer needs the registered controller/resolver
    // classes, which only exist once Nest has built its route table.
    const imports: any[] = [
      DiscoveryModule,
      mongoPackages
        ? mongoPackages.nestMongoose.MongooseModule.forRoot(config.mongoose.uri, config.mongoose.options)
        : NoMongoConnectionModule,
      // The metadata of S3 and filesystem files, routed like every model: on a SQL default source it lives in tables
      CorePersistenceModule.forFeature(FILE_METADATA_MODELS),
    ];

    // The rate limit guard comes FIRST: global guards run in the order their modules are registered, and an over-limit
    // client must be refused before authentication runs (also on a route that would answer it with 401)
    if (throttlerConfig) {
      imports.unshift(CoreThrottlerModule.forRoot({ config: throttlerConfig, guard: overrides?.throttler?.guard }));
    }

    if (isGraphQlEnabled && config.graphQl) {
      imports.push(
        GraphQLModule.forRootAsync<ApolloDriverConfig>(
          Object.assign({ driver: ApolloDriver }, config.graphQl.driver, config.graphQl.options),
        ),
      );
    }

    // Add ErrorCodeModule based on configuration
    // autoRegister defaults to true (backward compatible)
    const errorCodeConfig = config.errorCode;
    const isErrorCodeAutoRegister = errorCodeConfig?.autoRegister !== false;

    if (!isErrorCodeAutoRegister && (overrides?.errorCode?.controller || overrides?.errorCode?.service)) {
      coreModuleLogger.warn(
        'CoreModule: errorCode overrides are ignored because errorCode.autoRegister is false. ' +
          'Either remove autoRegister: false or pass controller/service to your own ErrorCodeModule.forRoot() call.',
      );
    }

    if (isErrorCodeAutoRegister) {
      // Always use forRoot() - it registers the controller and handles configuration
      // Overrides take precedence over config for controller/service
      imports.push(
        ErrorCodeModule.forRoot({
          additionalErrorRegistry: errorCodeConfig?.additionalErrorRegistry,
          controller: overrides?.errorCode?.controller,
          service: overrides?.errorCode?.service,
        }),
      );
    }

    // Presence implies enabled; `enabled: false` keeps the configured checks without the endpoints.
    if (config.healthCheck && config.healthCheck.enabled !== false) {
      // forRoot() adds the readiness endpoint (`healthCheck.readiness`) and a project's service; without either the
      // module is what it was (12.11.0)
      imports.push(
        CoreHealthCheckModule.forRoot({
          readiness: config.healthCheck.readiness,
          readinessController: overrides?.healthCheck?.readinessController,
          service: overrides?.healthCheck?.service,
        }),
      );
    }

    // Permissions report (development tool)
    const permissionsConfig = config.permissions;
    const permissionsEnabled =
      permissionsConfig === true || (typeof permissionsConfig === 'object' && permissionsConfig.enabled !== false);
    if (permissionsEnabled) {
      imports.push(CorePermissionsModule.forRoot(permissionsConfig));
    }

    // Hub admin area (operator cockpit). Presence implies enabled — but NEVER implicitly:
    // it must be switched on per environment. Overrides pass project subclasses through.
    if (isHubEnabled(config.hub)) {
      const permissionsPath =
        permissionsEnabled && typeof permissionsConfig === 'object' && permissionsConfig.path
          ? permissionsConfig.path
          : permissionsEnabled
            ? 'permissions'
            : undefined;
      imports.push(
        CoreHubModule.forRoot({
          actionsController: overrides?.hub?.actionsController,
          actionsService: overrides?.hub?.actionsService,
          config: config.hub,
          controller: overrides?.hub?.controller,
          ctx: {
            env: config.env,
            graphQlEnabled: isGraphQlEnabled,
            permissionsPath,
            version: config.version ?? 'unknown',
          },
          htmlService: overrides?.hub?.htmlService,
          service: overrides?.hub?.service,
        }),
      );
    }

    // Add CoreBetterAuthModule based on mode
    // IAM-only mode: BetterAuth is enabled by default (it's the only auth option)
    // Legacy mode: Only register if autoRegister is explicitly true
    // betterAuth can be: boolean | IBetterAuth | undefined
    const betterAuthConfig = config.betterAuth;

    // Determine if BetterAuth is explicitly disabled
    // In IAM-only mode: enabled by default (undefined = true), only false or { enabled: false } disables
    // In Legacy mode: disabled by default (undefined = false), must be explicitly enabled
    const isExplicitlyDisabled =
      betterAuthConfig === false || (typeof betterAuthConfig === 'object' && betterAuthConfig?.enabled === false);
    const isExplicitlyEnabled =
      betterAuthConfig === true || (typeof betterAuthConfig === 'object' && betterAuthConfig?.enabled !== false);

    // IAM-only mode: enabled unless explicitly disabled
    // Legacy mode: enabled only if explicitly enabled
    const isBetterAuthEnabled = isIamOnlyMode ? !isExplicitlyDisabled : isExplicitlyEnabled;
    // Better-Auth keeps its users in a database; `database: false` has none to give it
    if (dataSources.disabled && isBetterAuthEnabled) {
      throw new DataSourceConfigError(
        '`database: false` runs without a database, and Better-Auth keeps its users in one — set `betterAuth: false` ' +
          'or configure a data source',
      );
    }

    const isAutoRegister = typeof betterAuthConfig === 'object' && betterAuthConfig?.autoRegister === true;
    // autoRegister: false means the project imports its own BetterAuthModule separately
    const isAutoRegisterDisabled = typeof betterAuthConfig === 'object' && betterAuthConfig?.autoRegister === false;

    // Extract custom controller/resolver: overrides take precedence over config fields
    const configController = typeof betterAuthConfig === 'object' ? betterAuthConfig?.controller : undefined;
    const configResolver = typeof betterAuthConfig === 'object' ? betterAuthConfig?.resolver : undefined;

    if (isAutoRegisterDisabled && (overrides?.betterAuth?.controller || overrides?.betterAuth?.resolver)) {
      coreModuleLogger.warn(
        'CoreModule: betterAuth overrides are ignored because betterAuth.autoRegister is false. ' +
          'Either remove autoRegister: false or pass controller/resolver to your own BetterAuthModule.forRoot() call.',
      );
    }

    if (isBetterAuthEnabled) {
      if ((isIamOnlyMode && !isAutoRegisterDisabled) || isAutoRegister) {
        imports.push(
          CoreBetterAuthModule.forRoot({
            config: betterAuthConfig === true ? {} : betterAuthConfig || {},
            // Overrides take precedence over config fields (backward compatible)
            controller: overrides?.betterAuth?.controller || configController,
            // Pass JWT secrets for backwards compatibility fallback
            fallbackSecrets: [config.jwt?.secret, config.jwt?.refresh?.secret],
            // In IAM-only mode, register RolesGuard globally to enforce @Roles() decorators
            // In Legacy mode (autoRegister), RolesGuard is already registered via CoreAuthModule
            registerRolesGuardGlobally: isIamOnlyMode,
            // Overrides take precedence over config fields (backward compatible)
            resolver: overrides?.betterAuth?.resolver || configResolver,
            // Pass server-level URLs for Passkey auto-detection
            // When env: 'local', defaults are: baseUrl=localhost:3000, appUrl=localhost:3001
            serverAppUrl: config.appUrl,
            serverBaseUrl: config.baseUrl,
            // Pass server-level CORS config so BetterAuth trustedOrigins aligns
            serverCorsConfig: config.cors,
            serverEnv: config.env,
          }),
        );
      }
    }

    // SECURITY: the roles guard comes with Better-Auth or the legacy Auth module. Without both, @Roles() is enforced by a
    // guard that refuses every caller the project did not authenticate itself (12.21.0; before, such routes were public).
    // Only an explicit `false` switches it off, and the boot then warns with the routes that are public.
    const isRolesGuardWithoutAuthEnabled = config.security?.rolesGuardWithoutAuth !== false;
    if (isIamOnlyMode && !isBetterAuthEnabled) {
      imports.push(NoAuthRolesModule.forRoot({ guardEnabled: isRolesGuardWithoutAuthEnabled }));
    }

    // SECURITY: the Hub's ADMIN gate is enforced by the app-wide roles guard, which is registered by
    // BetterAuth (IAM mode) or the legacy Auth module. When the Hub is enabled and gated but NEITHER is
    // active and `security.rolesGuardWithoutAuth` is off, nothing enforces its @Roles(ADMIN) metadata — the whole
    // cockpit, INCLUDING destructive migration/file-delete/cron actions, would be reachable unauthenticated, silently. A project may
    // still register its own APP_GUARD, so this is a loud warning rather than a hard error.
    if (isHubEnabled(config.hub)) {
      const hubIsGated = !(typeof config.hub === 'object' && config.hub.roles === false);
      const noBuiltInRolesGuard = isIamOnlyMode && !isBetterAuthEnabled && !isRolesGuardWithoutAuthEnabled;
      if (hubIsGated && noBuiltInRolesGuard) {
        coreModuleLogger.warn(
          'SECURITY WARNING: the Hub is enabled and ADMIN-gated, but security.rolesGuardWithoutAuth is false and neither BetterAuth (IAM) nor the legacy ' +
            'Auth module is active — so no built-in guard enforces its @Roles(ADMIN) metadata. Unless you ' +
            'have registered your own APP_GUARD that reads @Roles, the Hub (including its destructive ' +
            'migration/file-delete/cron actions) is reachable UNAUTHENTICATED. Enable an auth module or ' +
            'register a roles guard.',
        );
      }
    }

    // Add CoreSystemSetupModule when BetterAuth is active
    // Enabled by default - disable explicitly via systemSetup: { enabled: false }
    if (isBetterAuthEnabled && config.systemSetup?.enabled !== false) {
      imports.push(CoreSystemSetupModule);
    }

    // Add CoreAiModule when an `ai` config block is present (presence implies enabled)
    const aiConfig = config.ai;
    const isAiEnabled =
      aiConfig === true || (typeof aiConfig === 'object' && aiConfig !== null && aiConfig.enabled !== false);
    if (isAiEnabled) {
      const aiObj = typeof aiConfig === 'object' && aiConfig !== null ? aiConfig : undefined;
      const mcpEnabled =
        aiObj?.mcp === true || (typeof aiObj?.mcp === 'object' && aiObj.mcp !== null && aiObj.mcp.enabled !== false);
      const mcpPath = typeof aiObj?.mcp === 'object' && aiObj.mcp !== null ? aiObj.mcp.path : undefined;
      imports.push(CoreAiModule.forRoot({ ...overrides?.ai, mcpEnabled, mcpPath }));
    }

    // Add CoreTenantModule when multiTenancy is configured (presence implies enabled)
    if (config.multiTenancy && config.multiTenancy.enabled !== false) {
      // Auto-add TenantMember to excludeSchemas (membership is tenant-spanning)
      const membershipModelName = config.multiTenancy.membershipModel ?? 'TenantMember';
      if (!config.multiTenancy.excludeSchemas) {
        config.multiTenancy.excludeSchemas = [];
      }
      if (!config.multiTenancy.excludeSchemas.includes(membershipModelName)) {
        config.multiTenancy.excludeSchemas.push(membershipModelName);
      }

      imports.push(CoreTenantModule.forRoot({ modelName: membershipModelName }));
    }

    // Add CoreApiTokenModule when apiTokens is configured (boolean shorthand, presence implies enabled).
    // Independent of multiTenancy: user tokens work without it; tenant tokens and tenant restrictions
    // switch on by themselves when CoreTenantModule is registered as well.
    const apiTokensConfig = config.apiTokens;
    if (
      apiTokensConfig === true ||
      (typeof apiTokensConfig === 'object' && apiTokensConfig !== null && apiTokensConfig.enabled !== false)
    ) {
      imports.push(CoreApiTokenModule.forRoot({ ...overrides?.apiToken }));
    }

    // Add CoreSyncModule when sync is configured (boolean shorthand, presence implies enabled). Without it nothing of
    // offline sync is registered: no route, no infrastructure model, no listener on the write paths.
    const syncConfig = config.sync;
    if (
      syncConfig === true ||
      (typeof syncConfig === 'object' && syncConfig !== null && syncConfig.enabled !== false)
    ) {
      imports.push(
        CoreSyncModule.forRoot({
          ...overrides?.sync,
          // The subscription needs GraphQL, and is switched off with its channel or with all hints
          graphQlHints:
            config.graphQl !== false &&
            !(
              typeof syncConfig === 'object' &&
              (syncConfig.hints === false ||
                (typeof syncConfig.hints === 'object' &&
                  (syncConfig.hints.graphql === false || syncConfig.hints.enabled === false)))
            ),
          path: typeof syncConfig === 'object' ? syncConfig.path : undefined,
        }),
      );
    }

    // Add CoreAuditLogModule when auditLog is configured (boolean shorthand, presence implies enabled). Without it there
    // is no model, no route and no listener CrudService reports its writes to.
    const auditLogConfig = config.auditLog;
    if (
      auditLogConfig === true ||
      (typeof auditLogConfig === 'object' && auditLogConfig !== null && auditLogConfig.enabled !== false)
    ) {
      imports.push(
        CoreAuditLogModule.forRoot({
          ...overrides?.auditLog,
          path: typeof auditLogConfig === 'object' ? auditLogConfig.path : undefined,
          roles: typeof auditLogConfig === 'object' ? auditLogConfig.roles : undefined,
        }),
      );
    }

    // Add CoreMailOutboxModule when mailOutbox is configured (boolean shorthand, presence implies enabled). Without it
    // EmailService sends directly, as before.
    const mailOutboxConfig = config.mailOutbox;
    if (
      mailOutboxConfig === true ||
      (typeof mailOutboxConfig === 'object' && mailOutboxConfig !== null && mailOutboxConfig.enabled !== false)
    ) {
      imports.push(
        CoreMailOutboxModule.forRoot({
          ...overrides?.mailOutbox,
          path: typeof mailOutboxConfig === 'object' ? mailOutboxConfig.path : undefined,
          roles: typeof mailOutboxConfig === 'object' ? mailOutboxConfig.roles : undefined,
        }),
      );
    }

    // Add CoreDownloadTicketModule when downloadTickets is configured (boolean shorthand, presence implies enabled).
    // Without it there is no model, no table and no redeem route.
    const downloadTicketsConfig = config.downloadTickets;
    if (
      downloadTicketsConfig === true ||
      (typeof downloadTicketsConfig === 'object' &&
        downloadTicketsConfig !== null &&
        downloadTicketsConfig.enabled !== false)
    ) {
      imports.push(
        CoreDownloadTicketModule.forRoot({
          ...overrides?.downloadTickets,
          path: typeof downloadTicketsConfig === 'object' ? downloadTicketsConfig.path : undefined,
        }),
      );
    }

    // Set exports
    const exports: any[] = [
      ConfigService,
      CoreRedisService,
      CoreS3Service,
      CoreSmtpCheckService,
      EmailService,
      TemplateService,
      MailjetService,
    ];
    if (!process.env.VITEST && isGraphQlEnabled) {
      exports.push(ComplexityPlugin);
    }

    // Return dynamic module
    return {
      exports,
      imports,
      module: CoreModule,
      providers,
    };
  }

  // =============================================================================
  // GraphQL Driver Configuration Helpers
  // =============================================================================

  /**
   * Build GraphQL driver configuration for IAM-only mode
   *
   * Uses CoreBetterAuthService for subscription authentication via JWT tokens.
   * This is the recommended mode for new projects.
   */
  private static buildIamOnlyGraphQlDriver(cors: false | object, options: Partial<IServerOptions>) {
    // This method is only called when graphQl !== false, extract config with type narrowing
    const graphQlOpts = typeof options?.graphQl === 'object' ? options.graphQl : undefined;
    return {
      // No `imports: [CoreBetterAuthModule]`: the module is @Global(), so its providers reach this factory as they are,
      // and importing the CLASS again made Nest create a second instance of it whose configure() registered every
      // Better-Auth middleware a second time — among them the rate limiter, which counted each
      // request on the controller's routes twice (12.20.1)
      inject: [CoreBetterAuthService, CoreBetterAuthUserMapper],
      useFactory: async (betterAuthService: CoreBetterAuthService, userMapper: CoreBetterAuthUserMapper) =>
        Object.assign(
          {
            autoSchemaFile: 'schema.gql',
            context: ({ req, res }) => ({ req, res }),
            cors,
            installSubscriptionHandlers: true,
            subscriptions: {
              // WEBSOCKET REQUEST CONTEXT. `GqlSubscriptionService` destructures `execute` /
              // `subscribe` from its own options and hands them to the graphql-ws server, so these two
              // are the only place where a whole WS operation is reachable as one call. They must sit
              // INSIDE `subscriptions`: `ApolloDriver.start()` forwards only
              // `{ schema, path, context, ...options.subscriptions }`, so a top-level pair is
              // silently dropped.
              //
              // Without them a WS operation runs with NO `RequestContext` at all — no Express
              // middleware runs on an upgrade, and `CoreTenantGuard.getRequest()` finds no `req` on a
              // subscription context — and `mongooseTenantPlugin` reads "no context" as "system
              // operation, no filter". A tenant-scoped read while delivering a subscription message
              // therefore returned EVERY tenant's rows, with the plugin's safety net unable to
              // notice. HTTP does not pass through these (Apollo runs its own pipeline).
              execute: buildRequestContextAwareExecute(),
              subscribe: buildRequestContextAwareSubscribe(),
              'graphql-ws': {
                context: ({ extra }) => extra,
                onConnect: async (context: Context<any, any>) => {
                  const { connectionParams, extra } = context;
                  const enableAuth = graphQlOpts?.enableSubscriptionAuth ?? true;

                  if (enableAuth) {
                    // Get headers from raw headers or connection params
                    const headers = CoreModule.getHeaderFromArray(extra.request?.rawHeaders);
                    const authToken: string =
                      connectionParams?.Authorization?.split(' ')[1] ?? headers.Authorization?.split(' ')[1];

                    if (authToken) {
                      // Resolved like an HTTP request with the same header — see authenticateIamWsToken().
                      const user = await CoreModule.authenticateIamWsToken(betterAuthService, userMapper, authToken);
                      if (!user) {
                        return refuseWsHandshake(extra.socket, 'Invalid or expired session');
                      }

                      extra.user = user;
                      extra.headers = connectionParams ?? headers;
                      // Re-checked for the life of the socket — see graphql-ws-connection.helper.ts.
                      registerWsConnection({
                        carrier: extra,
                        reauthenticate: () =>
                          CoreModule.authenticateIamWsToken(betterAuthService, userMapper, authToken),
                        socket: extra.socket,
                        user,
                      });
                      return extra;
                    }

                    return refuseWsHandshake(extra.socket, 'Missing authentication token');
                  }
                },
              },
            },
          },
          graphQlOpts?.driver,
        ),
    };
  }

  /**
   * Build a lazy GraphQL driver for IAM-only mode with autoRegister: false, or with Better-Auth switched off.
   *
   * In both cases CoreBetterAuthModule is NOT imported by CoreModule,
   * so we cannot use `imports` or `inject` to get BetterAuth services.
   * Instead, we resolve them lazily via static getters on CoreBetterAuthModule.
   * This is safe because `onConnect` is only called when a WebSocket connection is made,
   * which happens after all modules are initialized. Without Better-Auth nobody can be authenticated: every handshake
   * is refused with 4401 unless `graphQl.enableSubscriptionAuth` is `false`.
   */
  private static buildLazyIamGraphQlDriver(cors: false | object, options: Partial<IServerOptions>) {
    // This method is only called when graphQl !== false, extract config with type narrowing
    const graphQlOpts = typeof options?.graphQl === 'object' ? options.graphQl : undefined;
    return {
      useFactory: async () =>
        Object.assign(
          {
            autoSchemaFile: 'schema.gql',
            context: ({ req, res }) => ({ req, res }),
            cors,
            installSubscriptionHandlers: true,
            subscriptions: {
              // WEBSOCKET REQUEST CONTEXT. `GqlSubscriptionService` destructures `execute` /
              // `subscribe` from its own options and hands them to the graphql-ws server, so these two
              // are the only place where a whole WS operation is reachable as one call. They must sit
              // INSIDE `subscriptions`: `ApolloDriver.start()` forwards only
              // `{ schema, path, context, ...options.subscriptions }`, so a top-level pair is
              // silently dropped.
              //
              // Without them a WS operation runs with NO `RequestContext` at all — no Express
              // middleware runs on an upgrade, and `CoreTenantGuard.getRequest()` finds no `req` on a
              // subscription context — and `mongooseTenantPlugin` reads "no context" as "system
              // operation, no filter". A tenant-scoped read while delivering a subscription message
              // therefore returned EVERY tenant's rows, with the plugin's safety net unable to
              // notice. HTTP does not pass through these (Apollo runs its own pipeline).
              execute: buildRequestContextAwareExecute(),
              subscribe: buildRequestContextAwareSubscribe(),
              'graphql-ws': {
                context: ({ extra }) => extra,
                onConnect: async (context: Context<any, any>) => {
                  const { connectionParams, extra } = context;
                  const enableAuth = graphQlOpts?.enableSubscriptionAuth ?? true;

                  if (enableAuth) {
                    const betterAuthService = CoreBetterAuthModule.getServiceInstance();
                    const userMapper = CoreBetterAuthModule.getUserMapperInstance();

                    if (!betterAuthService || !userMapper) {
                      return refuseWsHandshake(extra.socket, 'Authentication is not available');
                    }

                    const headers = CoreModule.getHeaderFromArray(extra.request?.rawHeaders);
                    const authToken: string =
                      connectionParams?.Authorization?.split(' ')[1] ?? headers.Authorization?.split(' ')[1];

                    if (authToken) {
                      // Resolved like an HTTP request with the same header — see authenticateIamWsToken().
                      const user = await CoreModule.authenticateIamWsToken(betterAuthService, userMapper, authToken);
                      if (!user) {
                        return refuseWsHandshake(extra.socket, 'Invalid or expired session');
                      }

                      extra.user = user;
                      extra.headers = connectionParams ?? headers;
                      // Re-checked for the life of the socket — see graphql-ws-connection.helper.ts.
                      registerWsConnection({
                        carrier: extra,
                        reauthenticate: () =>
                          CoreModule.authenticateIamWsToken(betterAuthService, userMapper, authToken),
                        socket: extra.socket,
                        user,
                      });
                      return extra;
                    }

                    return refuseWsHandshake(extra.socket, 'Missing authentication token');
                  }
                },
              },
            },
          },
          graphQlOpts?.driver,
        ),
    };
  }

  /**
   * Build GraphQL driver configuration for Legacy Auth mode
   *
   * Uses the provided AuthService for subscription authentication via JWT tokens.
   * This is for existing projects that need backwards compatibility.
   *
   * @deprecated Use IAM-only mode (single-parameter forRoot) for new projects
   */
  private static buildLegacyGraphQlDriver(
    AuthService: any,
    AuthModule: any,
    cors: false | object,
    options: Partial<IServerOptions>,
  ) {
    // This method is only called when graphQl !== false, extract config with type narrowing
    const graphQlOpts = typeof options?.graphQl === 'object' ? options.graphQl : undefined;
    const enableSubscriptionAuth = graphQlOpts?.enableSubscriptionAuth ?? true;

    return {
      imports: [AuthModule],
      inject: [AuthService],
      useFactory: async (authService: any) =>
        Object.assign(
          {
            autoSchemaFile: 'schema.gql',
            context: ({ req, res }) => ({ req, res }),
            cors,
            installSubscriptionHandlers: true,
            subscriptions: {
              // WEBSOCKET REQUEST CONTEXT. `GqlSubscriptionService` destructures `execute` /
              // `subscribe` from its own options and hands them to the graphql-ws server, so these two
              // are the only place where a whole WS operation is reachable as one call. They must sit
              // INSIDE `subscriptions`: `ApolloDriver.start()` forwards only
              // `{ schema, path, context, ...options.subscriptions }`, so a top-level pair is
              // silently dropped.
              //
              // Without them a WS operation runs with NO `RequestContext` at all — no Express
              // middleware runs on an upgrade, and `CoreTenantGuard.getRequest()` finds no `req` on a
              // subscription context — and `mongooseTenantPlugin` reads "no context" as "system
              // operation, no filter". A tenant-scoped read while delivering a subscription message
              // therefore returned EVERY tenant's rows, with the plugin's safety net unable to
              // notice. HTTP does not pass through these (Apollo runs its own pipeline).
              execute: buildRequestContextAwareExecute(),
              subscribe: buildRequestContextAwareSubscribe(),
              'graphql-ws': {
                context: ({ extra }) => extra,
                onConnect: async (context: Context<any, any>) => {
                  const { connectionParams, extra } = context;
                  if (enableSubscriptionAuth) {
                    // get authToken from authorization header
                    const headers = CoreModule.getHeaderFromArray(extra.request?.rawHeaders);
                    const authToken: string =
                      connectionParams?.Authorization?.split(' ')[1] ?? headers.Authorization?.split(' ')[1];
                    if (authToken) {
                      // verify authToken/getJwtPayLoad
                      const user = await CoreModule.authenticateLegacyWsToken(authService, authToken);
                      if (!user) {
                        return refuseWsHandshake(extra.socket, 'No user found for token');
                      }
                      // the user/jwtPayload object found will be available as context.currentUser/jwtPayload in your GraphQL resolvers
                      extra.user = user;
                      extra.headers = connectionParams ?? headers;
                      // Re-checked for the life of the socket — see graphql-ws-connection.helper.ts.
                      registerWsConnection({
                        carrier: extra,
                        reauthenticate: () => CoreModule.authenticateLegacyWsToken(authService, authToken),
                        socket: extra.socket,
                        user,
                      });
                      return extra;
                    }

                    return refuseWsHandshake(extra.socket, 'Missing authentication token');
                  }
                },
              },
            },
          },
          graphQlOpts?.driver,
        ),
    };
  }

  /**
   * Resolve the bearer token of an IAM WebSocket handshake to a user — and re-resolve it for a
   * connection that is already open (the `reauthenticate` of `registerWsConnection()`). Answers
   * `null` when the token does not authenticate (any more).
   *
   * Mirrors Strategy 1 of `CoreBetterAuthMiddleware` — a Better-Auth JWT first, then the session
   * store — because that is what an HTTP request carrying the same header gets. Until 11.42.3 the
   * handshake asked `getSession()` with an `authorization` header, which Better-Auth reads only
   * with its `bearer` plugin, and the framework does not install that plugin: every IAM handshake
   * with a bearer token was refused as "Invalid or expired session". `getSession()` stays as the
   * last resort, so a project that added the bearer plugin itself resolves exactly as before.
   *
   * A JWT authenticates only while the session it was issued from exists, as on HTTP (`verifyJwtToken()`): signing out
   * ends both.
   */
  private static async authenticateIamWsToken(
    betterAuthService: Pick<
      CoreBetterAuthService,
      'getSession' | 'getSessionByToken' | 'isJwtEnabled' | 'verifyJwtToken'
    >,
    userMapper: Pick<CoreBetterAuthUserMapper, 'mapSessionUser'>,
    authToken: string,
  ): Promise<any> {
    if (!authToken) {
      return null;
    }
    if (authToken.split('.').length === 3 && !isLegacyJwt(authToken) && betterAuthService.isJwtEnabled()) {
      const payload = await betterAuthService.verifyJwtToken(authToken);
      if (payload?.sub) {
        return userMapper.mapSessionUser({
          email: payload.email || '',
          emailVerified: payload.emailVerified,
          id: payload.sub,
          name: payload.name,
        });
      }
    }
    const stored = await betterAuthService.getSessionByToken(authToken);
    if (stored?.session && stored?.user) {
      return userMapper.mapSessionUser(stored.user);
    }
    const { session, user: sessionUser } = await betterAuthService.getSession({
      headers: { authorization: `Bearer ${authToken}` },
    });
    return session && sessionUser ? userMapper.mapSessionUser(sessionUser) : null;
  }

  /**
   * The legacy counterpart of `authenticateIamWsToken()`: the token's signature and expiry are verified
   * exactly as passport-jwt does on HTTP (`CoreAuthService.verifyJwt()`), then `validateUser()` ties it
   * to its device's live refresh token, so a logout, a password reset or a token refresh ends it.
   *
   * Until 11.42.3 this read the token with `decodeJwt()`, which checks neither signature nor expiry:
   * an expired token — or a copy re-signed with any key — opened sockets for as long as its `tokenId`
   * matched the device. A token that is not a JWT at all decoded to `null`, which `validateUser()` then
   * dereferenced: the handshake closed with 4500 and the TypeError as its reason.
   *
   * An AuthService that does not extend `CoreAuthService` may lack `verifyJwt()`. It keeps the
   * unverified read rather than losing its WebSockets on upgrade, and is warned about once.
   */
  private static async authenticateLegacyWsToken(authService: any, authToken: string): Promise<any> {
    if (!authToken) {
      return null;
    }
    let payload: any;
    if (typeof authService?.verifyJwt === 'function') {
      payload = await authService.verifyJwt(authToken);
    } else {
      if (!CoreModule.unverifiedLegacyWsTokenWarned) {
        CoreModule.unverifiedLegacyWsTokenWarned = true;
        coreModuleLogger.warn(
          'The AuthService passed to CoreModule.forRoot() has no verifyJwt(): legacy WebSocket tokens are ' +
            'read WITHOUT checking signature or expiry. Extend CoreAuthService to close that.',
        );
      }
      payload = authService.decodeJwt(authToken);
    }
    return payload ? authService.validateUser(payload) : null;
  }

  /** Whether the "no verifyJwt()" warning was already logged in this process. */
  private static unverifiedLegacyWsTokenWarned = false;

  /**
   * @deprecated Use `isCookiesEnabled` from `core/common/helpers/cookies.helper` instead.
   */
  static isCookiesEnabled(cookies: boolean | ICookiesConfig | undefined): boolean {
    return isCookiesEnabled(cookies);
  }

  /**
   * @deprecated Use `isExposeTokenInBodyEnabled` from `core/common/helpers/cookies.helper` instead.
   */
  static isExposeTokenInBodyEnabled(cookies: boolean | ICookiesConfig | undefined): boolean {
    return isExposeTokenInBodyEnabled(cookies);
  }
}
