# @lenne.tech/nest-server — Framework API Reference

> Auto-generated from source code as of 2026-12-30 (v12.25.1)
> File: `FRAMEWORK-API.md` — compact, machine-readable API surface for Claude Code

## CoreModule.forRoot()

- `CoreModule.forRoot(options: Partial<IServerOptions>, overrides?: ICoreModuleOverrides)`: `DynamicModule`
- ~~`CoreModule.forRoot(AuthService: any, AuthModule: any, options: Partial<IServerOptions>, overrides?: ICoreModuleOverrides)`: `DynamicModule`~~ *(deprecated)*

## Configuration Interfaces

### IServerOptions

  - `ai?`: `boolean | IAi` — Configuration for the AI assistant module.
  - `appUrl?`: `string` — Base URL of the frontend/app application.
  - `apiTokens?`: `boolean | IApiTokens` (default: `undefined (disabled)`) — API tokens: bearer credentials for machine clients and embedded pages that cannot carry a session
  - `auditLog?`: `boolean | IAuditLog` — Audit log (DEV-4432): who created, changed, deleted or restored which record of the models a project names, and
  - `auth?`: `IAuth` — Authentication system configuration
  - `automaticObjectIdFiltering?`: `boolean` — Automatically detect ObjectIds in string values in FilterQueries
  - `baseUrl?`: `string` — Base URL of the API server.
  - `betterAuth?`: `boolean | IBetterAuth` (default: `undefined (enabled with defaults)`) — Configuration for better-auth authentication framework.
  - `bodyParser?`: `IBodyParserConfig` — Size limits for request bodies.
  - `brevo?`: `{ apiKey: string; exclude?: RegExp; maxRetries?: number; sender: { email: str...` — Configuration for Brevo
  - `compression?`: `boolean | compression.CompressionOptions` — Whether to use the compression middleware package to enable gzip compression.
  - `configEndpoint?`: `boolean` (default: `undefined (answers only in `local`, `ci` and `e2e`)`) — Whether a project's `GET /config` may answer (12.5.0+). The route lives in project code (the starter's
  - `cookies?`: `boolean | ICookiesConfig` (default: `true`) — Cookie configuration for authentication handling.
  - `cors?`: `boolean | ICorsConfig` (default: `undefined (enabled with auto-derived origins)`) — CORS (Cross-Origin Resource Sharing) configuration.
  - `cronJobs?`: `Record<string, string | false | 0 | CronJobConfigWithTimeZone<null, null> | C...` — Cron jobs configuration object with the name of the cron job function as key
  - `database?`: `string | false | IDatabaseConfig` (default: `undefined (the `mongoose` configuration)`) — Data sources: where models are stored.
  - `debugProcessInput?`: `boolean` (default: `false`) — When true, logs a debug message when prepareInput() changes the input type during process().
  - `downloadTickets?`: `boolean | IDownloadTickets` — One-time download links: a signed-in user asks for a link (`CoreDownloadTicketService.issue()`), the link works
  - `email?`: `{ defaultReplyTo?: string; defaultSender?: { email?: string; name?: string; }...` — SMTP and template configuration for sending emails
  - `env?`: `string` — Environment
  - `version?`: `string` — Semantic version of the running build (e.g. from package.json / meta.json).
  - `errorCode?`: `IErrorCode` — Configuration for the error code module
  - `execAfterInit?`: `string` — Exec a command after server is initialized
  - `file?`: `IFileConfig` — Configuration of the file module: where the bytes live (`storage`) and who
  - `filter?`: `{ maxLimit?: number; }` — Filter configuration and defaults
  - `graphQl?`: `false | { driver?: ApolloDriverConfig; enableSubscriptionAuth?: boolean; maxC...` — Configuration of the GraphQL module
  - `healthCheck?`: `{ configs?: { build?: { enabled?: boolean; }; database?: { enabled?: boolean;...` — Whether to activate health check endpoints
  - `hostname?`: `string` — Hostname of the server
  - `hub?`: `boolean | IHubConfig` (default: `undefined (disabled)`) — Hub admin area (operator cockpit).
  - `ignoreSelectionsForPopulate?`: `boolean` — Ignore selections in fieldSelection
  - `jwt?`: `IJwt & JwtModuleOptions & { refresh?: IJwt & { renewal?: boolean; }; sameToke...` — Configuration of JavaScript Web Token (JWT) module
  - `loadLocalConfig?`: `string | boolean` (default: `false`) — Load a local configuration file and merge it over this environment's configuration
  - `logExceptions?`: `boolean | IHttpExceptionLogOptions` — Log exceptions through `HttpExceptionLogFilter` (registered in `main.ts`, which reads this value itself when
  - `mailOutbox?`: `boolean | IMailOutbox` — Mail outbox (DEV-4433): every mail of `EmailService` — the framework's auth mails included — is stored first and
  - `mongoose?`: `{ collation?: CollationOptions; modelDocumentation?: boolean; options?: Mongo...` — Configuration for Mongoose
  - `multiTenancy?`: `IMultiTenancy` (default: `undefined (disabled)`) — Multi-tenancy configuration for tenant-based data isolation.
  - `permissions?`: `boolean | IPermissions` (default: `undefined (disabled)`) — Permissions report module (development tool).
  - `port?`: `number` — Port number of the server
  - `redis?`: `boolean | IRedisConfig` (default: `undefined (disabled)`) — Optional central Redis connection used by all distributed features
  - `s3?`: `IS3Config` (default: `undefined (disabled)`) — Optional central S3-compatible object storage (AWS S3, MinIO, ...).
  - `security?`: `{ allowPrivateOutboundTargets?: boolean; checkResponseInterceptor?: boolean |...` — Configuration for security pipes and interceptors
  - `sha256?`: `boolean` — Whether to enable verification and automatic encryption for received passwords that are not in sha256 format
  - `shutdownDelayMs?`: `number` (default: `0 (no delay)`) — Delay in milliseconds between receiving a shutdown signal and starting the
  - `staticAssets?`: `{ options?: ServeStaticOptions; path?: string; }` — Configuration for useStaticAssets
  - `sync?`: `boolean | ISync` — Offline sync (`docs/offline-sync-protocol.md`): `GET/POST /sync/{model}` for the models whose service carries
  - `swagger?`: `boolean` (default: `undefined (served only in `local`, `ci` and `e2e`)`) — Whether `setupSwagger()` serves the API documentation (12.7.0+), decided by `isSwaggerEnabled()`.
  - `systemSetup?`: `ISystemSetup` — System setup configuration for initial admin creation.
  - `templates?`: `{ engine?: string; path?: string; }` — Templates
  - `throttler?`: `boolean | IThrottler` — Rate limit for a project's routes, on top of `@nestjs/throttler` (DEV-4431): `@Throttle()` on a route or a
  - `trustProxy?`: `string | number | boolean | string[]` (default: `false (Express default — the forwarded chain is not trusted)`) — Express `trust proxy` setting — how far up the `X-Forwarded-For` chain this app believes.
  - `tus?`: `boolean | ITusConfig` — TUS resumable upload configuration.

### IBetterAuth (type alias: IBetterAuthWithoutPasskey | IBetterAuthWithPasskey)

When `passkey` is enabled, `trustedOrigins` is required (compile-time enforcement).

  - `passkey?`: `IBetterAuthPasskeyDisabled` — Passkey/WebAuthn configuration (DISABLED or not configured).
  - `trustedOrigins?`: `string[]` — Trusted origins for CORS configuration.

### IAuth

  - `legacyEndpoints?`: `IAuthLegacyEndpoints` — Configuration for legacy auth endpoints
  - `preventUserEnumeration?`: `boolean` (default: `false (backward compatible - specific error messages)`) — Prevent user enumeration via unified error messages
  - `passwordReset?`: `IAuthPasswordReset` — Password-reset request behaviour.
  - `rateLimit?`: `IAuthRateLimit` (default: `{ enabled: false }`) — Rate limiting configuration for Legacy Auth endpoints

### IMultiTenancy

  - `enabled?`: `boolean` (default: `true (when config object is present)`) — Explicitly disable multi-tenancy even when config is present.
  - `excludeSchemas?`: `string[]` (default: `[]`) — Model names (NOT collection names) to exclude from tenant filtering.
  - `headerName?`: `string` (default: `'x-tenant-id'`) — Header name for tenant selection.
  - `membershipModel?`: `string` (default: `'TenantMember'`) — Mongoose model name for the membership collection.
  - `adminBypass?`: `boolean` (default: `true`) — Whether system admins (RoleEnum.ADMIN) bypass the membership check.
  - `roleHierarchy?`: `Record<string, number>` (default: `{ member: 1, manager: 2, owner: 3 }`) — Custom role hierarchy for tenant membership roles.
  - `globalOnlyRoles?`: `string[]` (default: `[] (only RoleEnum.ADMIN is global)`) — Project-defined roles that carry GLOBAL (platform-wide) authority.
  - `strictMembershipRoles?`: `boolean` (default: `false`) — Refuse membership roles that are not declared anywhere (deny by default).
  - `additionalMembershipRoles?`: `string[]` (default: `[]`) — Membership roles that are valid but carry no hierarchy level (exact-match roles).
  - `cacheTtlMs?`: `number` (default: `30000 (30 seconds)`) — TTL in milliseconds for the tenant guard's in-memory membership cache.
  - `isTenantActive?`: `(tenantId: string, context: { connection: Connection; store: (modelName: stri...` (default: `undefined (every tenant is active)`) — Whether a tenant may be used at all — the hook that makes a DEACTIVATED tenant stop working.
  - `selectionCookie?`: `boolean | IMultiTenancySelectionCookie` (default: `undefined (off)`) — A cookie the API sets to remember the tenant a browser last selected, for requests that cannot

### IErrorCode

  - `additionalErrorRegistry?`: `Record<string, { code: string; message: string; translations: { [locale: stri...` — Additional error registry to merge with core LTNS_* errors
  - `autoRegister?`: `boolean` (default: `true`) — Automatically register the ErrorCodeModule in CoreModule

### IJwt

  - `privateKey?`: `string` — Private key
  - `publicKey?`: `string` — Public key
  - `secret?`: `string` — Secret to encrypt the JWT
  - `secretOrKeyProvider?`: `(request: Record<string, any>, rawJwtToken: string, done: (err: any, secret: ...` — JWT Provider
  - `secretOrPrivateKey?`: `string` — Alias of secret (for backwards compatibility)
  - `signInOptions?`: `JwtSignOptions` — SignIn Options like expiresIn

### ICookiesConfig

  - `enabled?`: `boolean` (default: `true`) — Whether cookies are enabled.
  - `exposeTokenInBody?`: `boolean` (default: `false`) — Whether to include the session token in the response body when cookies are enabled.

### ICorsConfig

  - `allowAll?`: `boolean` (default: `false`) — Allow all origins by mirroring the request Origin header back.
  - `allowedOrigins?`: `string[]` — Additional allowed origins beyond `appUrl` and `baseUrl`.
  - `deriveAppUrl?`: `boolean` (default: `true`) — Whether `appUrl` may be auto-derived from `baseUrl` when it is not set explicitly.
  - `enabled?`: `boolean` (default: `true`) — Whether CORS is enabled.

### IAi

  - `agentFunctions?`: `boolean | { enabled?: boolean; exclude?: string[]; include?: string[]; }` (default: `undefined (off)`) — Offer the application's `@nestjs/ai` agent functions (`@AgentFunction()` methods) as tools of the AI assistant and
  - `allowedBaseUrlHosts?`: `string | string[]` — Optional SSRF allowlist for connection base URLs. When set (non-empty), the
  - `audit?`: `boolean` (default: `false`) — Persist an audit record (`aiInteractions`) for every prompt run (admin-readable).
  - `budget?`: `{ period?: "day" | "month" | "none"; tenant?: { maxPrompts?: number; maxToken...` — Token/prompt budgets for AI prompts, enforced before a run (HTTP 429 + translated
  - `capabilityDriftCheck?`: `boolean` (default: `false`) — Opt-in boot self-check: after startup, probe each enabled connection that declares
  - `confirmation?`: `{ mutating?: { default?: boolean; enforced?: boolean; }; }` — Confirmation policy for mutating tool actions (create/update/delete).
  - `documentation?`: `string` — System documentation injected into the system prompt to inform the LLM
  - `defaultConnection?`: `IAiDefaultConnection` — Optional one-time seed for a default connection (see {@link IAiDefaultConnection}).
  - `defaultMode?`: `"auto" | "plan"` (default: `'auto'`) — Default execution mode when the client does not specify one.
  - `enabled?`: `boolean` — Explicitly disable while keeping the config (default: enabled when present).
  - `encryptionSecret?`: `string` — Pass-phrase used to derive the AES-256-GCM key for encrypting connection API
  - `contextWindow?`: `number` (default: `8192`) — Fallback total context window (input + output tokens) used to budget the
  - `claudeCli?`: `{ bin?: string; extraArgs?: string[]; maxBudgetUsd?: number; }` — Optional config for the `ClaudeCliProvider` (LLM backend that invokes a local
  - `compaction?`: `boolean` (default: `true`) — LLM-driven context compaction: when a session would overflow the connection's
  - `deferToolSchemas?`: `boolean` (default: `false`) — Defer the parameter schemas of tools out of the system prompt. With many tools
  - `deferToolSummaryChars?`: `number` (default: `0`) — Maximum characters per tool description in the DEFERRED catalog
  - `nativeToolCatalog?`: `"full" | "names"` (default: `'names'`) — What the system prompt's tool catalog holds for a connection with NATIVE tool calling in auto mode (12.3.0+).
  - `maxIterations?`: `number` (default: `5`) — Maximum number of agent-loop iterations (tool round-trips).
  - `maxRunMs?`: `number` (default: `0`) — Wall-clock ceiling for ONE prompt run, in milliseconds. Checked before each
  - `maxToolResultChars?`: `number` (default: `12000`) — Maximum characters of a tool-results payload fed back to the model.
  - `promptLearning?`: `{ autoApply?: boolean; enabled?: boolean; minOccurrences?: number; }` — Governed self-improvement loop for the system prompt. The orchestrator records
  - `mcp?`: `boolean | { confirmation?: boolean | { default?: boolean; enforced?: boolean;...` (default: `false`) — Expose the tool registry as an MCP server at `/ai/mcp` (Streamable HTTP) for
  - `rateLimit?`: `IAiRateLimit` — Rate limiting for prompts.
  - `systemPrompt?`: `string` — Base system prompt prepended to every conversation.

### IAiRateLimit

  - `enabled?`: `boolean` — Explicitly disable while keeping the config (default: enabled when present).
  - `max?`: `number` (default: `20`) — Maximum number of prompts per window per user.
  - `windowSeconds?`: `number` (default: `60`) — Window length in seconds.

### IAiDefaultConnection

  - `apiKey?`: `string` — Inline plaintext API key (encrypted on seed). Prefer `apiKeyEnv` instead.
  - `apiKeyEnv?`: `string` — Name of an environment variable holding the API key (e.g. 'AI_API_KEY').
  - `baseUrl`: `string` — Base URL of the OpenAI-compatible endpoint.
  - `capabilities?`: `string[]` — Capability tags (free-form, e.g. 'analysis', 'vision').
  - `contextWindow?`: `number` — Total context window (input + output tokens) the model supports. Drives the
  - `defaultMaxTokens?`: `number` — Default maximum number of tokens for completions.
  - `defaultTemperature?`: `number` — Default sampling temperature.
  - `description?`: `string` — Human-readable description.
  - `model`: `string` — Model id sent to the backend (e.g. 'gpt-oss-120b').
  - `name`: `string` — Human-readable connection name.
  - `providerType?`: `string` — Provider type (default 'openai-compatible').
  - `supportsJsonResponse?`: `boolean` — Native JSON / structured-output support. Omit to auto-detect by probing the
  - `supportsNativeTools?`: `boolean` — Native function/tool-calling support. Omit to auto-detect by probing the
  - `supportsVision?`: `boolean` — Whether the model supports image input.

### IFileConfig

  - `access?`: `"authenticated" | "custom" | "owner" | "public" | "tenant"` (default: `'custom'`) — WHICH PROJECT CLASS this deployment is — the per-file rule, as a declaration instead of code.
  - `deleteRoles?`: `string[]` (default: `['admin']`) — Roles allowed to DELETE files (`deleteFile` mutation).
  - `downloadCaching?`: `"none" | "revalidate"` (default: `'none'`) — Browser caching of file downloads (`GET /files/id/:id`, `GET /files/:filename`).
  - `downloadIdleTimeoutMs?`: `number` (default: `30000`) — Time in milliseconds a download stream from `CoreFileService.getFileStream()` / `getFileStreamByName()` may
  - `downloadRoles?`: `string[]` (default: `['admin']`) — Roles allowed to DOWNLOAD files and read file info
  - `imageVariants?`: `boolean | IFileImageVariantsConfig` (default: `undefined (off)`) — Smaller WebP versions of stored images: `GET /files/id/:id?w=640` and `GET /files/:filename?w=640` answer with the
  - `storage?`: `"filesystem" | "gridfs" | "s3"` (default: `derived — see above`) — Storage driver for CoreFileService. Three equivalent options:
  - `storageDir?`: `string` (default: `'uploads/files'`) — Directory for the `'filesystem'` storage driver.
  - `uploadRoles?`: `string[]` (default: `['admin']`) — Roles allowed to UPLOAD files (`uploadFile` / `uploadFiles` mutations).

### IRedisConfig

  - `db?`: `number` (default: `0`) — Redis database index
  - `enabled?`: `boolean` (default: `true (when config object is present)`) — Whether Redis is enabled.
  - `host?`: `string` (default: `'localhost'`) — Redis host
  - `keyPrefix?`: `string` (default: `the slugified `name` from package.json, or 'nest-server' if unreadable`) — Prefix prepended to every framework-managed Redis key
  - `options?`: `Record<string, unknown>` (default: `undefined`) — Additional ioredis options passed through to the client constructor
  - `password?`: `string` (default: `undefined (no auth)`) — Redis password
  - `port?`: `number` (default: `6379`) — Redis port
  - `url?`: `string` (default: `undefined`) — Full Redis connection URL (e.g. 'redis://user:pass@host:6379/0').
  - `username?`: `string` (default: `undefined`) — Redis username (Redis 6+ ACL)

### IS3Config

  - `accessKeyId?`: `string` (default: `undefined`) — Access key ID.
  - `autoCreateBucket?`: `boolean` (default: `false`) — Create the configured buckets at startup when they do not exist.
  - `bucket`: `string` — Bucket for files stored via CoreFileService
  - `connectionTimeoutMs?`: `number` (default: `15000`) — Upper bound in milliseconds for ONE attempt of a request to get a socket: the time it WAITS for a free socket of
  - `downloadIdleTimeoutMs?`: `number` (default: `30000`) — Time in milliseconds a download stream from S3 (`CoreS3Service.getObject()`, and with it
  - `enabled?`: `boolean` (default: `true (when config object is present)`) — Whether S3 is enabled.
  - `endpoint?`: `string` (default: `undefined`) — Custom endpoint URL for S3-compatible services (MinIO, RustFS, ...).
  - `forcePathStyle?`: `boolean` (default: `false`) — Use path-style addressing (required by most self-hosted S3 services).
  - `maxSockets?`: `number` (default: `200`) — Maximum number of concurrent sockets to the S3 endpoint (per protocol). Requests beyond it wait for a
  - `presignedDownloads?`: `boolean | { enabled?: boolean; expiresInSeconds?: number; }` (default: `false`) — Serve downloads as presigned URL redirects instead of streaming
  - `region?`: `string` (default: `'us-east-1'`) — AWS region
  - `secretAccessKey?`: `string` (default: `undefined`) — Secret access key.
  - `socketTimeoutMs?`: `number` (default: `120000`) — Time in milliseconds a socket to S3 may stay without any traffic before the SDK destroys it — the
  - `stagingBucket?`: `string` (default: `same as `bucket``) — Bucket used as staging area for resumable TUS uploads.

### ITusConfig

  - `allowedHeaders?`: `string[]` (default: `[] (no additional headers needed)`) — Additional allowed HTTP headers for TUS requests (beyond
  - `allowedOrigins?`: `string[]` (default: `undefined (derived from the API CORS configuration)`) — Origins the tus handler may answer a cross-origin request with (`Access-Control-Allow-Origin`).
  - `allowedTypes?`: `string[]` (default: `undefined (all types allowed)`) — Allowed MIME types for uploads.
  - `checksum?`: `boolean` (default: `true`) — Checksum extension configuration.
  - `concatenation?`: `boolean` (default: `true`) — Concatenation extension configuration.
  - `creation?`: `boolean | ITusCreationConfig` (default: `true`) — Creation extension configuration.
  - `creationWithUpload?`: `boolean` (default: `true`) — Creation With Upload extension configuration.
  - `enabled?`: `boolean` (default: `true (enabled by default)`) — Whether tus uploads are enabled.
  - `expiration?`: `boolean | ITusExpirationConfig` (default: `{ expiresIn: '24h' }`) — Expiration extension configuration.
  - `maxSize?`: `number` (default: `50 * 1024 * 1024 * 1024 (50 GB)`) — Maximum upload size in bytes
  - `path?`: `string` (default: `'/tus'`) — Base path for tus endpoints (11.42.9+):
  - `relativeLocation?`: `boolean` (default: `false`) — Hand out upload URLs (`Location`) without scheme and host — `/tus/<id>` instead of
  - `roles?`: `string[]` (default: `['s_user']`) — Roles allowed to use the tus endpoints (create, write, read offset, terminate).
  - `s3Staging?`: `boolean` (default: `true (when S3 is usable)`) — Stage upload chunks in the configured S3 bucket (`IServerOptions.s3`,
  - `termination?`: `boolean` (default: `true`) — Termination extension configuration.
  - `uploadDir?`: `string` (default: `'uploads/tus'`) — Directory for temporary upload chunks.

### IRouteRolesConfig

  - `combine?`: `"extend" | "override"` (default: `undefined (as before 12.17.0)`) — How `@Roles()` on a handler combines with `@Roles()` on its class:
  - `restrictedFallback?`: `boolean` (default: `true`) — `@Restricted()` on a route handler or its class counts as `@Roles()` while neither of them declares

### ICoreModuleOverrides

  - `apiToken?`: `{ model?: Type<any>; service?: Type<any>; }` — Override API token collaborators with project-specific subclasses (`apiTokens` config).
  - `auditLog?`: `{ controller?: Type<any>; service?: Type<any>; }` — Override the audit log's read endpoint and/or service (`auditLog` config).
  - `downloadTickets?`: `{ controller?: Type<any>; service?: Type<any>; }` — Override the redeem route and/or the service of the download tickets (`downloadTickets` config).
  - `smtpCheck?`: `{ service?: Type<any>; }` — Replace the daily check of the SMTP access (`email.smtpCheck` config).
  - `mailOutbox?`: `{ controller?: Type<any>; service?: Type<any>; }` — Override the mail outbox's admin endpoints and/or service (`mailOutbox` config).
  - `throttler?`: `{ guard?: Type<any>; }` — Override the rate limit guard (`throttler` config). `guard` must extend `CoreThrottlerGuard` (e.g. to count a
  - `sync?`: `{ controller?: Type<any>; hintsController?: Type<any>; resolver?: Type<any>; ...` — Override the offline sync endpoints, the hint subscription and their service (`sync` config).
  - `ai?`: `{ budgetService?: Type<any>; connectionResolver?: Type<any>; connectionServic...` — Override AI module collaborators with project-specific subclasses.
  - `betterAuth?`: `{ controller?: Type<any>; resolver?: Type<any>; }` — Override BetterAuth controller and/or resolver.
  - `errorCode?`: `{ controller?: Type<any>; service?: Type<any>; }` — Override ErrorCode controller and/or service.
  - `healthCheck?`: `{ readinessController?: Type<any>; service?: Type<any>; }` — Override the health check service and/or the readiness controller (12.11.0).
  - `hub?`: `{ actionsController?: Type<any>; actionsService?: Type<any>; controller?: Typ...` — Override Hub controllers and/or services with project-specific subclasses.

### IBetterAuthPasskeyConfig

  - `authenticatorAttachment?`: `"cross-platform" | "platform"` (default: `undefined (both allowed)`) — Authenticator attachment preference.
  - `challengeStorage?`: `"cookie" | "database"` (default: `'database'`) — Where to store WebAuthn challenges.
  - `challengeTtlSeconds?`: `number` (default: `300 (5 minutes)`) — TTL in seconds for database-stored challenges.
  - `enabled?`: `boolean` (default: `true (when config block is present)`) — Whether passkey authentication is enabled.
  - `origin?`: `string` — Origin URL for WebAuthn.
  - `residentKey?`: `"discouraged" | "preferred" | "required"` (default: `'preferred'`) — Resident key (discoverable credential) requirement.
  - `rpId?`: `string` — Relying Party ID (usually the domain without protocol).
  - `rpName?`: `string` — Relying Party Name (displayed to users)
  - `userVerification?`: `"discouraged" | "preferred" | "required"` (default: `'preferred'`) — User verification requirement.
  - `webAuthnChallengeCookie?`: `string` (default: `'better-auth-passkey'`) — Key of Better-Auth's WebAuthn challenge cookie. Better-Auth puts its cookie prefix in front of it

### IBetterAuthTwoFactorConfig

  - `accountLockout?`: `boolean | IBetterAuthTwoFactorAccountLockoutConfig` (default: `{ enabled: true, maxFailedAttempts: 10, durationSeconds: 900 }`) — Account lockout after failed second factors (12.20.1), Better-Auth's own: consecutive failed verifications during
  - `appName?`: `string` (default: `'Nest Server'`) — App name shown in authenticator apps.
  - `backupCodes?`: `IBetterAuthTwoFactorBackupCodesConfig` (default: `{ amount: 10, length: 10 }`) — Backup codes (12.20.1): how many a user gets and how long each is, for the authenticator app and the e-mail code
  - `enabled?`: `boolean` (default: `true (enabled by default when BetterAuth is active)`) — Whether 2FA is enabled.
  - `otp?`: `boolean | IBetterAuthTwoFactorOtpConfig` (default: `undefined (off)`) — Sign-in codes by e-mail as a second factor, off unless configured (12.20.1).
  - `totp?`: `boolean | { enabled?: boolean; }` (default: `true`) — Codes from an authenticator app (TOTP), on unless switched off (12.20.1).

### IBetterAuthJwtConfig

  - `enabled?`: `boolean` (default: `true when the object is given (an unset betterAuth.jwt is on only while cookies are off)`) — Whether JWT plugin is enabled. An object without `enabled: false` switches the plugin on.
  - `expiresIn?`: `string` (default: `'15m'`) — JWT expiration time
  - `jwks?`: `{ gracePeriod?: number; rotationInterval?: number; }` — Rotation of the key the JWTs are signed with (12.20.0). Without it one key signs until somebody replaces it.

### IBetterAuthEmailVerificationConfig

  - `appName?`: `string` (default: `undefined (the formatted package.json name, 'Nest Server' without one)`) — The application name in the verification and password-reset mails: the subject (`<appName> - Verify your email
  - `autoSignInAfterVerification?`: `boolean` (default: `false`) — Whether `GET /iam/verify-email` signs in the browser that opens the verification link.
  - `brevoTemplateId?`: `number` (default: `undefined (uses SMTP/EJS templates)`) — Brevo template ID for verification emails.
  - `callbackURL?`: `string` (default: `'/auth/verify-email'`) — Frontend callback URL for email verification.
  - `enabled?`: `boolean` (default: `true (enabled by default when BetterAuth is active)`) — Whether email verification is enabled.
  - `expiresIn?`: `number` (default: `86400 (24 hours)`) — Time in seconds until the verification link expires.
  - `locale?`: `string` (default: `'en'`) — Locale for the verification email template.
  - `passwordResetBrevoTemplateId?`: `number` (default: `undefined (uses SMTP/EJS templates)`) — Brevo transactional template ID for the PASSWORD-RESET mail.
  - `passwordResetLink?`: `string | false` (default: ``<appUrl>/auth/reset-password?token={token}``) — Where the password-reset mail sends the recipient.
  - `resendCooldownSeconds?`: `number` (default: `60`) — Cooldown in seconds between resend requests for the same email address.
  - `template?`: `string` (default: `'email-verification'`) — Custom template name for the verification email.

### IBetterAuthRateLimit

  - `enabled?`: `boolean` (default: `true when a `rateLimit` object is present, false when it is absent`) — Whether rate limiting is enabled.
  - `max?`: `number` (default: `10`) — Maximum number of requests within the time window
  - `maxEntries?`: `number` (default: `10000`) — Maximum number of distinct counters this limiter may hold — the bound on the keyspace a
  - `message?`: `string` — Custom message when rate limit is exceeded
  - `skipEndpoints?`: `string[]` — Endpoints to skip rate limiting entirely, matched as whole path segments.
  - `strictEndpoints?`: `string[]` — Endpoints to apply stricter rate limiting (e.g., sign-in, sign-up), matched as whole path segments.
  - `windowSeconds?`: `number` — Time window in seconds

### IBetterAuthSignUpChecksConfig

  - `enabled?`: `boolean` (default: `true (enabled by default when BetterAuth is active)`) — Whether sign-up checks are enabled.
  - `requiredFields?`: `string[]` (default: `['termsAndPrivacyAccepted']`) — Fields that must be provided and truthy during sign-up.

### IBetterAuthUserField

  - `defaultValue?`: `unknown` — Default value for the field
  - `fieldName?`: `string` — Database field name (if different from key)
  - `input?`: `boolean` (default: `true (Better-Auth default when omitted)`) — Whether a client may supply this field's value via Better-Auth's native input parsing
  - `required?`: `boolean` — Whether this field is required
  - `type`: `BetterAuthFieldType` — Field type

### ServiceOptions

  - `checkRights?`: `boolean`
  - `collation?`: `CollationOptions`
  - `create?`: `boolean`
  - `createId?`: `string`
  - `currentUser?`: `{ [key: string]: any; id: string; roles?: string[]; }`
  - `fieldSelection?`: `FieldSelection`
  - `expectedVersion?`: `number`
  - `force?`: `boolean`
  - `includeTombstones?`: `boolean`
  - `inputType?`: `new (...params: any[]) => any`
  - `outputType?`: `new (...params: any[]) => any`
  - `populate?`: `string | PopulateOptions | (string | PopulateOptions)[]`
  - `prepareInput?`: `PrepareInputOptions`
  - `prepareOutput?`: `PrepareOutputOptions`
  - `processFieldSelection?`: `{ dbModel?: Model<any>; ignoreSelections?: boolean; model?: new (...args: any...`
  - `pubSub?`: `boolean`
  - `raw?`: `boolean`
  - `roles?`: `string | string[]`
  - `select?`: `string | string[] | Record<string, number | boolean | object>`
  - `setCreateOrUpdateUserId?`: `boolean`

## CrudService Methods

Base class for all services. Located at `src/core/common/services/crud.service.ts`.

Generic: `CrudService<Model, CreateInput, UpdateInput>`

- `async aggregate(pipeline: PipelineStage[], serviceOptions?: ServiceOptions & { aggregateOptions?: AggregateOptions; })`: `Promise<T>` — Aggregate
- `async aggregateForce(pipeline: PipelineStage[], serviceOptions?: ServiceOptions)`: `Promise<T>` — Aggregate without checks or restrictions
- `async aggregateRaw(pipeline: PipelineStage[], serviceOptions?: ServiceOptions)`: `Promise<T>` — Aggregate without checks, restrictions or preparations
- `async create(input: PlainObject<CreateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Create item
- `async createInProcess(data: { input?: any; }, serviceOptions?: ServiceOptions)`: `Promise<any>` — The write of `create()`, inside `process()`
- `async createForce(input: PlainObject<CreateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Create item without checks or restrictions
- `async createRaw(input: PlainObject<CreateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Create item without checks, restrictions or preparations
- `distinct(property: string, serviceOptions?: ServiceOptions)`: `Promise<string[]>` — Get distinct values of a property
- `async get(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Get item by ID
- `async getForce(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Get item by ID without checks or restrictions
- `async getRaw(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Get item by ID without checks, restrictions or preparations
- `restrictFilter(query: Q, serviceOptions?: ServiceOptions)`: `Q` — Check the fields a CLIENT chose to filter and sort by (`FilterArgs`, also converted with
- `isMongooseReference(path: string)`: `boolean` — Whether the model's Mongoose schema declares `path` as an ObjectId or a list of them
- `async find(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Get items via filter
- `async findForce(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Get items via filter without checks or restrictions
- `async findRaw(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Get items via filter without checks, restrictions or preparations
- `async findAndCount(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<{ items: Model[]; pagination: PaginationInfo; totalCount: number; }>` — Get items and total count via filter
- `async findAndCountForce(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<{ items: Model[]; pagination: PaginationInfo; totalCount: number; }>` — Get items and total count via filter without checks or restrictions
- `async findAndCountRaw(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<{ items: Model[]; pagination: PaginationInfo; totalCount: number; }>` — Get items and total count via filter without checks, restrictions or preparations
- `async findAndUpdate(filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., update: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Find and update
- `async findAndUpdateForce(filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., update: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Find and update without checks or restrictions
- `async findAndUpdateRaw(filter: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., update: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model[]>` — Find and update without checks, restrictions or preparations
- `async findOne(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; }, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Find one item via filter
- `async findOneForce(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<Model>` — Find one item via filter without checks or restrictions
- `async findOneRaw(filter?: FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryOptions; s..., serviceOptions?: ServiceOptions)`: `Promise<Model>` — Find one item via filter without checks, restrictions or preparations
- `getModel()`: `MongooseModel<Document<Types.ObjectId, any, any, Record<string, any>, {}> & M...` — Get service model to process queries directly.
- `getNativeCollection(reason: string)`: `Collection<Document>` — Get the native MongoDB Collection, bypassing all Mongoose plugins.
- `getNativeConnection(reason: string)`: `Connection` — Get the Mongoose Connection (which provides access to the native MongoDB Db and MongoClient).
- `validateNativeAccessReason(reason: string, method: string)`: `void`
- `async read(input: string | FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryO..., serviceOptions?: ServiceOptions)`: `Promise<Model | Model[]>` — CRUD alias for get or find
- `async readForce(input: string | FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryO..., serviceOptions?: ServiceOptions)`: `Promise<Model | Model[]>` — CRUD alias for getForce or findForce
- `async readRaw(input: string | FilterArgs | { filterQuery?: QueryFilter<any>; queryOptions?: QueryO..., serviceOptions?: ServiceOptions)`: `Promise<Model | Model[]>` — CRUD alias for getRaw or findRaw
- `async update(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Update item via ID
- `async updateForce(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Update item via ID without checks or restrictions
- `async updateRaw(id: string, input: PlainObject<UpdateInput>, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Update item via ID without checks, restrictions or preparations
- `async delete(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Delete item via ID
- `auditBefore(stored: Record<string, any>, input: unknown)`: `Map<string, string>` — The stored values of the fields an update names, compared after the write; `undefined` when nobody logs
- `async auditCreated(created: R, input: unknown, serviceOptions?: ServiceOptions)`: `Promise<R>` — Log a created record with the names of the fields its input set; answers the record
- `async auditUpdated(id: string, before: Map<string, string>, written: Record<string, any>, serviceOptions?: ServiceOptions)`: `Promise<void>` — Log an update with the names of the fields whose value changed; an update that changed nothing is not logged
- `async reportAudit(action: AuditAction, recordId: string, fields: string[], serviceOptions?: ServiceOptions)`: `Promise<void>` — Hand a successful write to the audit log — names only, never values. A no-op without the module or for a model it
- `withTombstones(query: Q, serviceOptions?: ServiceOptions)`: `Q` — A Mongoose query or aggregation that also sees tombstones when the caller asked (`includeTombstones`)
- `expectedVersionOf(serviceOptions?: ServiceOptions)`: `number` — `serviceOptions.expectedVersion`, checked; only a synchronized model has a version
- `assertVersion(id: string, stored: any, expectedVersion: number)`: `void` — The early answer to a conditional change on a record that already has another version
- `versionConflict(id: string)`: `never`
- `syncAccessSnapshot(stored: Record<string, any>)`: `Record<string, any>` — The tenant and scope fields of a stored record as they are BEFORE a write — taken before `mergePlain()`, which
- `async reportSyncAccessMove(stored: Record<string, any>, written: Record<string, any>)`: `Promise<void>` — Tell the sync module that this write took a synchronized record away from users who could see it: moved to
- `reportSyncChange(records: Record<string, any>[])`: `void` — Tell the sync module that a write of a synchronized record succeeded, so the subscribers of its hints learn of it
- `syncChanged(created: R)`: `R` — `reportSyncChange()` for a created record, which it answers
- `async removeOrTombstone(id: string, expectedVersion: number)`: `Promise<void>` — Delete through the store: a synchronized model's record becomes a tombstone (conditional on `expectedVersion`),
- `async deleteForce(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Delete item via ID without checks or restrictions
- `async deleteRaw(id: string, serviceOptions?: ServiceOptions)`: `Promise<Model>` — Delete item via ID without checks, restrictions or preparations
- `async pushToArray(id: string | Types.ObjectId | { id?: any; _id?: any; }, field: string, items: any, options?: { $slice?: number; $position?: number; $sort?: Record<string, 1 | -1>; })`: `Promise<void>` — Append items to an array field without loading the full array.
- `async pullFromArray(id: string | Types.ObjectId | { id?: any; _id?: any; }, field: string, condition: any)`: `Promise<void>` — Remove items from an array field.
- `async processQueryOrDocument(queryOrDocument: Document<Types.ObjectId, any, any, Record<string, any>, {}> | Document<Types...., serviceOptions?: ServiceOptions)`: `Promise<T>` — Execute, populate and map Mongoose query or document(s) with serviceOptions
- `assertMongooseStore(method: string)`: `void` — Refuse an API that only exists on MongoDB when the main model is stored elsewhere. The Mongoose model may still

**Variants:** Each method has three variants:
- `method()` — Standard: applies `securityCheck()`, respects permissions
- `methodForce()` — Bypasses `securityCheck()`, still applies input validation
- `methodRaw()` — Direct database access, no security or validation

## Core Modules

| Module | Docs | Path |
|--------|------|------|
| `ai` | README, CHECKLIST | `src/core/modules/ai/` |
| `api-token` | README, CHECKLIST | `src/core/modules/api-token/` |
| `audit-log` | README | `src/core/modules/audit-log/` |
| `auth` | README | `src/core/modules/auth/` |
| `better-auth` | README, CHECKLIST | `src/core/modules/better-auth/` |
| `download-ticket` | README, CHECKLIST | `src/core/modules/download-ticket/` |
| `error-code` | CHECKLIST | `src/core/modules/error-code/` |
| `file` | README, CHECKLIST | `src/core/modules/file/` |
| `health-check` | — | `src/core/modules/health-check/` |
| `hub` | README, CHECKLIST | `src/core/modules/hub/` |
| `mail-outbox` | README | `src/core/modules/mail-outbox/` |
| `migrate` | README | `src/core/modules/migrate/` |
| `permissions` | README, CHECKLIST | `src/core/modules/permissions/` |
| `sync` | README, CHECKLIST | `src/core/modules/sync/` |
| `system-setup` | README, CHECKLIST | `src/core/modules/system-setup/` |
| `tenant` | README, CHECKLIST | `src/core/modules/tenant/` |
| `throttler` | README | `src/core/modules/throttler/` |
| `tus` | README, CHECKLIST | `src/core/modules/tus/` |
| `user` | — | `src/core/modules/user/` |

## Errors & Status Codes

One 401/403 policy across all permission layers (role guards, tenant guard, `check()`,
`checkRestricted()`, model `securityCheck()`):

| Situation | Status | Message |
|-----------|--------|---------|
| Requester is **not authenticated** | **401** | `ErrorCode.UNAUTHORIZED` |
| Requester **is authenticated** but lacks a right | **403** | `ErrorCode.ACCESS_DENIED` |
| `S_NO_ONE` (locked for everyone, even admins) | **403 always** | `ErrorCode.ACCESS_DENIED` |

Never hand-roll the decision — use `accessDeniedException(user)`. It returns the **native**
`ForbiddenException` / `UnauthorizedException`, so `instanceof` checks and `@Catch(...)` filters
in consuming projects keep working.

### Exported error helpers

| Export | Purpose | Path |
|--------|---------|------|
| `ExpiredRefreshTokenException` | Exception for expired refresh token | `src/core/modules/auth/exceptions/expired-refresh-token.exception.ts` |
| `ExpiredTokenException` | Exception for expired token | `src/core/modules/auth/exceptions/expired-token.exception.ts` |
| `InvalidTokenException` | Exception for invalid token | `src/core/modules/auth/exceptions/invalid-token.exception.ts` |
| `LegacyAuthDisabledException` | Exception thrown when Legacy Auth endpoints are accessed but disabled | `src/core/modules/auth/exceptions/legacy-auth-disabled.exception.ts` |
| `accessDeniedException()` | Creates the access error that matches the requester's auth state (RFC 9110, mirrors RolesGuard): | `src/core/common/exceptions/access-denied.exception.ts` |

## Key Source Files

| File | Purpose |
|------|---------|
| `src/core.module.ts` | CoreModule.forRoot() — module registration |
| `src/core/common/interfaces/server-options.interface.ts` | All config interfaces |
| `src/core/common/interfaces/service-options.interface.ts` | ServiceOptions interface |
| `src/core/common/services/crud.service.ts` | CrudService base class |
| `src/core/common/services/config.service.ts` | ConfigService (global) |
| `src/core/common/decorators/` | @Restricted, @Roles, @CurrentUser, @UnifiedField |
| `src/core/common/helpers/route-roles.helper.ts` | resolveRouteRoles() — how class and handler @Roles() combine for every guard (security.routeRoles) |
| `src/core/common/helpers/route-self.helper.ts` | grantsSelf() / routeTargetId() — S_SELF on a route, one rule for all three guards |
| `src/core/common/exceptions/` | accessDeniedException — the 401/403 policy |
| `src/core/common/interceptors/` | CheckResponse, CheckSecurity, ResponseModel |
| `src/core/common/helpers/process-diagnostics.helper.ts` | installProcessDiagnostics() / handleFatalBootstrapError — opt-in, wire into your own main.ts |
| `docs/REQUEST-LIFECYCLE.md` | Complete request lifecycle |
| `docs/security-overrides.md` | pnpm overrides are NOT inherited — which entries your project still needs |
| `.claude/rules/` | Detailed rules for architecture, security, testing |
