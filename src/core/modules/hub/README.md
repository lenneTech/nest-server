# Hub — Admin Area (Operator Cockpit)

A build-free, ADMIN-gated dashboard of runtime information and admin tools, served directly by the
framework. Inspired by the sister project [nest-base](https://github.com/lenneTech/nest-base)'s Hub,
but adapted to this stack (NestJS + GraphQL + Mongoose) and shipped as **dependency-free server-side
HTML + a vanilla-JS SPA** (no React, no build step) so it works identically in npm- and vendor-mode.

## Enable it

The Hub is **never enabled implicitly** — switch it on per environment:

```typescript
// config.env.ts
{
  hub: true,                          // enabled at /hub, admin-only, default collectors
  // or, with options:
  hub: {
    path: 'hub',                      // default 'hub'
    collectors: { queries: true },    // query profiler is opt-in (enables driver command monitoring)
    mailbox: { mode: 'capture' },     // built-in Mailpit-style mail capture (dev/test)
  },
}
```

Do NOT set `hub` in the `production` block unless you intend the cockpit to be reachable there
(it stays ADMIN-gated). See `IHubConfig` in `interfaces/hub-config.interface.ts` for every option.

## Panels

| Panel                | Route                 | Source                                                          |
| -------------------- | --------------------- | --------------------------------------------------------------- |
| Dashboard            | `/hub`                | health, build info, memory, feature matrix, links               |
| Diagnostics          | `/hub/diagnostics`    | heap/rss, node/platform, collector buffer levels                |
| Logs                 | `/hub/logs`           | in-memory log ring buffer (redacted)                            |
| Request Traces       | `/hub/traces`         | HTTP timing middleware                                          |
| Query Performance    | `/hub/queries`        | MongoDB driver command monitoring (opt-in; MongoDB only)        |
| Cron Jobs            | `/hub/cron`           | `@nestjs/schedule` `SchedulerRegistry` (optional)               |
| Database             | `/hub/db`             | dbStats / per-collection collStats (MongoDB only)               |
| Models / ERD         | `/hub/models`         | Mongoose schemas → Mermaid ER diagram                           |
| Persistence          | `/hub/persistence`    | data sources, and per model: source, database, capabilities     |
| Migrations           | `/hub/migrations`     | `MigrationRunner` status + run/rollback (MongoDB or SQL state)  |
| Files                | `/hub/files`          | listing + delete across all three storage drivers               |
| Config               | `/hub/config`         | full config, secrets masked                                     |
| Auth Migration       | `/hub/auth-migration` | Legacy → IAM progress (BetterAuth, optional)                    |
| Routes / Permissions | `/hub/routes`         | route + role + `@Restricted` map (Permissions module, optional) |
| Error Codes          | `/hub/error-codes`    | de/en catalog (ErrorCode module, optional)                      |
| Email Preview        | `/hub/emails`         | EJS templates rendered with sample data                         |
| Mailbox              | `/hub/mailbox`        | captured outgoing mail (Mailpit replacement)                    |
| AI                   | `/hub/ai`             | AI usage summary (AI module, optional)                          |

Each panel has a `*.json` sidecar (the stable data contract) that the client polls. Optional sources
degrade to an "unavailable" state instead of erroring.

With a SQL data source (`database`, see `.claude/rules/configurable-features.md` → Data Sources) the Database and
Query Performance panels cover the MongoDB connection only and report "unavailable" without one. The Migrations panel
reads the state from the store the framework keeps for the default source: on a SQL default source the
`lt_migrations` table, through the owner connection (`database.ownerUrl`, required there). That presumes
`migrations-utils/migrate.js` passes `database.ownerUrl` to `createMigrationStore()` (see the migrate README). While
it still passes the MongoDB URI, the table stays empty and the MongoDB collection lists the applied migrations; the
panel then reports that conflict and refuses Run and Rollback, which would apply the migrations a second time.

### Files panel

The panel reads all three file metadata stores, not just GridFS — the same three
`CoreFileService.findFileInfo()` consults, wherever `database` routes their metadata
(`fileMetadataCollection()`):

| Store        | Metadata                                                | Bytes live in                   |
| ------------ | ------------------------------------------------------- | ------------------------------- |
| `s3`         | collection `s3-files`, on a SQL source table `s3_files` | the S3 bucket                   |
| `filesystem` | `filesystem-files`, on a SQL source `filesystem_files`  | `file.storageDir` on local disk |
| `gridfs`     | `<bucket>.files` (default `fs.files`), always MongoDB   | MongoDB                         |

Every row carries the `store` it was found in, and `files.json` reports a per-store `count` so an
empty store reads as **empty** rather than as _"this panel does not cover your driver"_. Until
11.34.0 it read `fs.files` alone, so under `file.storage: 's3'` or `'filesystem'` it confidently
answered **0 files** — the worst answer available, since the Hub is what an operator opens precisely
when they are unsure whether an upload landed.

Two properties worth knowing:

- **Delete removes the id from every store that holds it** (12.15.1; before, only the first copy, so the
  GridFS source of `importGridFsFilesToS3()` without `removeSource` kept the file readable). An S3-backed
  copy needs `CoreS3Service` to be configured in this process; without it the action REFUSES
  (`S3 storage is not available.`) before deleting anything, rather than deleting the metadata document and
  orphaning the object in the bucket.
- **Reading never creates a collection.** A GridFS-only deployment does not grow an empty
  `s3-files` / `filesystem-files` from the panel looking at them.

## Actions (mutating)

Enabled by default (`actions: true`). Every mutating request requires the `X-Hub-Request: 1` header
(CSRF defense) and destructive ones a server-validated `confirm` keyword:

| Action                   | Endpoint                                   | Confirm      |
| ------------------------ | ------------------------------------------ | ------------ |
| Run pending migrations   | `POST /hub/actions/migrations/run`         | `RUN`        |
| Rollback last migration  | `POST /hub/actions/migrations/down`        | `DOWN`       |
| Delete file (any driver) | `DELETE /hub/actions/files/:id`            | the filename |
| Cron start/stop/trigger  | `POST /hub/actions/cron/:name/:action`     | the job name |
| Clear collector buffer   | `POST /hub/actions/collectors/:name/clear` | `CLEAR`      |
| Send test mail           | `POST /hub/actions/email/test`             | —            |

Every action writes an audit line: `[HUB-ACTION] <action> by user <id>`.

## Security

- **Auth**: the DATA sidecars (`*.json`) and all actions are `@Roles(RoleEnum.ADMIN)` (configurable
  via `hub.roles`; `false` = public — dangerous). The **shell** (page routes) is public chrome only —
  it shows a **login form** when the data is 401, so the Hub is self-sufficient: an admin can sign in
  directly at the API (email/password → `loginEndpoint`, default `/iam/sign-in/email` → session cookie)
  without the frontend, with a token-paste fallback for cookie-less setups. In fullstack, a
  cross-subdomain session cookie from the app login already authenticates `/hub` — no separate login.
  A **"Sign out"** button in the topbar POSTs to `hub.logoutEndpoint` (default `/iam/sign-out`),
  clears the session cookie + any pasted token, and returns to the login gate. The logout endpoint is
  delivered only in the ADMIN-gated `session.json` payload, never in the public shell.
  - **Public-shell trade-off (by design):** because the shell must render before authentication, its
    HTML source reveals the panel structure, the environment name (shown on the login card) and any
    configured external links (`hub.links.*`) to an unauthenticated request. This is intentional — the
    panel structure is already discoverable via the public `hub.js` — and carries no data: every
    `*.json` sidecar and every action stays ADMIN-gated. Do not place secrets in `hub.links.*` (e.g.
    an internal Mailpit URL) if the shell's origin is reachable by untrusted clients.
- **Action errors**: mutating actions return plain admin-facing messages (not `ErrorCode` catalog
  entries) by design — the `ErrorCode` i18n module is optional and the Hub cannot hard-depend on it.
  The messages are centralized in `hub-action-messages.ts` (`HubActionMessage`) so the wording stays
  consistent and reviewable in one place.
- **CSP**: strict per-request nonce; no `unsafe-inline`; `X-Frame-Options: DENY`; `no-store`.
- **Secrets**: the config viewer deep-clones and masks by key pattern + `security.secretFields` — since 12.5.0
  through the framework-wide `redactSecrets()` / `ConfigService.getRedactedConfig()`, the same view `GET /config`
  serves (`configEndpointResponse()`).
- **Interceptor safety**: sidecars return pre-serialized JSON strings, so the global response
  interceptors never walk/mutate live config.
- **Mailbox guard**: `mode: 'capture'` throws at startup in any **reachable** environment (anything
  whose `env` is not `local`/`development`/`test`/`ci`/`e2e`) — it suppresses outgoing mail.
- **Public-access guard**: `roles: false` (no auth check — public config viewer, logs and destructive
  actions) throws at startup in any **reachable** environment unless `hub.allowPublicAccessInProduction:
  true` is set explicitly. This closes the single most dangerous Hub misconfiguration (a `roles: false`
  copied from a local config into a reachable environment). The reachable check is fail-safe: it treats
  every env name except the known local/test set as reachable, so a custom name (`prod`, `preprod`,
  `staging-2`, …) cannot bypass it. Only acknowledge public access behind a fully-controlled network
  boundary (VPN / IP allow-list / authenticating reverse proxy).
- **No-guard warning**: the Hub registers no guard of its own — its ADMIN gate is enforced by the
  app-wide roles guard: from BetterAuth (IAM), the legacy Auth module, or since 12.21.0 the one that
  stands in without both (the Hub's data and actions answer 401 then). If that one is switched off
  (`security.rolesGuardWithoutAuth: false`) and the Hub is gated, `CoreModule` logs a `SECURITY WARNING`
  at startup, because nothing would then enforce the gate.
- **CSRF**: mutating actions require the `X-Hub-Request` custom header, which forces a CORS preflight
  that a restrictive allowlist rejects for foreign origins — **that header** (not the type-to-confirm
  keyword, which is public UX safety, not a token) is the CSRF barrier. It holds with the default
  `SameSite=Lax` session cookie or Bearer-token auth. Do NOT combine `cors.allowAll: true` with a
  `SameSite=None` cookie (cross-subdomain fullstack): that lets any origin pass the preflight — pin
  `cors` to your `appUrl` instead.
- **Redaction is best-effort (ADMIN-only surfaces)**: the config viewer masks by key pattern +
  `security.secretFields` (a secret under an unusual key can slip); the logs/queries collectors and
  the copy-mode mailbox redact patterned secrets (JWT / Bearer / `key=value` / cookie / reset-link
  path tokens) but cannot catch an arbitrary value logged without a recognizable shape. All are
  ADMIN-gated — treat Hub access as equivalent to config/log read access.

### Routes / Permissions panel vs. the standalone `/permissions` endpoint

The **Routes / Permissions** panel renders the same data as the standalone permissions module — the
full security map (every route + its required roles + `@Restricted` field rules) — but _inside_ the
Hub, so it inherits the Hub's ADMIN gate, per-environment opt-in and strict CSP. It reuses the
permissions **scanner** (`CorePermissionsService`), so it needs the `permissions` module enabled
(`config.permissions`); otherwise the panel degrades to an "unavailable" state.

The two surfaces are **independent** and answer the common "how do I reach it?" questions:

| Situation                                       | How to reach the report                                                                                                                                                                                                                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hub **on**, `permissions` **on**                | Hub → **Routes / Permissions** panel (ADMIN, login-gated by the Hub). The standalone `/permissions` also works per its own `role` (default ADMIN).                                                                                                                         |
| Hub **off**, `permissions` **on** (ADMIN)       | The standalone `/permissions` is ADMIN-gated but has **no login page** — reach it with an ADMIN **session cookie** (be logged in via the app) or a **bearer token** (`Authorization: Bearer <jwt>` from `POST /iam/sign-in/email`), exactly like any other ADMIN endpoint. |
| Hub **off**, want frictionless **local** access | Set `permissions: { role: false }` — public, no auth. Legitimate **only** on a local, non-network-reachable machine, as a conscious opt-in. Never ship it to a reachable environment: the report is a reconnaissance goldmine.                                             |
| `permissions` **off**                           | No report anywhere: `/permissions` is not registered (404) and the Hub panel shows "unavailable".                                                                                                                                                                          |

**Security note:** the permissions report exposes your entire authorization model. Keep it ADMIN
(the default) everywhere it could be reachable; use `role: false` only behind a network boundary you
fully control. In production the framework's own config does not register the permissions module at all.

## Collectors

Three in-memory ring buffers (fixed capacity, no timers, per-app-instance — parallel-test-safe):

- **Logs** — installs a chaining `Logger.overrideLogger()` delegate (no main.ts change), restored on shutdown.
- **Traces** — an Express middleware registered only when enabled (zero cost otherwise).
- **Queries** — MongoDB driver command monitoring; records value-free query SHAPES (N+1 templates), never values.
  Enabling it opts the driver into `monitorCommands` from `core.module.ts`.

The mailbox (`hub.mailbox`) uses the same buffer.

### Multi-replica

**Without Redis** each buffer is process-local, so a pod only ever shows the logs, traces,
queries and mails it produced itself. Behind a load balancer that makes the panels look
lossy — every poll may hit a different pod and show a different slice. Route `/hub` to a
single replica (sticky routing) if you need a coherent view.

**With Redis** (`ServerOptions.redis`) all four collectors mirror into shared, capped Redis
lists (`<keyPrefix>:hub:{logs,traces,queries,mailbox}`) and read from there, so every pod
shows the merged cluster-wide view and "clear" clears it everywhere. Sequence numbers come
from a shared counter, so the panels' cursor-based polling keeps working across replicas.

Writes are fire-and-forget — the collectors sit in hot paths and their API stays synchronous.
If Redis is unreachable a read answers with the client's cursor and no entries (a diagnostics
panel must not be the thing that breaks), so the panels show nothing new during an outage, and
the first poll after it delivers what was missed. Until 12.1.0 the read fell back to the local
buffer, whose sequence numbers count per replica: the next poll after the outage then repeated
or skipped entries.

#### Cost: Redis write volume scales with your traffic

**Know this before enabling `redis` together with `hub.collectors`.** Every mirrored entry costs a
3-command `MULTI` (`INCR` the shared sequence counter, `LPUSH` the JSON-serialized entry, `LTRIM`
back to the buffer capacity). There is **no sampling** — each retained entry is one `MULTI`:

| Collector | One mirror write per                                    | Rough volume                                                         |
| --------- | ------------------------------------------------------- | -------------------------------------------------------------------- |
| Logs      | log line at a captured level (`collectors.logs.levels`) | 3 Redis commands × your log rate                                     |
| Traces    | HTTP request outside the excluded path prefixes         | 3 Redis commands × your request rate                                 |
| Queries   | monitored MongoDB command (opt-in)                      | 3 Redis commands × your query rate — usually the highest of the four |
| Mailbox   | outgoing mail                                           | negligible                                                           |

At 500 req/s with request tracing on, that is ~1 500 extra Redis commands per second before the log
lines are counted. The buffers stay capped in memory (`LTRIM` holds them at the configured
capacity), so this is a **throughput** cost on the Redis instance, not a growth problem — but it is
a cost that lands on the same Redis your rate-limit counters, cron leases and subscriptions use.

Two ways to keep it out of the way, both deliberate choices rather than defaults:

- **Give the Hub a dedicated Redis database or instance.** `redis.db` picks a numbered database on
  the same server (cheap, still one instance's throughput); a separate instance isolates it fully.
  Either way set `redis.keyPrefix` so environments cannot collide.
- **Accept the volume knowingly**, and keep `collectors.queries` off (it is opt-in for exactly this
  reason) unless you are actively profiling. Turning individual collectors off via
  `hub.collectors` removes their mirror writes entirely.

A single-replica deployment gains nothing from mirroring — leave `redis` unset, or the Hub
collectors off, and every buffer stays process-local at zero Redis cost.

## Overrides

```typescript
CoreModule.forRoot(envConfig, {
  hub: { service: MyHubService, htmlService: MyHubHtmlService },
});
```

Fields: `controller`, `actionsController`, `service`, `htmlService`, `actionsService`.

See [INTEGRATION-CHECKLIST.md](./INTEGRATION-CHECKLIST.md) for setup in a consumer project.