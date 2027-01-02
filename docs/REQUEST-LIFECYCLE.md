---
title: "Request Lifecycle & Security Architecture"
description: "The complete lifecycle of a request through @lenne.tech/nest-server: REST and GraphQL flows, every security mechanism, and how CrudService and the Safety Net work together."
---

This document explains the complete lifecycle of a request through `@lenne.tech/nest-server`, covering both REST and GraphQL flows, all security mechanisms, and the interaction between CrudService and the Safety Net.

> **Audience:** Developers and AI agents building on nest-server who want to understand what features are available, how data flows, where security is enforced, and how to use or extend the framework correctly.

---

## Table of Contents

- [Features Overview](#features-overview)
- [Architecture Overview](#architecture-overview)
- [Request Flow Diagram](#request-flow-diagram)
- [Phase 1: Incoming Request](#phase-1-incoming-request)
- [Phase 2: Authorization & Validation](#phase-2-authorization--validation)
- [Phase 3: Handler Execution](#phase-3-handler-execution)
- [Phase 4: Response Processing](#phase-4-response-processing)
- [CrudService.process() Pipeline](#crudserviceprocess-pipeline)
- [Safety Net Architecture](#safety-net-architecture)
- [Decorators Reference](#decorators-reference)
- [Model System](#model-system)
- [REST vs GraphQL Differences](#rest-vs-graphql-differences)
- [Configuration Reference](#configuration-reference)
- [NestJS Documentation Links](#nestjs-documentation-links)

---

## Features Overview

`@lenne.tech/nest-server` extends NestJS with a complete application framework for GraphQL + REST APIs with MongoDB. The following sections list **all features** available out of the box.

### Core Module

The `CoreModule` is a dynamic module that bootstraps the entire framework:

| Feature | Description |
|---------|-------------|
| **GraphQL Integration** | Apollo Server with auto-schema generation (disable via `graphQl: false`) |
| **MongoDB Integration** | Mongoose ODM with automatic connection management |
| **Dual API Support** | GraphQL and REST in the same application |
| **Security Pipeline** | 4 global interceptors, global validation pipe, middleware stack |
| **Mongoose Plugins** | Auto-registration of ID, password, audit, and role guard plugins |
| **GraphQL Subscriptions** | WebSocket support with JWT/session authentication (cluster-wide when `redis` is configured — see the Subscriptions row under GraphQL Features) |
| **Central Redis (optional)** | `CoreRedisService` — globally provided **and exported** by `CoreModule`, always present but **inert unless `redis` is configured** ("presence implies enabled"). Injected with `@Optional()`; every consumer keeps a process-local fallback. One service serves all features: shared client (`getClient()`), one cached subscriber (`getSubscriber()` — a subscribing client cannot run commands), dedicated connections (`createClient(label)`); all tracked and quit on shutdown. Keys are namespaced by the framework per key via `key(...)`, **not** through ioredis's own `keyPrefix` (that would collide with BullMQ's prefix). Requires the OPTIONAL peer `ioredis` — configured but missing **fails the boot**. Switches on: exact cross-replica rate limits, cron deduplication, `CoreRedisPubSub` as `PUB_SUB`, tenant-cache invalidation broadcast, Better-Auth user-cache (roles/verification) invalidation broadcast, Hub collector mirroring, MCP session registry |
| **Central S3 (optional)** | `CoreS3Service` — globally provided **and exported** by `CoreModule`, inert unless `s3` is configured *and* names a `bucket` (a bucket-less block is ignored with a warning). Backs `file.storage: 's3'` and TUS staging (`tus.s3Staging`). Requires the OPTIONAL peers `@aws-sdk/client-s3` (+ `@aws-sdk/s3-request-presigner` for `presignedDownloads`) — configured but missing **fails the boot**. `@aws-sdk/lib-storage` (optional) uploads streams of unknown length in parts; without it they are buffered in memory, with one boot warning. Since 12.8.9 the client runs on its own agents (`s3.maxSockets` 200, `connectionTimeoutMs`, `socketTimeoutMs`), every body from `getObject()` is idle-guarded (`s3.downloadIdleTimeoutMs`, `guardIdleStream()`), and an exhausted socket pool is logged as an ERROR once per minute (`getSocketPoolStats()`) |
| **Configuration System** | `config.env.ts` with ENV variables, `NEST_SERVER_CONFIG` JSON, `NSC__*` prefixes |
| **Cookie Handling** | Enabled by default (`cookies: true`), configurable via `ICookiesConfig` with `exposeTokenInBody` option |
| **Body Parser Limits** | `bodyParser.json.limit` / `bodyParser.urlencoded.limit` (default 100 kB each, body-parser's own). Applied in place to the parsers NestJS registers, so they hold under `Test.createTestingModule()` too. Every 413 is answered with `#LTNS_0304` plus size and limit, and logged with the route and the config key — see [0d. Body parsers](#0d-body-parsers) |
| **Unified CORS** | Single `cors` config propagates to GraphQL, REST, and BetterAuth layers |
| **Dual Auth Modes** | IAM-Only (BetterAuth) or Legacy+IAM for migration periods |

### Authentication & Authorization

#### BetterAuth Module (recommended)

Modern OAuth-compatible authentication with plugin architecture:

| Feature | Description |
|---------|-------------|
| **Session Management** | Secure session-based auth with automatic token rotation |
| **JWT Tokens** | Stateless API authentication (plugin) |
| **2FA / TOTP** | Two-factor authentication (plugin): authenticator app (`twoFactor.totp`, on), and since 12.20.1 sign-in codes by e-mail (`twoFactor.otp`, off unless configured), mailed by `CoreBetterAuthEmailVerificationService.sendTwoFactorOtpEmail()` from the plugin's `sendOTP`, stored encrypted, withheld from users with an authenticator app and from locked accounts; enabling it creates the two-factor record Better-Auth keeps its account lockout and backup codes on (`twoFactorOtpRecordPlugin()`), so both apply to e-mail-only users |
| **Passkey / WebAuthn** | Passwordless authentication (plugin). A client without cookies gets a `challengeId`: `CoreBetterAuthApiMiddleware` reads the challenge token from the cookie Better-Auth sets (named by the instance: `iam.better-auth-passkey` by default), stores the mapping in the database and injects the cookie again on verify |
| **Social Login** | OAuth providers: Google, GitHub, Apple, Discord, etc. (plugin) |
| **Email Verification** | Configurable email verification flow |
| **Sign-Up Validation** | Custom validation hooks for registration |
| **Path Guard** | `CoreBetterAuthPathGuardMiddleware`, the first middleware under the Better-Auth base path (always registered): a path with a `.` / `..` segment (also `%2e`-encoded), a backslash, an encoded `/` / `\` or a `#` is refused with 400 (`#LTNS_0305`) before the rate limiter, the controller routes or the forwarding read it. Every check there reads the path as sent while Better-Auth routes the resolved one, so without the guard `/iam/callback/../sign-in/email` was skipped by the limiter as a callback and ran as a sign-in (12.3.0) |
| **Rate Limiting** | Per-endpoint rate limits (`betterAuth.rateLimit`, configurable). Counters live behind a `RateLimitStore`: `RedisRateLimitStore` when `redis` is configured, so `max` is enforced **exactly across replicas** instead of `max × replicas`; otherwise the process-local `InMemoryRateLimitStore` as before. `check()` / `reset()` / `clear()` are **async** since 11.33.0. On a Redis outage it degrades to the in-memory counter and logs once per transition — never a 500, never "allowed". Counters are keyed on `request.ip`, which Express derives from `X-Forwarded-For` only as far as `trust proxy` allows — set `trustProxy` (§ServerOptions) behind a reverse proxy or every client resolves to the proxy and shares ONE bucket; unset with a limiter enabled, a deployment refuses to start (12.25.0) and `local` / `ci` / `e2e` log a boot warning |
| **Cross-Subdomain Cookies** | Automatic cookie domain configuration |
| **Organization / Multi-Tenant** | Teams and organization management (plugin) |
| **3 Registration Patterns** | Zero-config, overrides parameter, or manual (`autoRegister: false`) |

#### Legacy Auth Module (backward compatible)

JWT-based authentication for existing projects:

| Feature | Description |
|---------|-------------|
| **JWT Authentication** | Bearer token auth with Passport strategies |
| **Refresh Tokens** | Automatic token renewal |
| **Sign In / Sign Up / Logout** | GraphQL mutations + REST endpoints |
| **Rate Limiting** | Configurable per-endpoint rate limits (`auth.rateLimit`). Same `RateLimitStore` selection, async signatures and Redis-outage degradation as the BetterAuth row above (namespace `legacy-auth`) |
| **Legacy Endpoint Controls** | Legacy endpoints are OFF unless `auth.legacyEndpoints.enabled: true` (default flipped in 11.38.0 — it was an opt-out, it is now an opt-in). `CoreLegacyAuthDeprecationInitializer` reports the state and the IAM migration progress at boot |
| **Migration Tracking** | `betterAuthMigrationStatus` query for monitoring |

#### Role System

| Feature | Description |
|---------|-------------|
| **Real Roles** | `ADMIN` (stored in `user.roles`) |
| **System Roles** | `S_USER`, `S_VERIFIED`, `S_CREATOR`, `S_SELF`, `S_EVERYONE`, `S_NO_ONE` (runtime-only, never stored) |
| **Hierarchy Roles** | Configurable via `multiTenancy.roleHierarchy` (default: `member`, `manager`, `owner`). Level comparison: higher includes lower. Use `DefaultHR` or `createHierarchyRoles()`. |
| **Method-Level Auth** | `@Roles()` decorator on resolvers/controllers |
| **Field-Level Auth** | `@Restricted()` decorator on model properties |
| **Membership Checks** | `@Restricted({ memberOf: 'teamMembers' })` |
| **Input/Output Restriction** | `@Restricted({ processType: ProcessType.INPUT })` |

### Security Features

| Feature | Description |
|---------|-------------|
| **Input Whitelisting** | `MapAndValidatePipe` strips/rejects unknown properties |
| **Primitive Parameter Types** | `MapAndValidatePipe` answers 400 (`#LTNS_0306`) to an object at a parameter declared `string` / `number` / `boolean` — the shape of a MongoDB operator (12.8.0) |
| **String Cookies Only** | `StringCookiesMiddleware` removes non-string values (cookie-parser's `j:` JSON) from `req.cookies` before any middleware or guard reads them (12.8.0) |
| **Input Validation** | `class-validator` integration via `@UnifiedField()` |
| **Password Hashing Plugin** | Automatic BCrypt hashing on all Mongoose write operations |
| **Role Guard Plugin** | Prevents unauthorized role escalation at database level |
| **Audit Fields Plugin** | Automatic `createdBy`/`updatedBy` tracking |
| **Response Model Interceptor** | Auto-converts plain objects to CoreModel instances |
| **Security Check Interceptor** | Calls `securityCheck()` + removes secret fields |
| **Response Filter Interceptor** | Enforces `@Restricted()` field-level access |
| **Translation Interceptor** | Applies `_translations` based on `Accept-Language` |
| **CastError Filter** | `MongooseCastErrorFilter` (`APP_FILTER`, 11.42.16): a malformed id from a route parameter answers 404, one from the query string or an update/filter body 400, instead of an unhandled 500 (a create body raises `ValidationError` and stays a 500); a cast failure on a value the request does not contain stays a 500. See "Malformed ids: 404 / 400, not 500" below |
| **Error log masking** | What Nest and the framework's filters log for an error carries no credentials and no quoted values (12.25.0, `security.maskErrorLogs`, `errorForLog()`); response and thrown error stay as they are |
| **Deployment checks** | Every environment except `local` / `ci` / `e2e` refuses to start with a public, short or reused secret (`security.secretCheck`) and with an IP-keyed rate limit while `trustProxy` is undecided (12.25.0) |
| **Database Unavailable Filter** | `DatabaseUnavailableFilter` (`APP_FILTER`, 12.16.0): an error that means the database is unreachable (restart, step-down, reset connection) answers 503 `ErrorCode.DATABASE_UNAVAILABLE`, with `Retry-After` where repeating is safe, wherever it was thrown; the authentication layer rethrows such errors instead of reading them as "no session". See "Database outages: 503, not 401 or 500" below |
| **Secret Fields Removal** | Configurable fallback removal of password, tokens, etc. |
| **RequestContext** | `AsyncLocalStorage`-based context for current user in Mongoose hooks. `fromRequest` (11.42.0) marks a context created for a CLIENT operation (HTTP middleware, GraphQL WebSocket), so service-level checks such as `assertTenantRole()` tell an anonymous request apart from system work |
| **Query Complexity** | GraphQL query complexity analysis to prevent DoS |
| **Tenant Isolation** | Header-based multi-tenant isolation with membership validation (opt-in) |
| **Tenant Guard** | `CoreTenantGuard` validates tenant membership — and, with `multiTenancy.isTenantActive` (11.42.0), that the tenant is not deactivated; system roles (`S_EVERYONE`, `S_USER`, `S_VERIFIED`) are checked as OR alternatives before real roles; hierarchy roles (`@Roles(DefaultHR.MEMBER)`), `@SkipTenantCheck()`, BetterAuth auto-skip (`betterAuth.skipTenantCheck`). It runs AFTER the role guard (4 → 4b below); where registration order puts it first — `CoreModule` registers it ahead of a project's `AuthModule`, so with legacy JWTs nobody is identified yet — it lets the application's role guard (`ROLE_GUARD` token) identify the caller first |
| **Tenant Plugin Safety Net** | Mongoose tenant plugin refuses a tenant-schema access without valid tenant context: 401 for a client operation nobody is signed in to (an expired session included — 12.11.3), 403 for a signed-in caller and for server work. Its post hooks (`find`, `findOne`, `findOneAnd*`) additionally check every RETURNED row (`assertRowsInTenantScope()`): a row of a tenant outside the caller's scope withholds the whole result with 403. The decisions live in `common/persistence/policies/tenant.policy.ts`, which every data store shares |
| **Data Store** | `DataStore<T>` (`common/persistence/`) is the database-neutral port below the CrudService pipeline; every `ModuleService` has one (`this.dataStore`, derived from `mainDbModel`, or passed as `dataStore`). On MongoDB it runs through Mongoose model methods, so every plugin fires. On PostgreSQL (`SqlDataStore`, phase 1) the same pipeline runs on plain records: before every statement the store applies the policies the plugins call (tenant filter and stamping, safety net, audit, password, role guard, system roles), the statement runs in its own transaction with the request's tenant scope so FORCED row-level security binds it (a query without a scope fails with 42501 → 403), and every returned row passes the tenant row check. References populate with one batched `id $in` read through the target model's store. Mongoose-only APIs (`aggregate`, `getModel`, native collection/connection) refuse on a SQL-stored model, and so does the Mongoose model itself (every data method of a model routed to SQL throws a named error). Since phase 2 the core's own models — users, tenant memberships, API tokens — are registered this way and their services run on the routed store; the port gained `updateOne` / `deleteOne` (atomic first match), `updateMany`, `deleteMany` and `updateById(…, { timestamps: false })`. Since phase 3 Better-Auth follows the user model: with the users on a SQL source (PostgreSQL; MySQL / MariaDB since 12.1.1) it runs its own Kysely adapter on that source's application pool, one `users` row per user, and the framework's reads of Better-Auth's data (session lookup by token in the middleware, token service, JWKS, passkey challenge mappings, e-mail-verified hook, user mapper, system setup, migration status, the MCP OAuth subject's roles) go through `BetterAuthSqlStore` — see `.claude/rules/better-auth.md` §11. Since phase 4 the AI module (eleven models, MCP OAuth clients, codes and refresh tokens) and the S3 / filesystem file metadata (`fileMetadataCollection()`, used by the file service, the TUS hand-off and the Hub) follow their routed store too; the port gained `sum()` and `find(…, { exclude })`, and an expiry sweep removes expired rows of TTL models and expired Better-Auth sessions on SQL, where no TTL index does. `CorePersistenceModule.forFeature()` + `@InjectStore()` register and inject the store; the `database` configuration routes each model to its source. Since phase 5 (12.1.0) MongoDB's libraries are optional peers: the core reaches them through `common/persistence/mongo/` (decorators that record the declaration and apply `@nestjs/mongoose`'s where installed, tokens, ObjectIds, GridFS), `CoreModule` connects MongoDB only when a source uses it, `forFeature()` provides the model tokens itself (a stand-in that refuses data access where no MongoDB is connected), and `database: false` runs without any database; the port gained `find(…, { sample })`, and the SQL update compiler skips a field given as `undefined` as Mongoose does |
| **API Tokens** | `apiTokens` config (opt-in): USER tokens act as their user without global roles; TENANT tokens (multi-tenancy only) act with the lowest tenant role in their own tenant. `CoreApiTokenMiddleware` authenticates `Authorization: Bearer` / `x-api-key`; every guard denies a token unless the route declares `@ApiTokenScopes()`. Signed short-lived assertions for embedded pages. See `src/core/modules/api-token/README.md` |
| **Rate limit for project routes** | `throttler` config (opt-in, 12.12.0, DEV-4431) on top of `@nestjs/throttler`: `CoreThrottlerGuard` is registered as the FIRST global guard, so an over-limit client gets 429 + `Retry-After` (`#LTNS_0020`) before authentication runs — also on a route that would answer it 401. It resolves the request like the role guards (`resolveGuardRequest()`: REST, GraphQL over HTTP, agent calls in a request); only a call without any request (a request-less agent call) is not counted. Counted per `request.ip` (follows `trustProxy`, IPv6 by /64); a request without an address — a GraphQL operation over the WebSocket, an HTTP request whose client already closed the connection — per signed-in user, else by the WebSocket's upgrade address, else in one shared bucket, never uncounted. `routes: 'decorated'` (default) limits only routes whose method or controller carries `@Throttle()`; `'all'` every route unless `@SkipThrottle()`. Counters in memory, Redis (default with `redis`) or the project's database through the persistence layer (`storage: 'database'`, MongoDB or SQL, exact across replicas); an outage of the shared store falls back to memory. CORS exposes `Retry-After` and `X-RateLimit-*` (`buildCorsConfig()`, 12.12.1), so an app on another origin can read the wait time. See `src/core/modules/throttler/README.md` |

### Data & CRUD

| Feature | Description |
|---------|-------------|
| **CrudService** | Abstract CRUD with `process()` pipeline (input/output security) |
| **Filtering** | `FilterArgs` with comparison operators (`eq`, `ne`, `gt`, `in`, `contains`, etc.). Fields the caller may not read are refused in filter and sort, owner-readable ones limit the result to the caller's records (12.25.0, `security.filterFieldRestrictions`) |
| **Pagination** | `PaginationArgs` with `limit`/`offset`, returns `PaginationInfo` |
| **Sorting** | `SortInput` with `ASC`/`DESC` |
| **Population** | `@GraphQLPopulate()` for automatic relation loading |
| **Field Selection** | GraphQL field selection drives Mongoose population |
| **Aggregation** | Pipeline support via CrudService |
| **Bulk Operations** | Batch create/update/delete |
| **Force Mode** | `force: true` bypasses all security checks |
| **Raw Mode** | `raw: true` skips prepareInput/prepareOutput |
| **Audit Log** | `auditLog` config (opt-in, 12.12.0, DEV-4432): `CrudService.create()` / `update()` / `delete()` (and their `Force` / `Raw` variants, `CoreUserService.create()`) report every successful write of a model carrying `@Audited()` or named in `auditLog.models` to the listener in `common/persistence/audit-log.registry.ts` — after the write, inside `process()`. An entry holds action, model, record id, user, time and the NAMES of the fields set (create) or changed (update: compared before and after the merge; an update that changed nothing leaves no entry) — never a value. Without the configuration no listener is registered and the report is one `undefined` check. A failed audit write is logged, never thrown. Readable by admins (`GET /audit-log`), hourly retention purge under a lease, `importEntries()` for entries of another system. See `src/core/modules/audit-log/README.md` |
| **Synchronized models** | `@PersistedModel({ sync })` (offline sync, 12.x): the store writes `version`, `deletedAt` and the change position on every write path (on MongoDB through `mongo/sync-schema.plugin.ts`, applied to these schemas only); `CrudService.delete()` and every port delete leave a tombstone, reads leave tombstones out unless `includeTombstones`, and `ServiceOptions.expectedVersion` makes `update()` / `delete()` one conditional statement (409 `VersionConflictError` on another version). Unique indexes apply to live records only. With the `sync` configuration (12.2.0) the sync module serves `GET/POST /sync/{model}` for models whose CrudService carries `@SyncService()`: `@Roles(S_USER)` on the route, the model's `sync.roles` passed as `serviceOptions.roles` on every CrudService call, every pulled record through `securityCheck()`, a header-less request scoped to the caller's memberships, the 410 resync body written by the controller itself (`src/core/modules/sync/README.md`). Change hints (`GET /sync/hints`, SSE, and the GraphQL subscription `syncHint`) carry `{ model, at }` only, sent from the CrudService's create / update / delete of such a model and delivered to a subscriber only with the model's pull roles and access to the tenant of the change; the SSE stream registers with the WebSocket re-check registry; opened with a Better-Auth credential it is re-checked in place and stays open while the rights are unchanged (12.11.0), otherwise it ends on every invalidation or re-check, so the client reconnects with its current rights. An hourly purge removes tombstones past `sync.retention.tombstonesDays` after moving the retention horizon past them. What a client must delete on logout is in the module's `SECURITY.md`. See `.claude/rules/persistence.md` → "Synchronized models" |

### Models & Inputs

| Feature | Description |
|---------|-------------|
| **CoreModel** | Base class with `map()`, `securityCheck()`, `hasRole()` |
| **CorePersistenceModel** | Adds `id`, `createdAt`, `updatedAt`, `createdBy`, `updatedBy` |
| **CoreInput** | Base input type for validation |
| **@UnifiedField()** | Combines `@Field()`, `@ApiProperty()`, `@IsOptional()` in one decorator |
| **Nested Validation** | Recursive object/array validation via `nestedTypeRegistry` |
| **Exclude/Include** | `@UnifiedField({ exclude: true/false })` for inheritance control |

### Custom Decorators

| Decorator | Purpose |
|-----------|---------|
| `@Roles(...roles)` | Method-level authorization (includes JWT auth) |
| `@Restricted(...roles)` | Field-level access control |
| `@CurrentUser()` | Inject authenticated user (REST + GraphQL) |
| `@UnifiedField(options)` | Combined schema, validation, and API metadata |
| `@GraphQLPopulate(config)` | Mongoose populate configuration |
| `@GraphQLServiceOptions()` | Service options injection (GraphQL) |
| `@RestServiceOptions()` | Service options injection (REST) |
| `@ResponseModel(Model)` | REST response type hint for auto-conversion |
| `@Translatable()` | Multi-language field metadata |
| `@CommonError(code)` | Error code registration |
| `@SkipTenantCheck()` | Opt out of CoreTenantGuard validation on a method (not for tenant-restricted API tokens — they stay bound) |
| `@ResolveTenantSelection()` | After access was granted, establish the tenant on a route without header: header → `multiTenancy.selectionCookie` → the only membership, each through an active membership (12.13.0; on the file controller and resolver) |
| `@ApiTokenScopes(...scopes)` | Open a route/class to API tokens holding one of the scopes; tokens are denied everywhere else |
| `@ApiMethods(...methods)` | Swagger only (11.42.9): the HTTP methods an `@All()` handler actually serves — `setupSwagger()` documents those instead of all eight. No runtime effect |

### File Handling

| Feature | Description |
|---------|-------------|
| **File Module** | Upload/download with MongoDB GridFS storage |
| **REST Endpoints** | `GET /files/id/:id`, `GET /files/:filename` (core, gated by `file.downloadRoles`, default ADMIN); `POST /files/upload`, `DELETE /files/:id` (project-specific). Since 12.8.9 the download routes answer after the rights check: weak `ETag` + `If-None-Match` → `304` without a store read, `Cache-Control` per `file.downloadCaching`, `Content-Length`; the store request carries an abort signal (`downloadAbortSignal()`) and is opened through `openDownloadStream()` (exported since 12.9.2: a gone client is `RESPONSE_GONE`, never an error), delivery goes through `pipeFileToResponse()` (releases the source when the client goes), every stream is idle-guarded (`file.downloadIdleTimeoutMs`), and a store that gives no connection in time answers `503` + `Retry-After`. Since 12.9.3 a `Range` request is answered from every store with `206` + `Content-Range` (one range; `416` + `Content-Range: bytes */<length>` past the end; several ranges or `If-Range` get the whole file), through `resolveDownloadRange()` → `getFileStream(id, { range })` → `setDownloadRangeHeaders()`, which a project's own route uses the same way |
| **GraphQL Endpoints** | `getFileInfo` (`file.downloadRoles`), `uploadFile` / `uploadFiles` (`file.uploadRoles`), `deleteFile` (`file.deleteRoles`) — all default ADMIN |
| **File access control** | Roles are the coarse filter; per-file rules go in `CoreFileService.checkRights()` using metadata written at upload time. Cover BOTH the `id` and the `filename` branch — the filename route authorizes on the by-name lookup alone when presigned S3 downloads are on, and `deleteFileByName()` always does. Working reference: `src/server/modules/file/file.service.ts` (with `file.downloadRoles: [S_USER]` in `src/config.env.ts`, so the rule is actually reached). Both file classes carry `@SkipTenantCheck()` — GridFS is not tenant-scoped — and `@ResolveTenantSelection()` (12.13.0), so `file.access: 'tenant'` gets the request's tenant also for an `<img>` (selection cookie) |
| **TUS Module** | Resumable uploads via tus.io protocol (creation, termination, expiration), gated by `tus.roles` (default `S_USER`); `OPTIONS` stays public for the CORS preflight. Records owner and, with `multiTenancy` only, the validated tenant at upload creation; a custom service plugs in via `TusModule.forRoot({ service })`. Configured by `TusModule.forRoot({ config })`, else the server config's `tus` key (11.42.9+). Switched-off `creation` / `termination` answer 501 (enforced by `CoreTusService`, not `@tus/server`); upload URLs follow the path the upload was created at. The response that completes an upload carries the stored file's ID as `X-File-Id` (11.42.13+, listed in `Access-Control-Expose-Headers`) — the last segment of the TUS URL is the upload id, not the file id. `GET` on a tus route answers 404 (12.25.2+, `CoreTusService.refuseDownload()`): files are served by the file module only |
| **GridFS Migration** | Completed TUS uploads auto-migrate to GridFS |
| **CORS Support** | Automatic CORS headers for browser uploads |

### AI Assistant Module

| Feature | Description |
|---------|-------------|
| **AI Module** | Prompt orchestrator (auto + plan mode), DB-backed LLM connections, tool registry |
| **REST Endpoints** | `GET /ai/status` (public, `{ mcp }`; the route does not exist while the module is off, so it answers 404 — 12.3.1), `POST /ai/prompt`, `POST /ai/stream` (SSE), `POST /ai/chat` (12.19.0, AI SDK UI message stream v1 for `useChat()`; only the last user message is read from the client); `GET/POST/PUT/DELETE /ai/connections*`, `/ai/connections/available`, `/ai/connections/select`, `/ai/connections/preferences*`, `/ai/conversations*`, `/ai/interactions*`, `/ai/budget-limits*`, `GET /ai/usage` |
| **GraphQL Endpoints** | `aiPrompt`, `aiAvailableConnections`, `aiSetUserConnection`, connection/preference/conversation/interaction/budget queries + mutations, `aiUsage` |
| **MCP Server** | Streamable HTTP at `ai.mcp.path` (default `/mcp`, 12.18.0) and the `/ai/mcp` alias; every request authenticated first, then routed by revision — 2026-07-28 to `@nestjs/mcp` (`CoreAiMcpModernService`: stateless, tools registered under its `@Roles(S_USER)`, per-request `filter` by `forUser()`, a project's own `@Tool()` / `@Resource()` / `@Prompt()` only with `@Roles()` and only while no project `McpModule` is imported, MRTR confirmation with a signed `requestState`, with `ai.mcp.tasks` (12.19.0) the Tasks extension — a long `tools/call` answered with a task handle, `tasks/get` / `tasks/update` / `tasks/cancel` checked like every request and bound to the user and tenant that created the task; with `ai.mcp.skills` (12.19.4) the Skills extension — `skills/list`, `skills/get` and `resources/read` of the project's skills folder, each skill only for users whose roles satisfy its `metadata.roles`), 2025 to the SDK v1 transport; HTTP+SSE of 2024-11-05 opt-in (`ai.mcp.sse`); Server Card at `<endpoint>/server-card`. On the 2025 path: `POST/GET/DELETE` (Bearer auth; with `ai.mcp.stateless` (12.3.0+) a server and transport per POST, no session, GET / DELETE 405, so any replica answers; `tools/call` runs the admin's tool policies, `authorize()` and the elicitation confirmation (12.3.0+) — refused for tools needing confirmation in stateless mode); a user the controller resolves itself (the OAuth access token, which only this controller accepts, after the guards ran without a user) gets `req.user` and the tenant the header names from an active membership only, through `CoreTenantGuard.resolveMembershipContext()` (11.43.3) — or, for a token bound at the consent (`ai.mcp.tenantBinding`, 12.17.0), its bound tenant, re-checked on every request (removed member, inactive tenant or a header naming another tenant: 403); what a `tools/call` answer carries beyond the sanitized JSON text, and MCP Apps (`resources/read`), only as far as `ai.mcp.resultTypes` allows (12.17.0); with `ai.mcp.oauth` an OAuth 2.1 router (`/.well-known/*`, `/authorize`, `/token`, `/register`) that `CoreAiMcpOAuthInitializer` mounts during `app.init()` — an Express router behind the Nest middleware and routes, ahead of Nest's not-found handler, so guards and interceptors do not run for it; `/authorize` answers with a built-in consent page (the Better-Auth session from the middleware is the user; Allow is a CSRF-bound POST); `ai.mcp.roles` / an overridden `mayUseMcp()` (12.8.6+) decide who may use MCP at all, checked on every `/ai/mcp` request whatever the credential (403), on the consent route (refusal notice, 403) and on `/token` (`invalid_grant`); a project's own notice on the consent route goes through `sendConsentNotice()`, which applies the same security headers |
| **NestJS AI interop (12.10.0)** | `providerType: 'nestjs-ai'` connections call a model registered in `@nestjs/ai`'s `AiModule.forRoot({ models })` through the AI SDK, wrapped in `@nestjs/resilience` retries + timeout; `LlmProviderFactory.registerAiSdkModel()` runs database-managed connections on an AI SDK model a project builds (with a `fetch` held to `ai.allowedBaseUrlHosts`). Native tools go to the model WITHOUT `execute`, so the AI SDK returns the calls and the module's gates run them. `ai.agentFunctions` offers `@AgentFunction()` methods as tools: the module's gates first, then `@nestjs/ai`'s pipeline with the run's HTTP request (`RequestContext.getRequest()`) as caller. `CoreAiMcpOAuthService.createMcpTokenVerifier()` lets a project's `@nestjs/mcp` endpoint accept the MCP OAuth access tokens issued for it — tokens are bound to their resource (RFC 8707: `resource` at `/authorize` and `/token`, `aud` in the token; `/ai/mcp` refuses one for another resource, tokens from before 12.10.0 are valid at `/ai/mcp` only, an unknown resource is `invalid_target`). The 0.x packages are optional peers, loaded lazily and refused outside their tested range (`AI_SDK_TESTED_RANGES`) |
| **Permission Model** | `S_EVERYONE` for `GET /ai/status` only (no user data, no request input; API tokens refused as on every route without `@ApiTokenScopes()`); `S_USER` for prompt/conversations/available/usage; `ADMIN` for connections/preferences/interactions/budgets; encrypted API keys never leave the server (`securityCheck` + `secretFields`); a prompt continues only the caller's own conversation — a foreign or unknown `conversationId` counts as none, admins included (`CoreAiService.scopeConversation()`, 12.3.0) |

### Email & Templates

| Feature | Description |
|---------|-------------|
| **EmailService** | Multi-provider email sending |
| **Mailjet / Brevo** | API-based email providers |
| **SMTP** | Standard SMTP email sending |
| **SMTP Check** | Opt-in (`email.smtpCheck`, 12.25.1): `CoreSmtpCheckService` signs in to the SMTP server shortly after the start and every 24 hours, sends nothing and logs one line (`mail-check v1 host=… login=… from=… code=…`). Off by default; contacts only the hosts in `email.smtpCheck.hosts` (default `smtp-relay.brevo.com`); each replica checks for itself |
| **TemplateService** | EJS template rendering for emails |
| **Template Inheritance** | Project templates override nest-server fallbacks |
| **Multi-Language** | Locale-aware template resolution (`template-de.ejs` → `template.ejs`) |
| **Mail Outbox** | `mailOutbox` config (opt-in, 12.12.0, DEV-4433): `EmailService.sendMail()` renders the mail, applies the production `jsonTransport` guard and the Hub mailbox, then STORES it (`mail-outbox.registry.ts`) and answers `{ queued: true, outboxId, messageId }` instead of sending; Better-Auth's auth mails take the same path. Every replica delivers due mails, each claimed with one atomic statement (exactly one replica sends it), retried with exponential backoff up to `maxAttempts`, then `failed` (logged, listed at `GET /mail-outbox`, `POST /mail-outbox/:id/retry`). A delivered mail loses its content at once. A call with its own `smtp` transport and Brevo / Mailjet template mails are sent directly. See `src/core/modules/mail-outbox/README.md` |
| **Download Tickets** | `downloadTickets` config (opt-in, 12.19.2): `CoreDownloadTicketService.issue()` stores a ticket (SHA-256 of a 256-bit token, the user, the request's tenant scope — one tenant, the memberships, the admin bypass or none —, a registered producer and its payload) and answers a link; `GET /downloads/<token>` is PUBLIC (`S_EVERYONE`, `@SkipTenantCheck()`) — the guards run, a session that comes along is ignored. The service claims the ticket atomically, loads the user again, asks `mayRedeem()`, re-checks the stored tenant scope against the current memberships through `CoreTenantGuard` (never wider than at issue), sets `req.user` / tenant fields and runs the producer inside `RequestContext.run()` with that user and tenant, so `CrudService`, the Mongoose plugins and RLS decide as for the user. A producer error gives the ticket back; every refusal is 404 `#LTNS_0504` — as an HTML page (`invalidLinkPage`, 12.20.0) when the request prefers `text/html`, the same page for every refusal. See `src/core/modules/download-ticket/README.md` |

### Database & Migration

| Feature | Description |
|---------|-------------|
| **Mongoose Plugins** | ID handling, password hashing, audit fields, role guard |
| **Migration Module** | MongoDB migration state management with cluster locking |
| **Synchronized Migrations** | `synchronizedMigration()` with distributed locks |
| **Migration CLI** | TypeScript-based migration scripts with `getDb()` helper |
| **GridFS Helper** | Direct GridFS file access and migration utilities |

### GraphQL Features

| Feature | Description |
|---------|-------------|
| **Apollo Server** | Full GraphQL server with schema-first or code-first |
| **Custom Scalars** | `Date`, `DateTime` (timestamp), `JSON`, `Any` |
| **Subscriptions** | WebSocket support via `graphql-ws` with auth. The `PUB_SUB` provider is built from a factory: `CoreRedisPubSub` when `redis` is configured (delivery is then cluster-wide), the in-memory `PubSub` otherwise (delivery only to clients connected to the publishing replica). **Constraint once Redis is in play: every published payload must be JSON-serializable** — it crosses the wire as JSON, so `Date`, class instances, `Map`/`Set` and `undefined` do not survive the round trip. An in-process `PubSub` never had this constraint, so a payload that worked on one replica can silently lose fields on a cluster. Publish plain objects and ISO strings |
| **Subscription request context** | Since 11.35.0 `CoreModule` installs a context-aware `execute` / `subscribe` pair (inside `subscriptions`, where `ApolloDriver` forwards it) on all three GraphQL driver builders, so every WebSocket operation runs inside a `RequestContext`. Before that a WS operation had **none** — no Express middleware runs on an upgrade, and `CoreTenantGuard.getRequest()` finds no `req` on a subscription context — and `mongooseTenantPlugin` reads "no context" as "system operation, no filter", so a tenant-scoped read while delivering a subscription message returned EVERY tenant's rows. The tenant comes from the handshake's tenant header **validated against an active membership**, else from the subscriber's memberships; an unresolvable tenant leaves the safety net to refuse the read. The async iterator is wrapped too, not only the subscribe call: graphql-js runs `resolve` / `filter` / field resolvers inside its `next()`. See `.claude/rules/role-system.md` → "Tenant context on non-HTTP transports" |
| **Subscription re-check** | Since 11.42.3 that context is not trusted for the life of the socket. Every connection a `CoreModule` `onConnect` accepts is registered (`registerWsConnection()`) and checked again — at once on an invalidation (tenant guard, role change, password reset, Better-Auth deleting the session), otherwise before the next operation or event once `graphQl.subscriptionRevalidationMs` (30 s) has passed. The check re-runs the handshake's authentication and the tenant resolution; a connection whose rights changed is closed with 4403 (retried by the graphql-ws client, which then reconnects with its current rights) and the event that triggered the check is dropped. HTTP streams (SSE) use the same registry through `registerHttpStream()` (12.11.0): re-checked in place when their Better-Auth credential can be run again, ended on every re-check otherwise. Before, a removed membership, a deactivated tenant, a withdrawn role or a revoked session kept receiving events on an open socket until the client reconnected. See `.claude/rules/role-system.md` → "Open WebSockets" |
| **Complexity Analysis** | Query cost calculation to prevent DoS attacks. Since 12.10.1 `ComplexityPlugin` analyses only the operation Apollo resolved (none resolved: left to execution, which refuses it before coercing a variable), first checks whether its variables coerce (stopping at the first error) and leaves invalid ones to execution, which refuses them with graphql's cap (50), refuses an operation whose fields × declared variables exceed 250,000, computes graphql-query-complexity's number with each fragment evaluated once, and stops at its first error. Before, a document of many operations, a list of invalid items, a fragment spread thousands of times, tens of thousands of variables or thousands of failing arguments each blocked the event loop for seconds from one anonymous request |
| **Enum Registration** | `registerEnum()` helper for GraphQL enum types |
| **Upload Support** | `graphqlUploadExpress()` for multipart file uploads, with the framework's `processGraphQlUploadRequest` (graphql-upload's parser with the GHSA-5vm7-vc2x-p3w2 and GHSA-qwwm-252j-9whw fixes, since 12.10.0; `map` bounded to 64 keys per path and 10,000 entries, path keys and array elements together, since 12.10.1) |

### Development & Operations

| Feature | Description |
|---------|-------------|
| **Health Check Module** | `GET /health-check` (liveness) + GraphQL `healthCheck` query, both public (`@Roles(S_EVERYONE)`), registered by the `healthCheck` config. With `healthCheck.readiness` (12.11.0) also `GET /health-check/ready` (readiness: the checks `readiness.checks` lists, default `database` + `build`; 503 when one is down, and from the first shutdown signal on when `installGracefulShutdown()` handles it). Project checks: extend `CoreHealthCheckService`, override `additionalHealthIndicators(kind)`, pass the subclass as `CoreModule.forRoot(env, { healthCheck: { service } })` |
| **Error Code Module** | Centralized error registry with unique IDs |
| **Permissions Report** | Interactive HTML dashboard, JSON, and Markdown reports |
| **Hub (Operator Cockpit)** | Build-free ADMIN-gated dashboard at `/hub` (config-gated per environment). Adds an optional HTTP trace middleware (registered by `CoreHubModule.configure()` only when traces are enabled), a chaining `Logger.overrideLogger()` delegate for the log buffer, an optional `EmailService` capture hook (`HUB_EMAIL_CAPTURE` token) for the mailbox, and — when the query profiler is enabled — opts the MongoDB driver into `monitorCommands` from `core.module.ts`. See `src/core/modules/hub/README.md`. |
| **Process Diagnostics** | Opt-in process-level exit diagnostics (`installProcessDiagnostics()` + `handleFatalBootstrapError`, `src/core/common/helpers/process-diagnostics.helper.ts`). Wired into `main.ts` — **NOT** into `CoreModule.forRoot()`, because it must run before `NestFactory.create()` and installs a `process.exit(1)` path that must never arm inside `Test.createTestingModule()`. Logs unhandled rejections without crashing (configurable), uncaught exceptions before the exit, non-zero exit codes, and labels SIGTERM/SIGINT/SIGHUP/SIGQUIT as external terminations. Pair with `installGracefulShutdown(server)` — **not** with `server.enableShutdownHooks()`, see the Graceful Shutdown row below |
| **Graceful Shutdown** | `installGracefulShutdown(app)` (`src/core/common/helpers/graceful-shutdown.helper.ts`), wired in `main.ts`. It **REPLACES** `server.enableShutdownHooks()` and must not be used alongside it: with `shutdownDelayMs` set, Nest would register its own listener for the same signals and close the app in parallel with the wait, so the delay silently never happens. At `shutdownDelayMs: 0` (the default) the helper simply *is* `enableShutdownHooks()`, so the single call is correct either way. With a delay it waits **inside the SIGTERM/SIGINT handler, before `close()` is entered** — a NestJS lifecycle hook cannot do this, because `close()` runs `onModuleDestroy` → `beforeApplicationShutdown` → dispose → `onApplicationShutdown`, i.e. a delay in a hook would wait with every module already torn down while the socket still accepts. A second signal cancels the pending wait and closes immediately. Warns above 10 000 ms, capped at 60 000 ms — keep it below the orchestrator grace period (Compose 10 s, Kubernetes 30 s) and below `installProcessDiagnostics()`'s 30 s force-exit |
| **System Setup Module** | Initial admin creation for fresh deployments |
| **Cron Jobs** | `CoreCronJobsService` with timezone/UTC offset support. `rescheduleCronJob(name, schedule)` (12.11.0) changes a registered job's schedule at runtime — local timer and BullMQ scheduler alike; call it on every replica, it is not stored |
| **Model Documentation** | Auto-generated model docs via `ModelDocService` |
| **SCIM Support** | SCIM filtering and query parsing utilities |

### Testing Utilities

| Feature | Description |
|---------|-------------|
| **TestHelper** | API testing helper for GraphQL and REST |
| **Cookie Support** | Session and JWT token testing |
| **Dynamic Ports** | `httpServer.listen(0)` for parallel test execution |
| **Database Cleanup** | Test data management in `afterAll` hooks |

### Configuration Patterns

| Pattern | Use Case | Example |
|---------|----------|---------|
| **Presence Implies Enabled** | Object config = enabled | `rateLimit: {}` enables with defaults |
| **Boolean Shorthand** | Simple toggle | `jwt: true` or `jwt: { expiresIn: '1h' }` |
| **Explicit Disable** | Pre-configured but off | `{ enabled: false, max: 10 }` |
| **Backward Compatible** | Undefined = disabled | No config = feature off |

### Key TypeScript Utilities

| Type | Purpose |
|------|---------|
| `IServerOptions` | Complete framework configuration interface |
| `IServiceOptions` | Service method options (`force`, `raw`, `currentUser`) |
| `PlainObject` / `PlainInput` | Type-safe plain object types |
| `ID` / `IDs` | MongoDB ObjectId or string types |
| `MaybePromise<T>` | Sync or async return type |
| `RequireOnlyOne<T>` | Require exactly one property |

---

## Architecture Overview

nest-server implements **defense-in-depth security** with three complementary layers:

```
+===================================================================+
|                          HTTP Request                              |
+===================================================================+
|                                                                   |
|  Layer 1: Guardian Gates (Middleware -> Guards -> Pipes)           |
|  +------------------+  +-----------+  +--------+  +------------+  |
|  | RequestContext   |  | Roles     |  | Tenant |  | MapAndValid|  |
|  | BetterAuth       |->| Guard     |->| Guard  |->| atePipe    |  |
|  | Middleware        |  |           |  |        |  |            |  |
|  +------------------+  +-----------+  +--------+  +------------+  |
|                                                                   |
|  Layer 2: Application Logic (Controllers/Resolvers -> Services)   |
|  +----------------+  +---------------------------------------+   |
|  | Controller /   |  | CrudService.process()                 |   |
|  | Resolver       |->| prepareInput -> serviceFunc ->         |   |
|  |                |  | processFieldSelection -> prepareOutput |   |
|  +----------------+  +---------------------------------------+   |
|                                                                   |
|  Layer 3: Safety Net (Mongoose Plugins + Response Interceptors)   |
|  +--------------------------+  +------------------------------+   |
|  | Mongoose Plugins         |  | Response Interceptors        |   |
|  |  - Password Hashing      |  |  - ResponseModelInterceptor  |   |
|  |  - Role Guard            |  |  - TranslateResponse         |   |
|  |  - Audit Fields          |  |  - CheckSecurity (secrets)   |   |
|  |  - Tenant Isolation      |  |  - CheckResponse (@Restrict) |   |
|  |   (Safety Net: 401/403)  |  |                              |   |
|  +--------------------------+  +------------------------------+   |
|                                                                   |
+===================================================================+
|                          HTTP Response                            |
+===================================================================+
```

**Key principle:** Layer 2 (CrudService) provides the primary security pipeline. Layer 3 (Safety Net) catches anything that bypasses Layer 2, ensuring security even when developers use direct Mongoose queries.

---

## Request Flow Diagram

The following diagram shows the exact order of execution from HTTP request to response:

```
                    +---------------------+
                    |    HTTP Request      |
                    |    (REST or GQL)     |
                    +----------+----------+
                               |
  +----------------------------v----------------------------+
  |              EXPRESS-LEVEL MIDDLEWARE                    |
  |              (registered in main.ts)                    |
  |                                                         |
  |  0a. cookie-parser  [if cookies enabled, default: yes]  |
  |      - Parses Cookie header into req.cookies            |
  |      - Required for session cookie authentication       |
  |                                                         |
  |  0b. compression  [if configured]                       |
  |      - gzip response compression                        |
  |                                                         |
  |  0c. CORS  [if not disabled]                            |
  |      - credentials: true for the resolved origins       |
  |        (JWT mode too, since 12.7.0)                     |
  |      - Origins from appUrl/baseUrl/cors.allowedOrigins  |
  |      - Propagated to BetterAuth trustedOrigins          |
  |                                                         |
  |  0d. Body parsers: json + urlencoded  [always]          |
  |      - Registered by NestJS in app.init(), limits from  |
  |        bodyParser.*.limit (default 100 kB each)         |
  |      - Over the limit: 413 #LTNS_0304 BEFORE auth and   |
  |        routing, REST and GraphQL alike                  |
  +----------------------------+----------------------------+
                               |
  +----------------------------v----------------------------+
  |              NESTJS MIDDLEWARE CHAIN                     |
  |              (registered in CoreModule.configure())     |
  |                                                         |
  |  1. RequestContextMiddleware                            |
  |     - AsyncLocalStorage context                         |
  |     - Lazy currentUser getter (from req.user)           |
  |     - Accept-Language for translations                  |
  |                                                         |
  |  1b. StringCookiesMiddleware  [12.8.0]                  |
  |     - Drops non-string cookie values (`j:` JSON)        |
  |                                                         |
  |  2. CoreBetterAuthMiddleware                            |
  |     - Skips API-token credentials entirely              |
  |     - Strategy 1: Auth header (JWT/Session)             |
  |     - Strategy 2: JWT cookie                            |
  |     - Strategy 3: Session cookie                        |
  |     - Sets req.user                                     |
  |                                                         |
  |  2c. CoreApiTokenMiddleware  [if apiTokens enabled]     |
  |     - Bearer / x-api-key with the token prefix only     |
  |     - Invalid token or assertion -> 401 on every route  |
  |     - Per-token rate limit -> 429 + Retry-After         |
  |     - Sets req.user (tenant principal / token's user)   |
  |                                                         |
  |  3. graphqlUploadExpress()  [GraphQL only]              |
  |     - Handles multipart file uploads                    |
  |     - processGraphQlUploadRequest: bad map path -> 400  |
  |     - map: 64 keys/path, 10,000 units in total          |
  +----------------------------+----------------------------+
                               |
  +----------------------------v----------------------------+
  |                      GUARDS                             |
  |                                                         |
  |  4. RolesGuard / BetterAuthRolesGuard                   |
  |     - API token: @ApiTokenScopes() required, else 403   |
  |       (checked BEFORE the public-route shortcut)        |
  |     - Reads @Roles() metadata                           |
  |     - Validates JWT / session token                     |
  |     - Checks real roles (ADMIN)                         |
  |     - Evaluates system roles (S_USER, ...)              |
  |     - Throws 401 (Unauthorized) or 403 (Forbidden)     |
  |                                                         |
  |  4b. CoreTenantGuard  [if multiTenancy enabled]          |
  |     - Tenant API token: bound to its tenant, lowest role|
  |     - User API token: tenant restriction + role cap     |
  |     - Reads X-Tenant-Id header                          |
  |     - Validates membership via hierarchy roles (level comparison)  |
  |     - Non-admin + header + no membership = always 403   |
  |     - Checks configurable roleHierarchy levels          |
  |     - Admin bypass: sets isAdminBypass (sees all data)  |
  |     - multiTenancy.isTenantActive (11.42.0): deactivated |
  |       tenant = 403 / dropped from tenantIds (not admin) |
  |     - Sets tenantId in RequestContext                    |
  |     - @SkipTenantCheck() opts out of tenant validation  |
  |     - BetterAuth auto-skip: IAM handlers skip tenant    |
  |       validation when no X-Tenant-Id header is present  |
  |       (betterAuth.skipTenantCheck, default: true)       |
  |     - Throws 403 (Forbidden) on failure                |
  +----------------------------+----------------------------+
                               |
  +----------------------------v----------------------------+
  |                       PIPES                             |
  |                                                         |
  |  5. MapAndValidatePipe                                  |
  |     - Transform plain object -> class instance          |
  |     - Whitelist: strip/reject unknown fields            |
  |     - Validate via class-validator decorators           |
  |     - Inheritance-aware (child overrides)               |
  +----------------------------+----------------------------+
                               |
  +----------------------------v----------------------------+
  |                 HANDLER EXECUTION                       |
  |                                                         |
  |  6. Controller method / Resolver method                 |
  |     - @CurrentUser() injects authenticated user         |
  |     - Calls service methods                             |
  |     - Service uses CrudService.process()                |
  |       OR direct Mongoose queries                        |
  |                                                         |
  |     +-----------------------------------------------+   |
  |     |  Mongoose Plugins (fire on DB operations)     |   |
  |     |   - mongoosePasswordPlugin (hash password)    |   |
  |     |   - mongooseRoleGuardPlugin (block roles)     |   |
  |     |   - mongooseAuditFieldsPlugin (set by/at)     |   |
  |     |   - mongooseTenantPlugin (tenant isolation)   |   |
  |     +-----------------------------------------------+   |
  +----------------------------+----------------------------+
                               |
                               |  <-- Response data flows back
                               |
  +----------------------------v----------------------------+
  |              RESPONSE INTERCEPTORS                      |
  |        (NestJS runs in REVERSE registration order)      |
  |                                                         |
  |  7. ResponseModelInterceptor              [runs 1st]    |
  |     - Plain object -> CoreModel instance                |
  |     - Enables securityCheck() on output                 |
  |     - Resolves model via @Query/@Mutation type,         |
  |       @ResponseModel(), or @ApiOkResponse()             |
  |                                                         |
  |  8. TranslateResponseInterceptor          [runs 2nd]    |
  |     - Applies _translations for Accept-Language         |
  |     - Skips when no _translations present               |
  |                                                         |
  |  9. CheckSecurityInterceptor              [runs 3rd]    |
  |     - Calls securityCheck(user) on models               |
  |     - Fallback: removes secret fields                   |
  |       (password, tokens, etc.)                          |
  |                                                         |
  | 10. CheckResponseInterceptor              [runs 4th]    |
  |     - Filters @Restricted() fields                      |
  |     - Role-based: removes fields user can't see         |
  |     - Membership-based: checks memberOf                 |
  +----------------------------+----------------------------+
                               |
                    +----------v----------+
                    |   HTTP Response      |
                    |   (filtered &        |
                    |    secured)          |
                    +---------------------+
```

### Shutdown Flow (SIGTERM / SIGINT)

The mirror image of the request flow, and the one place where an ordering mistake is invisible until
a rolling deploy drops requests. Installed in `main.ts` by `installGracefulShutdown(server)` — which
**replaces** `server.enableShutdownHooks()`, never accompanies it.

```
  SIGTERM / SIGINT
        |
        v
  +-------------------------------------------------------------+
  | installGracefulShutdown() signal handler                     |
  |                                                              |
  |  shutdownDelayMs === 0 (default)                             |
  |    -> this IS app.enableShutdownHooks(): close() immediately |
  |                                                              |
  |  shutdownDelayMs > 0                                         |
  |    -> stay FULLY HEALTHY for N ms (routes still served),     |
  |       so the load balancer can finish deregistering          |
  |    -> a second signal cancels the wait and closes now        |
  +----------------------------+---------------------------------+
                               |  (only after the wait)
                               v
  +-------------------------------------------------------------+
  | app.close()                                                  |
  |   1. onModuleDestroy                                         |
  |   2. beforeApplicationShutdown                               |
  |   3. dispose  (HTTP server socket closes HERE)               |
  |   4. onApplicationShutdown                                   |
  |      - CoreRedisService quits every tracked connection       |
  +-------------------------------------------------------------+
```

**Why the wait cannot be a lifecycle hook:** the socket only closes at step 3, so a delay placed in
`beforeApplicationShutdown` (step 2) would keep accepting traffic with every module already torn
down — strictly worse than not waiting at all.

**Why both together is a bug:** with `enableShutdownHooks()` also installed, Nest registers its own
listener for the same signals and enters `close()` in parallel with the wait. Nothing errors; the
delay simply never happens.

| Knob | Default | Notes |
|------|---------|-------|
| `shutdownDelayMs` | `0` (no delay, no log) | Warns above `10000`, capped at `60000`. Keep it below the orchestrator grace period (Compose `stop_grace_period` 10 s, Kubernetes `terminationGracePeriodSeconds` 30 s) **and** below `installProcessDiagnostics()`'s 30 s force-exit — exceed any and the process is SIGKILLed mid-wait with no hook running. Non-numeric/negative behaves like `0` |

---

## Phase 1: Incoming Request

### Express-Level Middleware (main.ts)

These run **before NestJS** processes the request. They are registered in the application bootstrap (`main.ts`), not in `CoreModule`:

#### 0a. cookie-parser

Parses the `Cookie` header into `req.cookies`. Loaded when cookies are enabled (default: `true` since v11.25.0).

```typescript
// main.ts
if (isCookiesEnabled(envConfig.cookies)) {
  server.use(cookieParser());
}
```

Without `cookie-parser`, session cookie authentication in `CoreBetterAuthMiddleware` falls back to manual header parsing. With it, `req.cookies` is a parsed object — more reliable and required for signed cookie verification.

#### 0b. CORS

CORS headers are configured based on the unified `cors` config (since v11.25.0). The same origin list is propagated to GraphQL (Apollo), REST (Express), and BetterAuth (`trustedOrigins`).

```typescript
// main.ts — uses helpers from cookies.helper.ts
if (!isCorsDisabled(envConfig.cors)) {
  const corsOptions = buildCorsConfig(envConfig); // credentials + resolved origins, in both cookie modes (12.7.0+)
  if (Object.keys(corsOptions).length > 0) {
    server.enableCors(corsOptions);
  } else if (!isCookiesEnabled(envConfig.cookies)) {
    server.enableCors(); // JWT mode with no origin resolvable: `*` without credentials
  }
}
```

| Config | REST (Express) | GraphQL (Apollo) | BetterAuth |
|--------|----------------|-------------------|------------|
| `cors: { allowAll: true }` | `origin: true` | `origin: true` | `trustedOrigins: [appUrl] (+ passkey origins)` |
| `cors: { allowedOrigins: [...] }` | `origin: [merged list]` | `origin: [merged list]` | `trustedOrigins: [merged list]` |
| `cors: { enabled: false }` | No CORS headers | No CORS headers | `trustedOrigins: []` |
| `cors: { deriveAppUrl: false }` | `appUrl` not derived from `baseUrl` | same | same |

> **BetterAuth has no "allow all origins" mode (since v11.27.6).** `cors.allowAll` mirrors the request origin for REST/GraphQL, but BetterAuth's origin check is a security control with no meaningful "allow everything" setting. So `allowAll` yields the known-good origins (`appUrl` + any passkey origins), NOT `undefined` — returning nothing there would leave BetterAuth trusting only its own `baseURL` and silently answer `403 INVALID_ORIGIN` for a separately hosted frontend on `two-factor/enable`, passkey registration, etc. For the same reason `trustedOrigins: []` (the `enabled: false` row) does **not** switch the origin check off: BetterAuth always trusts its own `baseURL`, so `[]` and `undefined` behave identically. To accept arbitrary origins for auth, set `betterAuth.trustedOrigins` explicitly.

**URL resolution (since v11.27.5):** all three layers resolve `appUrl`/`baseUrl` through the single `resolveServerUrls()` helper in `cookies.helper.ts`, so they can no longer drift:

1. `appUrl` set explicitly → used as-is
2. `env: 'local' | 'ci' | 'e2e'` with a localhost `baseUrl` that splits API and app by **host** → derived from `baseUrl` (see below)
3. `env: 'local' | 'ci' | 'e2e'` with any other localhost `baseUrl` → `appUrl` defaults to `http://localhost:3001`
4. otherwise derived from `baseUrl` by stripping a leading `api.` label (`https://api.example.com` → `https://example.com`), unless `cors.deriveAppUrl: false`

**Port split vs. host split (step 2 vs. 3, since v11.27.6).** The localhost defaults encode a *port split*: one host, API on `:3000`, app on `:3001`. `lt dev up` instead serves a *host split* behind Caddy — API on `https://api.<slug>.localhost`, app on `https://<slug>.localhost`. The two are told apart by what the `api.` label strips to, never by the port:

| `baseUrl` (`env: 'local'`) | Split | Resolved `appUrl` |
|---------------------------|-------|-------------------|
| `https://api.crm.localhost` | host | `https://crm.localhost` |
| `https://api.crm.localhost:8443` | host | `https://crm.localhost:8443` |
| `https://api.localhost` | port (strips to the bare host the API answers on) | `http://localhost:3001` |
| `http://api.localhost:3000` | port | `http://localhost:3001` |
| `http://localhost:3000` | port (no `api.` label) | `http://localhost:3001` |

> **Security:** steps 2 and 4 grant the derived origin credentialed CORS. If the apex domain is not trusted (e.g. a third-party-hosted marketing site whose XSS surface you do not control), set `cors.deriveAppUrl: false` and list the frontend origin explicitly via `appUrl` or `cors.allowedOrigins`. The derivation never yields a bare TLD (`https://api.dev` stays unchanged) and never emits the opaque `null` origin. With `cors.deriveAppUrl: false`, a host-split localhost `baseUrl` falls back to the `http://localhost:3001` default.

#### 0d. Body parsers

NestJS registers two global body parsers on every Express application — `application/json` and `application/x-www-form-urlencoded` (`extended: true`) — inside `app.init()`, i.e. after everything `main.ts` registers and before the NestJS middleware chain. GraphQL has no parser of its own: Apollo reads the body the global JSON parser produced, so one limit governs REST and GraphQL.

Both use body-parser's default limit of **100 kB** unless `bodyParser` says otherwise (since 11.42.4):

```typescript
// config.env.ts — documents carry HTML: allow 2 MB of JSON, keep form posts at the default
bodyParser: { json: { limit: '2mb' } },
```

`CoreBodyParserInitializer` applies it during module init by replacing the handle of the global parser layers NestJS created — in place, because NestJS registers them before any init hook runs and a parser appended later would sit behind the routes. Running during module init is what makes the limit hold under `Test.createTestingModule()`, which never runs `main.ts`. A path-scoped parser (`server.use('/upload', json({ limit }))` in `main.ts`) runs before the global one and is left untouched — that remains the way to give one path a different limit. Keep `server.useBodyParser('json')` (or `'urlencoded'`) in `main.ts` next to it: NestJS registers its global parser only when no layer with the same function name exists, so a path-scoped one registered before `app.init()` suppresses it, and every other path receives an empty body. Since 11.42.6 `CoreBodyParserInitializer` warns at boot in that case.

The parser runs **before authentication and routing**. Over the limit, the whole request is refused:

```json
{ "statusCode": 413, "message": "#LTNS_0304: Request body too large [137270 bytes, limit 102400 bytes]", "error": "Payload Too Large" }
```

and the server logs a warning with method, path (query string stripped) and the config key to raise. Other parser errors (malformed JSON → 400) pass through unchanged. The default is deliberately not raised for everybody: `JSON.parse` is synchronous, and a larger pre-auth limit is a larger pre-auth event-loop block for every route, including unauthenticated ones.

### NestJS Middleware Chain (CoreModule)

NestJS middleware runs for every request after Express-level middleware. Registration happens in `CoreModule.configure()`:

```typescript
// src/core.module.ts
configure(consumer: MiddlewareConsumer) {
  consumer.apply(RequestContextMiddleware).forRoutes('*');
  consumer.apply(StringCookiesMiddleware).forRoutes('*');
  consumer.apply(SecurityHeadersMiddleware).forRoutes('*');
  consumer.apply(graphqlUploadExpress({ processRequest: processGraphQlUploadRequest })).forRoutes('graphql');
}
```

#### 1. RequestContextMiddleware

Wraps the entire request in an `AsyncLocalStorage` context, making the current user and language available anywhere — including Mongoose hooks — without dependency injection.

```typescript
// src/core/common/middleware/request-context.middleware.ts
use(req: Request, _res: Response, next: NextFunction) {
  const context: IRequestContext = {
    get currentUser() {
      return (req as any).user || undefined;   // Lazy: evaluated when accessed
    },
    get language() {
      return req.headers?.['accept-language'] || undefined;
    },
  };
  RequestContext.run(context, () => next());
}
```

**Key design:** The `currentUser` getter is **lazy**. At middleware time, `req.user` is not yet set (auth middleware hasn't run). By using a getter, the value is resolved at access time, after authentication.

#### 2. CoreBetterAuthMiddleware

Authenticates the request using three strategies in priority order:

| Priority | Strategy | Source | Token Type |
|----------|----------|--------|------------|
| 1 | Authorization header | `Bearer <token>` | JWT or Session token |
| 2 | JWT cookie | `better-auth.jwt_token` | JWT token |
| 3 | Session cookie | `better-auth.session_token` | Session token |

If authentication succeeds, `req.user` is set with the authenticated user (including `hasRole()` method).

> **Native `/iam/*` routes bypass the `@Roles()`/`checkRoles` layer.** Better-Auth's own endpoints
> (e.g. `POST /iam/update-user`, `POST /iam/sign-up/email`) that are **not** in
> `CONTROLLER_HANDLED_PATHS` are forwarded raw by `CoreBetterAuthApiMiddleware` to Better-Auth's
> native handler under its `sessionMiddleware` — i.e. reachable by **any authenticated user**,
> independent of the controller's class-level `@Roles(ADMIN)` and nest-server's `checkRoles`. This is
> why server-managed user fields (`roles`, `verified`, `verifiedAt`, `twoFactorEnabled`, `iamId`) are
> locked at the Better-Auth schema layer with `input: false` (see `betterAuth.additionalUserFields[].input`
> in `.claude/rules/configurable-features.md` and `.claude/rules/better-auth.md` §2): field-level
> input rejection is the correct control here because the guard layer does not run on these
> raw-forwarded routes. A forged `POST /iam/update-user {"roles":["admin"]}` is rejected with
> `FIELD_NOT_ALLOWED` (HTTP 400) at the input-parse stage, before any persistence.

> **Never routed: `/iam/open-api/*` (11.42.9).** nest-server registers Better-Auth's `openAPI()` plugin
> only so `setupSwagger()` can document Better-Auth's own routes, and marks its endpoints `SERVER_ONLY`:
> better-call leaves them out of the router, so a forwarded request answers 404 however its path is
> spelled, while the generator still runs in-process. Deliberately not a path check in the middleware —
> it would see the path as sent, Better-Auth the one `new URL()` produced (`/iam/./open-api/…`). Only a
> project that registered `openAPI()` itself in `betterAuth.plugins` gets the routes.

> **"Raw" has one exception since 11.38.0: the password-setting reset routes.**
> `CoreBetterAuthApiMiddleware.normalizeResetPassword()` rewrites the password field of
> `/reset-password`, `/email-otp/reset-password` and `/phone-number/reset-password` to its
> normalized (sha256) form **before** building the Web Request, then runs the Better-Auth handler
> inside an `AsyncLocalStorage` context carrying that value.
>
> Both halves are load-bearing. Without the rewrite, a client posting a plaintext password would
> have `scrypt(plaintext)` stored while every sign-in — which *is* normalized, in
> `CoreBetterAuthController` — checks `scrypt(sha256(...))`: the account is locked out with the
> password its owner just chose. Without the context, `emailAndPassword.onPasswordReset` knows
> *which* user was reset but not to *what*, and cannot mirror the new password into the legacy
> bcrypt store — leaving the old password valid on the legacy path after a reset.
>
> **Since 12.0.0 every other native password route as well** — `normalizeNativePasswords()`, driven by
> `PASSWORD_FIELD_PATHS`: `/change-password` (`currentPassword`, `newPassword`), `/delete-user`,
> `/verify-password` and `/two-factor/{enable,disable,generate-backup-codes,get-totp-uri}` (`password`).
> Before, a plaintext password was refused there as "Invalid password", and `change-password` stored a
> plaintext new one as `scrypt(plaintext)` — the same lockout as above. A new password is held to the
> configured length policy like a reset; an already hashed value passes through unchanged. A refusal is a
> `BadRequestException` that the middleware's `catch` rethrows, so Nest's exception filters answer it with 400 —
> every other error in that `catch` stays a 500 "Authentication handler error".
>
> A project subclassing the middleware must know this: the body it forwards is no longer
> byte-identical to the body it received. `normalizeResetPassword()` and `normalizeNativePasswords()`
> are `protected`.

> **Response side, since 11.38.0 — `wrapBetterAuthErrorResponse()`.** The mirror image of the note
> above. Immediately after `authInstance.handler()` returns, every **failed** response passes
> through a single choke point that rewrites its `message` to carry nest-server's `#LTNS_XXXX:`
> marker, so frontends can translate it instead of showing Better-Auth's English. The `code` field
> is left untouched, successful responses are returned **by identity** (the body is a single-read
> stream, so rebuilding one would break every later branch), and 3xx is skipped — Better-Auth
> reports some failures by redirecting with `?error=<CODE>`, and rewriting that query string would
> invent a second contract over its documented one.
>
> It sits at ONE point on purpose: every branch below it acts only on `response.ok`, so all error
> exits inherit the rewrite without any of them being touched. A subclass overriding the middleware
> must know the counterpart of the rule above — the response body it forwards is no longer
> byte-identical to the one Better-Auth produced.

> **Response side, since 12.6.1 — session tokens in forwarded bodies.** A **successful** response of
> Better-Auth's handler reaches the client only through `CoreBetterAuthService.sendBetterAuthResponse()`
> (the middleware's three send sites and the controller's catch-all), which applies
> `presentSessionTokens()`: in the default cookie mode the session token leaves the body (top-level
> `token` and `session.token`), where the body may carry a token it becomes the JWT sign-in hands out.
> Before, two-factor verify, passkey verify, OTP / magic-link sign-in and `get-session` answered with the
> opaque session token in the body, also in cookie mode. The session token is recognised by the session
> cookie the response sets (under the name the instance gives it), by `session.token`, or — for a top-level
> token neither identifies, as a signed-in user's second factor returns — by a session-store lookup. Since
> 12.7.0 a session record loses its `token` also inside an array (`list-sessions` names sessions by `id`;
> `POST /revoke-session` takes `{ sessionId }`, resolved by the API middleware among the caller's own
> sessions). A JWT (`/token`) and other plugins' tokens are left alone. See `.claude/rules/better-auth.md` §7
> "Forwarded responses".

#### 1b. StringCookiesMiddleware (12.8.0)

Removes every cookie value that is not a string from `req.cookies`, and from `req.signedCookies` everything but
strings and `false` (cookie-parser's invalid-signature marker). cookie-parser turns a cookie value starting with `j:`
into the parsed JSON, so `iam.session_token=j:{"$ne":null}` arrived as an object and a session lookup read it as a
MongoDB operator (DEV-4138); on MySQL / MariaDB a number (`j:7`) did the same. Registered right after the request
context, before every other middleware and every guard. `security.stringCookiesOnly: false` switches it off.

#### 2b. SecurityHeadersMiddleware

Sets the browser security headers on **every** response — `X-Content-Type-Options`,
`X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, and the removal of
`X-Powered-By`. On by default; `security.headers: false` disables it, individual fields switch off
individually. No CSP is sent unless one is configured.

Middleware rather than an interceptor, and the distinction is the whole point: an interceptor never
runs for a request a guard turns away, and a `401` is still a response a browser renders. Those are
also the responses an attacker generates most of. `tests/security-headers.e2e-spec.ts` asserts the
headers on an actual guard rejection rather than trusting the ordering.

HSTS is decided by the request protocol — `x-forwarded-proto` first, connection protocol as
fallback — and never by configuration. A browser remembers it, so one sent over `http://localhost`
makes every project on that host unreachable over http for up to a year, with no server-side undo.
Behind a TLS-terminating proxy the inward connection is plain http, which makes `trustProxy`
load-bearing for this header too.

#### 2c. CoreApiTokenMiddleware

Registered by `CoreApiTokenModule` (auto-imported by `CoreModule` when `apiTokens` is configured).
Claims only credentials carrying the configured prefix — `Authorization: Bearer <prefix>_…` /
`<prefix>s_…`, or the same value in `x-api-key` — so sessions, JWTs and legacy tokens pass untouched;
`CoreBetterAuthMiddleware` in turn skips prefixed credentials, including its cookie fallback, so a
session cookie riding along can never turn a token request into a session request.

- A token resolves to a TENANT principal (no global roles, bound to its tenant) or to the owning USER,
  loaded from the `users` collection with global roles removed. Both carry a token context
  (`getApiTokenContext(user)`), recognised by a module-private symbol — never by a data field.
- A prefixed credential that does not authenticate (unknown, revoked, expired, tampered, bad
  signature, deleted owner, two different credentials in the two headers) answers **401 on every
  route**, public ones included — unlike an invalid session, which degrades to anonymous.
- A per-token fixed-window rate limit (`RateLimitStore`, Redis-shared when configured) answers 429.

#### 3. graphqlUploadExpress

Only for GraphQL routes. Handles multipart file upload requests according to the [GraphQL multipart request specification](https://github.com/jaydenseric/graphql-multipart-request-spec).

It runs before every guard, so whatever it parses comes from an anonymous client. Since 12.10.0 `CoreModule` passes
the framework's `processGraphQlUploadRequest` (`common/helpers/graphql-upload.helper.ts`) instead of graphql-upload's
own `processRequest`: graphql-upload 17.1.0's parser with both hunks of the fix in graphql-upload 18.0.2 (which needs
graphql 17). A `map` path with a `__proto__` key, or one that goes through an already placed upload, is answered with
400 "Invalid object path" (GHSA-5vm7-vc2x-p3w2 — before, `{"1":["variables.file"],"2":["variables.file.reject"]}`
without file fields made the parser throw an uncaught `TypeError` and the process exit), and a second file field with
the name of an already resolved upload is ignored (GHSA-qwwm-252j-9whw — before, its temporary file leaked). A project
that registers `graphqlUploadExpress()` itself passes `{ processRequest: processGraphQlUploadRequest }` too.

Since 12.10.1 it also bounds the `map`: at most `GRAPHQL_UPLOAD_MAX_PATH_KEYS` (64) keys per path, and at most
`GRAPHQL_UPLOAD_MAX_MAP_KEYS` (10,000) units in the whole `map` — one per entry, one per path key and one per array
element a numeric path key creates, holes included. A path over a bound is answered with 400 "Invalid object path",
an entry over the map bound with 400 "Invalid ‘map’ multipart field entry key …" before its upload is created. The
parser places each upload with object-path's `set()`, which costs O(n²) for a path of n keys and reads a key like
`4294967294` as a number, setting that index of an array it creates; and it creates an upload per entry that it rejects
with an error of its own when the file never arrives. Before, one anonymous request with an 80 KB path exhausted a
1 GB heap and ended the process, 1 MB of paths just under a per-path bound blocked the event loop for up to 640 ms,
1 MB of entries without a path for 410 ms with 230 MB, and the 258-byte `variables.f.4294967294` handed GraphQL an
array of 2^32 − 1 elements whose coercion exhausted a 1 GB heap. graphql-upload 18.0.2 has the same flaws.

> **NestJS docs:** [Middleware](https://docs.nestjs.com/middleware)

---

## Phase 2: Authorization & Validation

### Guards — @Roles() Enforcement

Guards run after middleware but before the handler. The `@Roles()` decorator specifies who can access a method:

**With `throttler` configured, the rate limit guard runs first** (12.12.0): `CoreModule` imports `CoreThrottlerModule`
ahead of every other module, and global guards run in the order their modules are registered. An over-limit client is
refused with 429 before the role guards authenticate it; under the limit the role guards decide as below.

```typescript
@Query(() => User)
@Roles(RoleEnum.ADMIN)          // Only admins
async getUser(@Args('id') id: string): Promise<User> { ... }

@Mutation(() => User)
@Roles(RoleEnum.S_USER)         // Any authenticated user
async updateUser(...): Promise<User> { ... }

@Query(() => [User])
@Roles(RoleEnum.S_EVERYONE)     // Public access (no auth required)
async getPublicUsers(): Promise<User[]> { ... }
```

**Public does not mean anonymous (since 11.36.5).** On a public endpoint (`S_EVERYONE`, or no
`@Roles` at all) `RolesGuard` still tries to IDENTIFY the caller before granting access —
Better-Auth first, Passport JWT second, every failure swallowed. Access is granted either way: a
missing, expired or malformed token can never turn a public endpoint into a 401. The effect is that
`@CurrentUser()`, `serviceOptions.currentUser` and `securityCheck(user)` see a signed-in caller, so
a public endpoint can personalise — a search ranking by the caller's own location, a list marking
the caller's own entries.

Before 11.36.5 the guard returned early and `request.user` stayed unset. That mattered **only in
legacy-JWT deployments**: with Better-Auth enabled, `CoreBetterAuthMiddleware` is applied via
`forRoutes('(.*)')` and had already set `request.user` before any guard ran. `BetterAuthRolesGuard`
keeps its early return for exactly that reason — where Better-Auth is enabled, the middleware has
already done the work.

**Without an auth module (12.21.0).** With Better-Auth off and no legacy Auth module, `NoAuthRolesGuard` (a
`BetterAuthRolesGuard`) enforces `@Roles()`: nobody can sign in, so every route asking for more than `S_EVERYONE`
answers 401 unless the project sets `request.user` itself. A guard the application provides under
`ROLE_GUARD` decides instead; `NoAuthRolesGuard` calls it. `security.rolesGuardWithoutAuth: false` switches it off; the boot then logs a `SECURITY WARNING` with the
routes that are public. Before, all of them were.

Two consequences worth knowing when you own a public endpoint:

- **Owner-restricted output widens for its owner.** `@Restricted(S_SELF)` / `@Restricted(S_CREATOR)`
  fields evaluate against `currentUser`; with `undefined` they always stripped. They now appear for
  the caller who owns the record. That is the declared policy finally being applied, not a leak —
  but it may be the first time anyone sees those fields on that route.
- **An anonymous caller stays ABSENT, not falsy.** Passport answers `false` for "no credentials";
  the guard normalises that away so `@CurrentUser()` yields `undefined` as before. Pinned by
  `tests/public-endpoint-identity.e2e-spec.ts`.

**Important:** `@Roles()` already handles JWT authentication internally. Do NOT add `@UseGuards(AuthGuard(JWT))` — it is redundant.

#### API tokens (`@ApiTokenScopes`)

All three guards call ONE function, `enforceApiTokenRoute()` (`core-api-token.helpers.ts`), before
their public-route shortcut, so the policy holds whichever guard runs first or alone:

1. A token is refused (403) on every route that does not declare `@ApiTokenScopes()` — public ones
   included — and on a route whose scopes it does not hold (method-level replaces class-level).
2. A **TENANT** token is then decided completely: `S_NO_ONE` refuses; `S_EVERYONE` / `S_USER` /
   `S_VERIFIED` count as satisfied; other roles resolve against the LOWEST tenant role, global roles
   never; a route guarded only by `S_SELF` / `S_CREATOR` refuses (a tenant token is nobody's self);
   an `X-Tenant-Id` naming another tenant refuses. The request gets `tenantId` / `tenantRole`
   like a membership.
3. A **USER** token continues through the ordinary checks as its user (global roles removed, so no
   admin bypass). `CoreTenantGuard` adds its restrictions: a token restricted to one tenant is bound
   to it (a foreign header refuses, `@SkipTenantCheck()` does not unbind it), and `maxTenantRole`
   caps the membership role wherever it is used — including the no-header `tenantIds` resolution.
4. A request that carries a token credential but reaches a guard without a token context (the
   middleware did not run) is refused with 401 rather than treated as anonymous.

A route-level `@UseGuards(AuthGuard(AuthGuardStrategy.JWT | BETTER_AUTH))` (redundant next to
`@Roles()`, but common — nest-server-starter's `UserController` carries it on six routes) accepts the
token `CoreApiTokenMiddleware` authenticated instead of re-verifying the `ltt_…` credential, which
neither Passport nor `BetterAuthTokenService` knows; before 11.42.14 that re-verification answered
401 on every released route. It calls `enforceApiTokenRoute()` itself, so it never opens a route the
role guards would refuse, even where it runs without one. `JWT_REFRESH` and project-defined strategies
never accept a token.

#### System Roles (S_ prefix)

System roles are evaluated at runtime and must **never** be stored in `user.roles`.

**OR semantics in CoreTenantGuard:** When multiTenancy is active, system roles are checked as OR alternatives in priority order (`S_EVERYONE` → `S_USER` → `S_VERIFIED`) before real roles. If ANY system role in `@Roles()` is satisfied, access is granted immediately — real roles in the same `@Roles()` are treated as alternatives, not additional requirements.

Example: `@Roles(RoleEnum.S_USER, DefaultHR.OWNER)` — any authenticated user passes (owner is an alternative).

When `X-Tenant-Id` header is present and a system role grants access, membership is still validated to set tenant context (`tenantId`, `tenantRole`). A non-member gets 403 even with `S_USER` or `S_VERIFIED` satisfied.

| System Role | Check Logic | Use Case |
|-------------|-------------|----------|
| `S_EVERYONE` | Always true — access granted unconditionally; the caller is still identified when a valid token is present (see above) | Public endpoints |
| `S_NO_ONE` | Always false | Permanently locked |
| `S_USER` | `currentUser` exists | Any authenticated user |
| `S_VERIFIED` | `user.verified \|\| user.verifiedAt \|\| user.emailVerified` | Email-verified users |
| `S_CREATOR` | `object.createdBy === user.id` | Creator of the resource (object-level, checked by interceptor) |
| `S_SELF` | `object.id === user.id` | User accessing own data. On a field: the persisted object, checked by interceptor. On a route (12.17.0): the route parameter `id`, a GraphQL `id` argument or an agent / MCP call's `id` argument equals the user's id — `grantsSelf()`, decided alike by `RolesGuard`, `BetterAuthRolesGuard` and `CoreTenantGuard` |
| `DefaultHR.MEMBER` (`'member'`) | Active membership in current tenant (level >= 1) | Tenant member access |
| `DefaultHR.MANAGER` (`'manager'`) | At least manager-level role (level >= 2) | Tenant manager access |
| `DefaultHR.OWNER` (`'owner'`) | Highest role level (level >= 3) | Tenant owner access |
| Custom hierarchy roles | Configurable via `createHierarchyRoles()` | Level comparison |
| Normal (non-hierarchy) roles | Exact match against membership.role or user.roles | No level compensation |

> **NestJS docs:** [Guards](https://docs.nestjs.com/guards), [Authorization](https://docs.nestjs.com/security/authorization)

### Pipes — Input Validation & Whitelisting

The `MapAndValidatePipe` runs on every incoming argument/body:

```
Plain Object --> Transform to Class Instance --> Whitelist Check --> Validation --> Clean Input
```

#### Primitive parameters (12.8.0)

A parameter declared as `string`, `number` or `boolean` (`@Body('token') token: string`, likewise `@Query` and
`@Param`) has `metatype` `String` / `Number` / `Boolean`, and the pipe used to return its value unchecked — the
declared type is erased at runtime. Since 12.8.0 a **plain object** there is answered with 400
(`#LTNS_0306 [<parameter>]`) before the route runs: `{ "token": { "$ne": null } }` is the shape of a MongoDB operator
(DEV-4143 set somebody else's password with it). `null` and arrays pass. Not covered: parameters typed as a class (the
DTO validates them), as `any`, or as a union the compiler emits as `Object` (`tsc` with `strictNullChecks` does so for
`string | undefined`; SWC emits `String`), and a number at a `string` parameter, which MySQL / MariaDB compare
numerically — guard those values at the query with `isQueryableString()`.
`security.mapAndValidatePipe.rejectObjectsForPrimitiveTypes: false` switches it off.

#### Whitelisting via @UnifiedField()

Properties **without** `@UnifiedField()` are subject to the whitelist policy:

| Mode | Config Value | Behavior |
|------|-------------|----------|
| **Strip** (default) | `'strip'` | Unknown properties silently removed |
| **Error** | `'error'` | Throws `400 Bad Request` with property names |
| **Disabled** | `false` | All properties accepted |

```typescript
// config.env.ts
security: {
  mapAndValidatePipe: {
    nonWhitelistedFields: 'strip',  // 'strip' | 'error' | false
  },
}
```

#### @UnifiedField() Decorator

Combines GraphQL `@Field()`, Swagger `@ApiProperty()`, and class-validator decorators into one:

```typescript
export class CreateUserInput extends CoreInput {
  @UnifiedField({ description: 'Email address' })
  email: string = undefined;

  @UnifiedField({ isOptional: true, description: 'Display name' })
  displayName?: string = undefined;

  @UnifiedField({ exclude: true })  // Hidden from schema, rejected at runtime
  internalFlag?: boolean = undefined;
}
```

**Where the type comes from.** `type` when given; otherwise the compiler's `design:type`. The SWC dev start writes that
per file and turns a union with `null` / `undefined`, a type alias or `boolean | null` into `Object` where the tsc build
writes `Number` / `String` / `Boolean` — the field is then validated as a nested object in the dev API only. For an enum
SWC writes the enum object, which the decorator reads as `String` / `Number` like tsc (12.8.7). Every other field
without `type`, `isAny` or `enum` whose `design:type` is only `Object` is refused at boot since 12.9.0 (12.8.7 warned),
like an array field without `type`: `Object` names no type, and the two compilers can write different ones. The package
bin `nest-check-unified-field-types --fix` writes the declared type where it can resolve one and names the rest.

> **NestJS docs:** [Pipes](https://docs.nestjs.com/pipes), [Validation](https://docs.nestjs.com/techniques/validation)

---

## Phase 3: Handler Execution

### Controllers (REST) vs Resolvers (GraphQL)

```
+----------------------------+      +----------------------------+
|     REST Controller        |      |     GraphQL Resolver       |
+----------------------------+      +----------------------------+
| @Controller('/users')      |      | @Resolver(() => User)      |
| @Get(':id')                |      | @Query(() => User)         |
| @Post()                    |      | @Mutation(() => User)      |
| @Patch(':id')              |      |                            |
| @Delete(':id')             |      |                            |
+----------------------------+      +----------------------------+
| Input: @Body(), @Param()   |      | Input: @Args()             |
| User:  @CurrentUser()      |      | User:  @CurrentUser()      |
| Type:  @ApiOkResponse()    |      | Type:  @Query(() => User)  |
|        @ResponseModel()    |      |        @Mutation(() => User)|
+----------------------------+      +----------------------------+
              |                                   |
              +----------------+------------------+
                               |
              +----------------v------------------+
              |          Service Layer            |
              |                                   |
              | A: CrudService.process()          |
              |    Full pipeline with security     |
              |                                   |
              | B: Direct Mongoose query           |
              |    Safety Net catches              |
              |                                   |
              | C: processResult()                |
              |    Population + output only        |
              +-----------------------------------+
```

### @CurrentUser() Decorator

Injects the authenticated user into the handler. This is a **custom parameter decorator** that bypasses the pipe (no validation/whitelist applied):

```typescript
@Query(() => User)
@Roles(RoleEnum.S_USER)
async getMe(
  @CurrentUser() currentUser: User,
  @GraphQLServiceOptions() serviceOptions: ServiceOptions,
): Promise<User> {
  return this.userService.get(currentUser.id, serviceOptions);
}
```

### Mongoose Plugins (Write Operations)

When the service performs write operations (save, update), Mongoose plugins fire **at the database level**:

#### Password Hashing Plugin

```
                              +------------------+
                              | Input password   |
                              +--------+---------+
                                       |
                              +--------v---------+
                              | Already hashed?  |
                              | (BCrypt pattern) |
                              +--------+---------+
                              Yes /          \ No
                                 /            \
                   +------------+    +---------v---------+
                   | Skip       |    | Sentinel value?   |
                   | pass thru  |    | (skipPatterns)     |
                   +------------+    +---------+---------+
                                     Yes /          \ No
                                        /            \
                          +------------+    +---------v---------+
                          | Skip       |    | SHA256 -> BCrypt  |
                          | pass thru  |    | hash -> MongoDB   |
                          +------------+    +-------------------+
```

#### Role Guard Plugin

```
                        +---------------------+
                        | Write includes      |
                        | roles?              |
                        +----------+----------+
                       No /              \ Yes
                         /                \
           +------------+     +------------v-----------+
           | Pass       |     | No currentUser?        |
           | through    |     | (system operation)     |
           +------------+     +------------+-----------+
                              Yes /              \ No
                                 /                \
                   +------------+     +------------v-----------+
                   | Allow      |     | bypassRoleGuard        |
                   |            |     | active?                |
                   +------------+     +------------+-----------+
                                      Yes /              \ No
                                         /                \
                           +------------+     +------------v-----------+
                           | Allow      |     | User is ADMIN?         |
                           |            |     |                        |
                           +------------+     +------------+-----------+
                                              Yes /              \ No
                                                 /                \
                                   +------------+     +------------v-----------+
                                   | Allow      |     | User in allowedRoles?  |
                                   |            |     |                        |
                                   +------------+     +------------+-----------+
                                                      Yes /              \ No
                                                         /                \
                                           +------------+    +-------------+
                                           | Allow      |    | Block       |
                                           |            |    | (strip      |
                                           +------------+    |  roles)     |
                                                             +-------------+
```

#### Audit Fields Plugin

```
                        +---------------------+
                        | Write operation     |
                        +----------+----------+
                                   |
                        +----------v----------+
                        | currentUser exists? |
                        +----------+----------+
                       No /              \ Yes
                         /                \
           +------------+     +------------v-----------+
           | Skip       |     | New document?          |
           +------------+     +------------+-----------+
                              Yes /              \ No
                                 /                \
                   +------------+     +------------v-----------+
                   | Set         |     | Set updatedBy         |
                   | createdBy + |     | only                  |
                   | updatedBy   |     |                       |
                   +-------------+     +-----------------------+
```

#### Tenant Isolation Plugin (opt-in)

Enabled via `multiTenancy: {}` in config. Auto-activates only on schemas with a `tenantId` field.
The `tenantId` is read from RequestContext (set by CoreTenantGuard via `req.tenantId`), not the raw header.

**Safety Net:** If a tenant-schema is accessed without a valid tenant context (no `tenantId` and no bypass), the plugin refuses it — with 401 when nobody is signed in to the request (signing in is the only way to a tenant context, and a frontend signs out only on a 401), with 403 for a signed-in caller and for server work. This prevents accidental cross-tenant data leaks when developers forget to set the tenant header or bypass.

**Row check after reads:** the pre hooks decide which rows a query may touch; post hooks on `find`, `findOne` and `findOneAnd*` check what came back, with the same policy a SQL store applies (`assertRowsInTenantScope()`). On a correct path the filter already holds and nothing changes; a row of another tenant — a filter built with the wrong scope — withholds the result with 403 and logs an error naming the model, never the foreign tenant. Rows without a `tenantId` property (a projection left it out) cannot be verified and pass. Aggregations are not checked: their output is reshaped.

```
                        +---------------------+
                        | DB operation         |
                        | (query/save/agg)     |
                        +----------+----------+
                                   |
                        +----------v----------+
                        | multiTenancy config |
                        | enabled?            |
                        +----------+----------+
                       No /              \ Yes
                         /                \
           +------------+     +------------v-----------+
           | Skip       |     | RequestContext exists?  |
           +------------+     +------------+-----------+
                              No /              \ Yes
                                 /                \
                   +------------+     +------------v-----------+
                   | No filter  |     | bypassTenantGuard?     |
                   | (system op)|     |                        |
                   +------------+     +------------+-----------+
                                      Yes /              \ No
                                         /                \
                           +------------+     +------------v-----------+
                           | No filter  |     | Schema in              |
                           |            |     | excludeSchemas?        |
                           +------------+     +------------+-----------+
                                              Yes /              \ No
                                                 /                \
                                   +------------+     +------------v-----------+
                                   | No filter  |     | isAdminBypass?         |
                                   +------------+     +------------+-----------+
                                                      Yes /              \ No
                                                         /                \
                                           +------------+     +------------v-----------+
                                           | No filter  |     | tenantId?              |
                                           | (admin sees|     +------------+-----------+
                                           |  all data) |     Yes /              \ No
                                           +------------+        /                \
                                                   +------------+    +-------------+
                                                   | Filter by  |    | FORBIDDEN   |
                                                   | tenantId   |    | (Safety Net)|
                                                   +------------+    +-------------+
```

**Important:** When `multiTenancy.adminBypass` is `true` (default), system admins without a tenant header get `isAdminBypass` set in RequestContext and see all data (no tenant filter). Non-admin users with a tenant header but no membership always get 403. For cross-tenant admin operations, use `RequestContext.runWithBypassTenantGuard()`.

> **NestJS docs:** [Custom decorators](https://docs.nestjs.com/custom-decorators), [Mongoose](https://docs.nestjs.com/techniques/mongodb)

---

## Phase 4: Response Processing

NestJS runs interceptors in **reverse registration order** on the response. Since `ResponseModelInterceptor` is registered last in `CoreModule`, it runs **first** on the response:

```
  Handler return value
           |
  +--------v-------------------------------------------------+
  |  Step 7: ResponseModelInterceptor                         |
  |                                                           |
  |  Resolves the expected model class:                       |
  |    1. @ResponseModel(User) decorator (explicit)           |
  |    2. @Query(() => User) / @Mutation() return type (GQL)  |
  |    3. @ApiOkResponse({ type: User }) (Swagger/REST)       |
  |                                                           |
  |  Converts plain objects -> CoreModel instances via .map() |
  |  Skips if already instanceof or _objectAlreadyChecked     |
  |  Enables securityCheck() and @Restricted on the result    |
  +--------+--------------------------------------------------+
           |
  +--------v-------------------------------------------------+
  |  Step 8: TranslateResponseInterceptor                     |
  |                                                           |
  |  Checks Accept-Language header                            |
  |  If _translations exists on response objects:             |
  |    -> Applies matching translation to base fields         |
  |  Early bailout when no _translations present              |
  +--------+--------------------------------------------------+
           |
  +--------v-------------------------------------------------+
  |  Step 9: CheckSecurityInterceptor                         |
  |                                                           |
  |  Calls securityCheck(user, force) on model instances      |
  |  Recursively processes nested objects                      |
  |                                                           |
  |  Fallback: Removes secret fields from ALL objects         |
  |  (password, verificationToken, refreshTokens, etc.)       |
  |  Even if object is NOT a CoreModel instance               |
  +--------+--------------------------------------------------+
           |
  +--------v-------------------------------------------------+
  |  Step 10: CheckResponseInterceptor                        |
  |                                                           |
  |  Reads @Restricted() metadata from each property          |
  |  For each field:                                          |
  |    - Role check: Does user have required role?            |
  |    - Membership check: Is user.id in field's memberOf?    |
  |    - System role check: S_CREATOR, S_SELF, etc.           |
  |  Removes fields the user is not allowed to see            |
  |  Sets _objectAlreadyCheckedForRestrictions = true         |
  +--------+--------------------------------------------------+
           |
      +----v-----------+
      | HTTP Response   |
      +----------------+
```

> **NestJS docs:** [Interceptors](https://docs.nestjs.com/interceptors)

---

## CrudService.process() Pipeline

The `process()` method in `ModuleService` is the **primary** way to handle CRUD operations with full security. It orchestrates input preparation, authorization, the database operation, and output preparation:

```
  +---------------------------------------------------------------+
  |                    CrudService.process()                       |
  |                                                               |
  |  +----------------------------------------------------------+ |
  |  |  1. prepareInput()                                        | |
  |  |     - Hash password (SHA256 + BCrypt)                     | |
  |  |     - Check roles (if checkRoles: true)                   | |
  |  |     - Convert ObjectIds to strings                        | |
  |  |     - Map to target model type                            | |
  |  |     - Remove undefined properties                         | |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  +----------------------------v-----------------------------+  |
  |  |  2. checkRights(INPUT)                                   |  |
  |  |     - Evaluate @Restricted() on input properties         |  |
  |  |     - Verify user has required roles/memberships         |  |
  |  |     - Strip/reject unauthorized input fields             |  |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  +----------------------------v-----------------------------+  |
  |  |  3. serviceFunc()   <-- Your database operation          |  |
  |  |     - findById, create, findByIdAndUpdate, aggregate...  |  |
  |  |     - Mongoose plugins fire here (password, roles, audit)|  |
  |  |     - If force: true -> runs inside bypassRoleGuard      |  |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  +----------------------------v-----------------------------+  |
  |  |  4. processFieldSelection()                              |  |
  |  |     - Populate referenced documents (GraphQL selections) |  |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  +----------------------------v-----------------------------+  |
  |  |  5. prepareOutput()                                      |  |
  |  |     - Map Mongoose document -> model instance (.map())   |  |
  |  |     - Convert ObjectIds to strings                       |  |
  |  |     - Remove secrets (if removeSecrets: true)            |  |
  |  |     - Apply custom transformations (overridable)         |  |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  +----------------------------v-----------------------------+  |
  |  |  6. checkRights(OUTPUT, throwError: false)               |  |
  |  |     - Filter output properties based on @Restricted()   |  |
  |  |     - Non-throwing: strips fields instead of erroring    |  |
  |  +----------------------------+-----------------------------+  |
  |                               |                                |
  |  Return processed result                                       |
  +---------------------------------------------------------------+
```

### Status Codes: 401 vs 403 (v11.28.0+)

One policy across **all five** permission layers — the role guards, the tenant guard, `check()` /
`checkRights`, `checkRestricted()` (object and field level), and a model's `securityCheck()`:

| Situation | Status | Thrown by |
|-----------|--------|-----------|
| Requester is **not authenticated** | **401** `ErrorCode.UNAUTHORIZED` | guards, `accessDeniedException(undefined)` |
| Requester **is authenticated** but lacks a right | **403** `ErrorCode.ACCESS_DENIED` | guards, `accessDeniedException(user)` |
| Resource is locked via `S_NO_ONE` | **403**, always — even for anonymous requesters | guards, `check()` |

`S_NO_ONE` is 403 for everyone because authenticating can never unlock it; a 401 would tell the
client to retry after logging in, which is a lie.

**Why this matters:** SPA auth layers commonly treat 401 as "session expired" and clear the session
(the `@lenne.tech/nuxt-extensions` auth interceptor patches `$fetch`/`fetch` globally and does exactly
this). A permission error answered with 401 therefore logs the user out of the whole app. With this
policy a frontend may treat 401 as "session invalid" — with one exception:
`ErrorCode.EMAIL_VERIFICATION_REQUIRED` is a legitimate 401 (no session exists yet at sign-in) that
must **not** trigger a logout. Branch on the ErrorCode, not on the status alone.

**Writing new denial code:** use the exported factory rather than hand-rolling the decision. It
returns the **native** `ForbiddenException` / `UnauthorizedException`, so `instanceof` checks and
`@Catch(...)` filters in consuming projects keep working:

```typescript
import { accessDeniedException } from '@lenne.tech/nest-server';

// In a service, a custom guard, or a model's securityCheck():
throw accessDeniedException(currentUser);
```

See `src/core/common/exceptions/access-denied.exception.ts` and
`migration-guides/11.27.7-to-11.28.0.md`.

### Malformed ids: 404 / 400, not 500 (v11.42.16+)

A malformed id reaches Mongoose, which throws `mongoose.Error.CastError`. That is not an
`HttpException`, so it escapes `HttpExceptionLogFilter` (`@Catch(HttpException)`), and Nest used to
answer **500** for what is simply "this resource does not exist". `CoreModule` registers
`MongooseCastErrorFilter` as `APP_FILTER`; it decides by where the failing value came from:

| Value of the failed cast | REST | GraphQL |
|--------------------------|------|---------|
| a route parameter (`GET /users/not-an-id`) / a top-level argument (`getUser(id: …)`) | **404** `ErrorCode.RESOURCE_NOT_FOUND` | same |
| the query string or the body / nested in an input object | **400** `ErrorCode.INVALID_FIELD_FORMAT [<path>]` | same |
| not in the request — a broken stored id, a value computed by server code | **500**, Nest's own body and log line | unchanged (Nest rethrows) |

The third row is deliberate: that cast failure is a data or code defect, and answering it as a client
error would hide it from monitoring. The Mongoose message never reaches the client — it names the
model. Opt out with `security.mongooseCastErrorFilter: false`.

**A response whose headers have left (12.19.3).** No status or body can follow it any more. This filter,
`DatabaseUnavailableFilter` and `HttpExceptionLogFilter` close it through `abortSentResponse()`
(`common/helpers/client-gone.helper.ts`), as NestJS 12.7 does in its own filter: a response that is still open
is destroyed, so a stream that broke halfway does not reach the client as a complete, shorter body; one its
writer has ended is left to finish; behind a middleware that replaces `end()` (`compression`) it gets 5 seconds
to end first. Before, the first two ended it and the third threw `ERR_HTTP_HEADERS_SENT`.

Mongoose throws `CastError` only while casting a **query or an update** — `findById`, filters,
`findByIdAndUpdate` / `updateOne` (the path `CrudService.update()` takes). Two neighbours are not
covered and stay a 500:

- a malformed id in a document being **created or saved** (`save()`, `Model.create()`, `insertMany()`
  — the path `CrudService.create()` takes) arrives as a `ValidationError` wrapping the CastError;
  validate reference ids in the input (`validator: () => [IsMongoId()]` on the `@UnifiedField`);
- a `BSONError` from `new Types.ObjectId(bad)` in service code carries no value to classify; validate
  such ids in the service, as `CoreFileService.isMalformedFileId()` does.

### Database outages: 503, not 401 or 500 (v12.16.0+)

A database server that restarts, a MongoDB primary that steps down or a connection that is reset made every request
fail with a generic 500. Worse, the authentication layer read the failed session lookup as "no session": a signed-in
user got **401**, which every frontend reads as "signed out", and a sign-in answered "invalid credentials".

| Piece | What it does |
|-------|--------------|
| `classifyDatabaseOutage()` (`common/helpers/database-outage.helper.ts`) | recognises an outage by the database's own signature: MongoDB driver and Mongoose classes (by name, the libraries are optional), MongoDB server codes, PostgreSQL SQLSTATEs (57P01, 57P03, 08xxx, 53300), mysql2 codes, `pg`'s connection messages; walks `cause`, `driverError`, `originalError`. Says whether the operation can have run (`sent: 'unknown'`) or provably did not (`'no'`) |
| `markDatabaseError()` | a bare socket error (`ECONNRESET`, `ECONNREFUSED`) counts only when it came out of a database connection: `guardPool()` marks what a PostgreSQL connection fails with, mysql2 flags its own as `fatal`. The same code from a project's own `fetch()` stays a 500 |
| `DatabaseUnavailableFilter` | `@Catch(DatabaseOutageError)`, a class that answers `instanceof` with the classification, so the filter claims exactly these errors and every other filter keeps its own. REST: 503 with the `HttpExceptionLogFilter` body; `Retry-After: 5` for GET / HEAD / OPTIONS and for an operation that never reached the database, none for a write that may have run. GraphQL: a field error with `extensions.code: 'SERVICE_UNAVAILABLE'`, `status: 503` (@nestjs/apollo would map a 503 `HttpException` to `INTERNAL_SERVER_ERROR`). `'ai'` / `'mcp'`: the 503 is thrown. One log line per cause and ten seconds. A response whose headers have left is destroyed, not ended (12.19.3, `abortSentResponse()`) |
| `rethrowDatabaseOutage()` | every catch block of the authentication path (Better-Auth middleware, token service, both role guards, `AuthGuard()`, the IAM controller and resolver, the user mapper, the legacy password check, and since 12.17.0 the `/ai/mcp` credential lookup and `CoreAiMcpOAuthService.loadUser()`) throws an outage again instead of answering "no user" |
| `noteBetterAuthDatabaseOutage()` | a route Better-Auth serves itself catches the error in its own handler and answers 500; its logger is the only place that sees the error. Noted per request there, `sendBetterAuthResponse()` answers 503 instead |

Not covered: an outage inside a project's own catch block that turns it into another answer (use
`rethrowDatabaseOutage()` there), and a database that hangs without refusing (a paused server): the driver's own
timeouts decide when the request fails (MongoDB: `serverSelectionTimeoutMS`, `socketTimeoutMS`). A sign-out during an
outage (`POST <basePath>/sign-out`, below a global prefix or URI version too) still answers success and clears the cookies: it is the one route on which
the authentication path goes on anonymous instead of answering 503 (`isIamSignOutRequest()`), because only the server
can clear the httpOnly session cookie; the session itself ends at its expiry. Opt out with
`security.databaseUnavailableFilter: false` (the authentication path then answers 500 for an outage, never 401).

### Depth-Based Optimization (v11.23.0+)

When `process()` is called from within another `process()` call (service cascades like A.create → B.create → C.create), steps 4–6 are **conditionally skipped** on inner calls to avoid redundant work:

| Step | Depth 0 (outermost) | Depth > 0 (nested) |
|------|---------------------|---------------------|
| 1. prepareInput | Runs | Runs |
| 2. checkRights (INPUT) | Runs | Runs |
| 3. serviceFunc | Runs | Runs |
| 4. processFieldSelection | Runs | **Skipped** (unless `populate` explicitly set) |
| 5. prepareOutput (model mapping) | Runs | **Skipped** (secret removal still active) |
| 6. checkRights (OUTPUT) | Runs | **Skipped** |

**Security is maintained** because:
1. Input authorization (step 2) always runs at every depth
2. Output authorization (step 6) runs at the outermost call
3. `CheckSecurityInterceptor` (Safety Net) runs on the final HTTP response

A Node stream is no data: the interceptors leave the response a download route returns (`return pipeFileToResponse(stream, res)`)
and any stream inside other data untouched. Going through one would replace the listeners of its socket.

**Important:** Code running at depth > 0 (cron jobs, queue consumers, event handlers outside the HTTP cycle) must NOT return data directly to external consumers without either an outer depth-0 `process()` call or manual `checkRights` — the output rights check is skipped at depth > 0.

See [process() Performance Optimization](process-performance-optimization.md) for details.

### Key Options

| Option | Type | Default | Effect |
|--------|------|---------|--------|
| `force` | boolean | `false` | Disables checkRights, checkRoles, removeSecrets, bypasses role guard plugin |
| `raw` | boolean | `false` | Disables prepareInput and prepareOutput entirely |
| `checkRights` | boolean | `true` | Enable/disable authorization checks |
| `populate` | object | - | Field selection for population (overrides nested skip) |
| `currentUser` | object | from request | Override the current user |
| `debugProcessInput` | boolean | `false` | Config flag: log when prepareInput changes the input type (performance cost) |

### Alternative: processResult()

For direct Mongoose queries that need population and output preparation but not the full pipeline:

```typescript
// Direct query + simplified processing
const doc = await this.mainDbModel.findById(id).exec();
return this.processResult(doc, serviceOptions);
```

`processResult()` handles population and `prepareOutput()` only. It does **not** perform authorization checks (`checkRights`). Security is handled by the Safety Net (Mongoose plugins for input, interceptors for output). If called outside an HTTP request cycle (cron, queue), call `checkRights` manually before returning data to external consumers.

---

## Safety Net Architecture

The Safety Net ensures security even when developers bypass `CrudService.process()` and use direct Mongoose queries. It consists of two complementary layers:

```
  +-----------------------------------------------------------+
  |  Developer writes direct query                            |
  |                                                           |
  |  const user = await this.mainDbModel.findById(id).exec(); |
  |  return user;  // Plain Mongoose document                 |
  +----------------------------+------------------------------+
                               |
           +-------------------v--------------------+
           |  INPUT PROTECTION                      |
           |  (Mongoose Plugins -- on write)        |
           |                                        |
           |  - Password auto-hashed                |
           |    (mongoosePasswordPlugin)            |
           |                                        |
           |  - Roles guarded                       |
           |    (mongooseRoleGuardPlugin)            |
           |                                        |
           |  - Audit fields set                    |
           |    (mongooseAuditFieldsPlugin)          |
           |                                        |
           |  - Tenant isolation enforced           |
           |    (mongooseTenantPlugin)              |
           |    403 if no valid tenant context       |
           +-------------------+--------------------+
                               |
           +-------------------v--------------------+
           |  OUTPUT PROTECTION                     |
           |  (Response Interceptors)               |
           |                                        |
           |  - Plain -> Model conversion           |
           |    (ResponseModelInterceptor)           |
           |                                        |
           |  - Translations applied                |
           |    (TranslateResponseInterceptor)       |
           |                                        |
           |  - securityCheck() called              |
           |    (CheckSecurityInterceptor)           |
           |                                        |
           |  - @Restricted fields filtered         |
           |    (CheckResponseInterceptor)           |
           |                                        |
           |  - Secret fields removed (fallback)    |
           |    (CheckSecurityInterceptor)           |
           +-------------------+--------------------+
                               |
                      +--------v--------+
                      | Secure Response |
                      +-----------------+
```

### When is process() vs Safety Net used?

| Approach | Input Security | Output Security | Population | Custom Logic |
|----------|---------------|----------------|------------|--------------|
| `process()` | prepareInput + plugins | prepareOutput + interceptors | Yes | checkRights, serviceOptions |
| Direct query + `return` | Plugins only | Interceptors only | No | None |
| Direct query + `processResult()` | Plugins only | prepareOutput + interceptors | Yes | Custom prepareOutput |

**Recommendation:** Use `process()` for full CRUD operations. Use direct queries + Safety Net for simple read-only queries, aggregations, or performance-critical paths.

---

## Decorators Reference

### @Roles() — Method-Level Authorization

Controls who can access a resolver/controller method. Evaluated by the RolesGuard.

```typescript
// Only admins
@Roles(RoleEnum.ADMIN)

// Any authenticated user
@Roles(RoleEnum.S_USER)

// Public access
@Roles(RoleEnum.S_EVERYONE)

// Multiple roles (OR logic — user needs at least one)
@Roles(RoleEnum.ADMIN, 'MANAGER')

// Tenant roles — validated by CoreTenantGuard when multiTenancy is enabled
@Roles(DefaultHR.MEMBER)   // Any active tenant member (level >= 1)
@Roles(DefaultHR.MANAGER)  // At least manager-level (level >= 2)
@Roles(DefaultHR.OWNER)    // Highest role level (level >= 3)
@Roles('auditor')           // Normal role: exact match only
```

**Class and handler (12.17.0):** `@Roles()` on the controller / resolver and on the handler are combined by one rule,
`resolveRouteRoles()`, which every guard, the API-token check, the Swagger document, AI agent functions and
`rolesOfRoute()` ask. `security.routeRoles.combine`: `'extend'` (the handler adds to the class, OR — the lt convention),
`'override'` (a handler with `@Roles()` replaces the class), unset = as before (role guards merge, `CoreTenantGuard`
lets the handler's system roles decide). `@Roles(..., { combine })` overrides it per handler or class. A route with
`@Restricted()` but no `@Roles()` on handler or class is guarded by the `@Restricted()` roles
(`security.routeRoles.restrictedFallback`, default `true`; before 12.17.0 such a route was public). `CoreRouteRolesAuditInitializer`
reports narrowing handlers and fallback routes at boot.

**Note:** `@Roles()` includes JWT authentication. Do NOT add `@UseGuards(AuthGuard(JWT))`. When multiTenancy is enabled, `CoreTenantGuard` checks system roles as OR alternatives first (`S_EVERYONE` → `S_USER` → `S_VERIFIED`). Hierarchy roles use level comparison. Normal (non-hierarchy) roles use exact match. When `X-Tenant-Id` header is present, only `membership.role` is checked (user.roles ignored, except ADMIN bypass). With a system role granting access + header present, membership is still validated to set tenant context.

### @Restricted() — Field-Level Access Control

Controls who can see or modify specific properties. Evaluated by `CheckResponseInterceptor` (output) and `checkRights()` (input).

On **output** a denied field is silently removed (no exception). On **input** the request is
rejected: **403** for an authenticated requester, **401** for an anonymous one, and **403 always**
for `S_NO_ONE` — see [Status Codes: 401 vs 403](#status-codes-401-vs-403-v11280) above.

```typescript
export class User extends CorePersistenceModel {
  // Only admins or the user themselves can see the email
  @Restricted(RoleEnum.ADMIN, RoleEnum.S_SELF)
  email: string = undefined;

  // Only admins can see roles
  @Restricted(RoleEnum.ADMIN)
  roles: string[] = undefined;

  // Only users who are members of the 'teamMembers' array
  @Restricted({ memberOf: 'teamMembers' })
  internalNotes: string = undefined;

  // Restrict for input only (anyone can read, but only admins can write)
  @Restricted({ roles: RoleEnum.ADMIN, processType: ProcessType.INPUT })
  status: string = undefined;
}
```

#### Filtering and sorting (12.25.0+)

`CrudService.find()`, `findOne()` and `findAndCount()` check the fields a client filters and sorts by against the same
restrictions: **403** (401 for an anonymous requester) for a field the caller may not read, and a result limited to the
caller's own records for one readable through `S_CREATOR`, `S_SELF` or `memberOf`. Conditions the server adds
(`filterMerge(args, { … })`), `force` and work outside a request are not checked. Before a client's filter goes to
`aggregate()` or a model, call `this.restrictFilter(query, serviceOptions)`.

#### Nested data: only a DECLARED type is enforced (11.35.0+)

The check recurses, but it can only find metadata for a nested value whose class it knows. An embedded
subdocument read out of MongoDB is a **plain object** (`CoreModel.map()` is a shallow `Object.assign`;
`prepareOutput()` and `ResponseModelInterceptor` map the top level only), and `Object` carries no
`@Restricted` metadata. Before 11.35.0 that meant every nested restriction silently evaluated to "no
restrictions at all"; since 11.35.0 the nested type registry `@UnifiedField` fills is consulted, so a
plain nested value is matched against the class its parent DECLARED — at every level, and for every
item of a declared array.

```typescript
@UnifiedField({ type: () => Insurance })                    // enforced
insurance?: Insurance;

@UnifiedField({ isArray: true, type: () => Insurance })     // enforced, every item
insurances?: Insurance[];

@UnifiedField({ isAny: true })                              // NOT reached — nothing declares the type
extra?: any;
```

An undeclared nested type stays unchecked on purpose: such a value is just as legitimately free-form
JSON, a `Map` or a scalar, and failing closed would strip far more than it protects. **If a nested
field must be protected, declare its type.** A class-level `@Restricted` on a nested type strips the
contents and leaves an empty container (the `checkObjectItself: false` default).

### File access — two layers, and why neither is optional

Files are the one resource whose authorization does NOT go through `CrudService.process()`, so the
decorator model above does not reach them. GridFS is reached through the native MongoDB driver and S3
through its own SDK, which means `mongooseTenantPlugin` never runs on a file store — and that is why
`CoreFileController` and `CoreFileResolver` carry `@SkipTenantCheck()`.

| Layer | What it answers | Where |
|-------|-----------------|-------|
| `file.downloadRoles` / `uploadRoles` / `deleteRoles` | "may this caller reach the route at all" | applied onto the base-class members at boot by `applyFileRoles()`, read by the role guards |
| `CoreFileService.checkRights()` | "…but only THIS file" | the service, once per operation, with `checkInputType` naming the path (`'id'`, `'filename'`, `'filterArgs'`, `'file'`, `'files'`) |

**The first layer cannot express the second.** The role names resolve against `user.roles` — a global
attribute — never against `membership.role`, so no configuration can say "only their own tenant's
files". That sentence needs data, and the data lives in the file's `metadata`.

**File ids are not secrets.** An ObjectId is 4 bytes of timestamp + 5 bytes of randomness generated once
PER PROCESS + a 3-byte incrementing counter, so a caller who holds one valid id (their own upload) knows
the random part and a counter reference point; neighbouring files sit on neighbouring values. The file
routes are also not rate-limited by the framework. So a widened role gate without a per-file rule is
practically enumerable, not theoretically.

Since 11.35.0 the second layer is a declaration rather than code — `file.access`, one value per project
class (`'public'`, `'authenticated'`, `'owner'`, `'tenant'`, or `'custom'` to write your own, the
default). `'owner'` / `'tenant'` also STAMP the metadata they decide on as the service writes. When the
gate is widened past `ADMIN` and neither `file.access` nor an override declares a policy, the service
warns at boot — the difference between a decision and an omission is the only thing a boot check can
usefully detect.

Full model, per-driver behaviour and the audit checklist: `src/core/modules/file/README.md` § Access
control and `src/core/modules/file/INTEGRATION-CHECKLIST.md`.

### @UnifiedField() — Schema & Validation

Single decorator that replaces `@Field()`, `@ApiProperty()`, `@IsOptional()`, and more:

```typescript
export class CreateUserInput extends CoreInput {
  // Required string field (shown in both GraphQL and Swagger)
  @UnifiedField({ description: 'User email address' })
  email: string = undefined;

  // Optional field
  @UnifiedField({ isOptional: true })
  displayName?: string = undefined;

  // Enum field
  @UnifiedField({ enum: RoleEnum, isOptional: true })
  role?: RoleEnum = undefined;

  // Excluded from input (hidden from schema, rejected at runtime)
  @UnifiedField({ exclude: true })
  internalId?: string = undefined;

  // Re-include a field excluded by parent class
  @UnifiedField({ exclude: false })
  parentExcludedField?: string = undefined;
}
```

### @ResponseModel() — REST Response Type Hint

For REST controllers, specifies the model class for automatic response conversion:

```typescript
@ResponseModel(User)
@Get(':id')
async getUser(@Param('id') id: string): Promise<User> {
  return this.mainDbModel.findById(id).exec();
  // Even though this returns a Mongoose document,
  // ResponseModelInterceptor converts it to User model
}
```

**Note:** For GraphQL, the return type is resolved automatically from `@Query(() => User)`.

### @ApiOkResponse() — Swagger + Response Type

For REST controllers with Swagger. Also serves as response type hint for `ResponseModelInterceptor`:

```typescript
@ApiOkResponse({ type: User })
@Get(':id')
async getUser(@Param('id') id: string): Promise<User> { ... }
```

> **NestJS docs:** [Custom decorators](https://docs.nestjs.com/custom-decorators), [OpenAPI](https://docs.nestjs.com/openapi/introduction)

---

## Model System

### Class Hierarchy

```
CoreModel                        Abstract base (map, securityCheck, hasRole)
  |
  +-- CorePersistenceModel       Adds id, createdAt, updatedAt, createdBy, updatedBy
        |
        +-- User                 Your concrete model
```

### Key Methods

#### `Model.map(data)` — Static Factory

Creates a model instance from a plain object or Mongoose document. Copies only properties that exist on the model class (defined with `= undefined`):

```typescript
const user = User.map(mongooseDoc);
// user is now a User instance with securityCheck(), hasRole(), etc.
```

This is what `prepareOutput()` and `ResponseModelInterceptor` call internally.

#### `model.securityCheck(user, force)` — Instance Security

Called by `CheckSecurityInterceptor` on every response object. Override this in your model to implement custom security logic:

```typescript
export class User extends CorePersistenceModel {
  password: string = undefined;
  internalScore: number = undefined;

  override securityCheck(user: any, force?: boolean): this {
    // Remove password from output (should never be returned)
    this.password = undefined;

    // Only admins can see internalScore
    if (!force && !user?.hasRole?.([RoleEnum.ADMIN])) {
      this.internalScore = undefined;
    }

    return this;
  }
}
```

**When securityCheck runs:**
1. `CheckSecurityInterceptor` calls it on every response object
2. `CrudService.process()` runs it via `prepareOutput()` (before the interceptor)
3. Safety Net: `ResponseModelInterceptor` converts to model first → then `CheckSecurityInterceptor` calls securityCheck

### prepareOutput() in Services

Override `prepareOutput()` in your service for custom output transformations:

```typescript
export class UserService extends CoreUserService<User> {
  override async prepareOutput(output: any, options?: any): Promise<User> {
    // Call parent (handles mapping, ObjectId conversion)
    output = await super.prepareOutput(output, options);

    // Custom transformations
    if (output && !options?.force) {
      output.fullName = `${output.firstName} ${output.lastName}`;
    }

    return output;
  }
}
```

---

## REST vs GraphQL Differences

| Aspect | REST | GraphQL |
|--------|------|---------|
| **Entry point** | `@Controller()` class | `@Resolver()` class |
| **Method decorators** | `@Get()`, `@Post()`, `@Patch()`, `@Delete()` | `@Query()`, `@Mutation()` |
| **Input** | `@Body()`, `@Param()`, `@Query()` | `@Args()` |
| **User injection** | `@CurrentUser()` (same) | `@CurrentUser()` (same) |
| **Response type resolution** | `@ResponseModel()` or `@ApiOkResponse()` | Automatic from `@Query(() => Type)` |
| **Context extraction** | `context.switchToHttp().getRequest()` | `GqlExecutionContext.create(context)` |
| **Field selection** | Not available (all fields returned) | GraphQL field selection → population |
| **File uploads** | Standard multipart | `graphqlUploadExpress()` middleware |
| **Subscriptions** | Not supported | WebSocket via `graphql-ws` |

### Guard Context Detection

Guards, interceptors and the `@CurrentUser()` decorator resolve the request through ONE helper,
`resolveGuardRequest()` (`common/helpers/execution-context-request.helper.ts`), for every transport:

| Context type | Request a guard decides on |
|--------------|----------------------------|
| `http` | `context.switchToHttp().getRequest()` |
| `graphql` (HTTP) | `GqlExecutionContext.create(context).getContext().req` |
| `graphql` (WebSocket subscription) | the graphql-ws context `CoreModule`'s `onConnect` recorded the user on |
| `ai` (`@nestjs/ai` agent function, 12.10.0) | `args[1].request` — the HTTP request the call runs in (`caller.request`) |
| `mcp` (`@nestjs/mcp` tool / resource / prompt, 12.10.0) | `args[1].request`; without `request.user`, the user `createMcpTokenVerifier()` verified |

### Agent function and MCP calls (`'ai'` / `'mcp'`, 12.10.0)

`@nestjs/ai` and `@nestjs/mcp` wrap their methods with Nest's `ExternalContextCreator`, so every GLOBAL guard,
interceptor, pipe and filter of the application runs around them — the framework's included, in any project that
installs either package. Their arguments are `[input, call]`: index 0 is what the MODEL or the MCP CLIENT wrote, index 1
the call object the package built from server code.

| Layer | On `'ai'` / `'mcp'` |
|-------|---------------------|
| `RolesGuard`, `BetterAuthRolesGuard`, `AuthGuard()`, `CoreTenantGuard`, API-token enforcement, legacy rate limit | decide on `call.request` exactly as over HTTP, tenant context included — never on index 0. Before 12.10.0 the HTTP fallback returned index 0, so tool arguments `{ "user": { "roles": ["admin"] } }` were the authenticated caller |
| Request-less caller (`caller: { user, scopes }`, a durable run, MCP over stdio) | **anonymous**: `caller.user` is data nothing authenticated. Public methods (`S_EVERYONE`, no `@Roles()`) run, every other one is refused with 401 — by every guard, the tenant guard included ("no request" is never permission) |
| `CheckResponseInterceptor`, `CheckSecurityInterceptor` (`getContextData()`) | filter the result for `call.request.user` (anonymous without a request) — `@Restricted` fields and secret fields never reach the model |
| `ResponseModelInterceptor` | unchanged (no HTTP access) |
| `TranslateResponseInterceptor` | passes the result through (it shapes responses for a reader's language) |
| `HttpExceptionLogFilter`, `MongooseCastErrorFilter` | return nothing, so the package tells the model / client the exception's message — they never touch an HTTP response there |
| `DatabaseUnavailableFilter` | throws the 503 (`ServiceUnavailableException`, `#LTNS_0903`) instead, so the model or client reads "Database temporarily unavailable" and never the driver's message, which can name the database host (12.16.0) |
| `@CurrentUser()`, `@RESTUser()` | `call.request.user` |

The AI module's own tool results (chat loop and `/ai/mcp` `tools/call`) pass `sanitizeToolResultForModel()`:
`securityCheck(user)` on every model instance at any depth (inside arrays and plain wrappers such as `{ success, data }`),
then every secret field (`security.secretFields` and the framework defaults, also under their SQL column names) leaves
the result — a Mongoose document through its stripped `toJSON()`. An MCP OAuth user is shaped like a middleware user
(`toVerifiedAiUser()`: `hasRole()`, `_authenticatedViaBetterAuth`), so role guards and `securityCheck()` work with it.

> **NestJS docs:** [REST Controllers](https://docs.nestjs.com/controllers), [GraphQL Resolvers](https://docs.nestjs.com/graphql/resolvers)

---

## Configuration Reference

All security features are configured in `config.env.ts` under the `security` key:

### Cookies & CORS (since v11.25.0)

| Config Path | Type | Default | Description |
|-------------|------|---------|-------------|
| `cookies` | `boolean \| ICookiesConfig` | `true` | Enable cookie-parser and session cookies |
| `cookies.exposeTokenInBody` | `boolean` | `false` | Keep token in response body alongside cookies |
| `cors` | `boolean \| ICorsConfig` | `undefined` (enabled) | Unified CORS across GraphQL, REST, BetterAuth |
| `cors.allowAll` | `boolean` | `false` | Allow all origins (mirrors request origin) |
| `cors.allowedOrigins` | `string[]` | `[]` | Additional origins beyond appUrl/baseUrl |
| `cors.enabled` | `boolean` | `true` | Enable/disable CORS on all layers |

**Cookie modes:**

| Mode | Config | Token in body | Cookie set | JWT via header |
|------|--------|:---:|:---:|:---:|
| Cookie-only (default) | `cookies: true` | No | Yes | Yes (always) |
| JWT-only | `cookies: false` | Yes | No | Yes |
| Hybrid | `cookies: { exposeTokenInBody: true }` | Yes | Yes | Yes |

> **In hybrid mode the body token and the cookie are DIFFERENT values.** With the JWT plugin active,
> the body carries a JWT while the cookie keeps the opaque Better-Auth session token — Better-Auth
> resolves a session by that opaque value, so a JWT in the cookie authenticates nothing. Treating
> them as one token is what caused 11.36.3, where sign-in succeeded and every following request was
> anonymous. `setSessionCookies()` now refuses a JWT-shaped cookie value. Hybrid mode is confined to
> development and CI: `assertCookiesProductionSafe()` forbids `exposeTokenInBody` in `production`
> and `staging`.

### Guardian Gates

| Config Path | Type | Default | Description |
|-------------|------|---------|-------------|
| `security.checkResponseInterceptor` | `boolean \| object` | `true` | Enable @Restricted field filtering |
| `security.checkSecurityInterceptor` | `boolean \| object` | `true` | Enable securityCheck() calls |
| `security.mapAndValidatePipe` | `boolean \| object` | `true` | Enable input validation |
| `security.mapAndValidatePipe.nonWhitelistedFields` | `'strip' \| 'error' \| false` | `'strip'` | Whitelist behavior |
| `security.mongooseCastErrorFilter` | `boolean` | `true` | Malformed request ids answer 404 / 400 instead of 500 |
| `security.rolesGuardWithoutAuth` | `boolean` | `true` | Enforce `@Roles()` when no auth module is active; `false` leaves such routes public (boot warning) |

### Safety Net — Mongoose Plugins

| Config Path | Type | Default | Description |
|-------------|------|---------|-------------|
| `security.mongoosePasswordPlugin` | `boolean \| { skipPatterns }` | `true` | Auto password hashing |
| `security.mongooseRoleGuardPlugin` | `boolean \| { allowedRoles }` | `true` | Role escalation prevention |
| `security.mongooseAuditFieldsPlugin` | `boolean` | `true` | Auto createdBy/updatedBy |
| `multiTenancy` | `IMultiTenancy` | `undefined` (disabled) | Tenant-based data isolation (header + membership) |

### Safety Net — Response Interceptors

| Config Path | Type | Default | Description |
|-------------|------|---------|-------------|
| `security.responseModelInterceptor` | `boolean \| { debug }` | `true` | Plain → Model auto-conversion |
| `security.translateResponseInterceptor` | `boolean` | `true` | Auto translation application |
| `security.filterFieldRestrictions` | `boolean` | `true` | Filter and sort only by readable fields (12.25.0) |
| `security.maskErrorLogs` | `boolean` | `true` | Errors logged without credentials and quoted values (12.25.0) |
| `security.secretCheck` | `boolean \| { allow }` | `true` | Refuse to start a deployment with weak secrets (12.25.0) |
| `security.secretFields` | `string[]` | `['password', ...]` | Global secret field removal list, added to the defaults; each field is also stripped under its SQL column name (`password_reset_token`, 12.3.1) |
| `security.checkSecurityInterceptor.removeSecretFields` | `boolean` | `true` | Fallback secret removal |

### Role Guard Bypass

```typescript
// Option 1: Programmatic bypass in service code
import { RequestContext } from '@lenne.tech/nest-server';

await RequestContext.runWithBypassRoleGuard(async () => {
  await this.mainDbModel.create({ roles: ['EMPLOYEE'] });
});

// Option 2: CrudService force mode
this.process(serviceFunc, { serviceOptions, force: true });

// Option 3: Config-based (permanently allow roles)
security: {
  mongooseRoleGuardPlugin: { allowedRoles: ['HR_MANAGER'] },
}
```

### Tenant Guard Bypass

```typescript
// Cross-tenant admin operations
import { RequestContext } from '@lenne.tech/nest-server';

const allOrders = await RequestContext.runWithBypassTenantGuard(async () => {
  return this.orderService.find(); // sees all tenants
});

// Exclude specific schemas from tenant filtering
multiTenancy: {
  excludeSchemas: [], // model names, not collection names — this turns isolation OFF per model
}
```

---

## NestJS Documentation Links

| Topic | URL |
|-------|-----|
| **Request Lifecycle** | https://docs.nestjs.com/faq/request-lifecycle |
| **Middleware** | https://docs.nestjs.com/middleware |
| **Guards** | https://docs.nestjs.com/guards |
| **Interceptors** | https://docs.nestjs.com/interceptors |
| **Pipes** | https://docs.nestjs.com/pipes |
| **Custom Decorators** | https://docs.nestjs.com/custom-decorators |
| **Validation** | https://docs.nestjs.com/techniques/validation |
| **Authentication** | https://docs.nestjs.com/security/authentication |
| **Authorization** | https://docs.nestjs.com/security/authorization |
| **MongoDB / Mongoose** | https://docs.nestjs.com/techniques/mongodb |
| **GraphQL** | https://docs.nestjs.com/graphql/quick-start |
| **GraphQL Resolvers** | https://docs.nestjs.com/graphql/resolvers |
| **REST Controllers** | https://docs.nestjs.com/controllers |
| **OpenAPI / Swagger** | https://docs.nestjs.com/openapi/introduction |
| **Dynamic Modules** | https://docs.nestjs.com/fundamentals/dynamic-modules |
