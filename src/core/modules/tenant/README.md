# CoreTenantModule

Header-based multi-tenancy for @lenne.tech/nest-server.

## Overview

Enables tenant-based data isolation where:

- Users can be members of multiple tenants
- The active tenant is selected per-request via `X-Tenant-Id` header
- Data is automatically filtered by tenant (via the existing Mongoose tenant plugin)
- Tenant membership and roles are validated per-request

## Architecture

```
Request + X-Tenant-Id Header
  -> RequestContextMiddleware (lazy getters for tenant context)
  -> Auth Middleware (sets req.user)
  -> CoreTenantGuard (validates membership, sets req.tenantId)
  -> Mongoose Tenant Plugin (filters queries by context.tenantId)
```

**Defense-in-depth:** Two layers of protection:

1. **Guard level:** CoreTenantGuard validates membership and sets `tenantId` (only after successful check)
2. **Plugin level:** Safety Net — refuses access to a tenantId-scoped schema without valid tenant context: 401 when nobody is signed in (since 12.11.3 — an expired session must reach the sign-in), 403 for a signed-in caller

## Configuration

```typescript
// config.env.ts

// Disabled (default) - zero overhead
// multiTenancy: undefined

// Enabled with defaults
multiTenancy: {},

// Enabled with custom settings
multiTenancy: {
  headerName: 'x-tenant-id',        // Header name (default: 'x-tenant-id')
  membershipModel: 'TenantMember',  // Mongoose model name (default)
  adminBypass: true,                 // System admins bypass membership (default: true)
  excludeSchemas: [], // OFF SWITCH for isolation, per model — see the warning below
  cacheTtlMs: 30000,                // Membership cache TTL in ms (default: 30s, 0 = disabled)
  roleHierarchy: {                   // Custom role hierarchy (default below)
    member: 1,
    manager: 2,
    owner: 3,
  },
},

// Pre-configured but disabled
multiTenancy: { enabled: false },
```

### `excludeSchemas` is an OFF SWITCH for isolation — read this before adding an entry

A listed model gets **no tenant filter at all**: every query on it returns every tenant's rows. That
is correct for a genuinely global collection and a data leak for anything else. The plugin only ever
attaches to schemas that declare a `tenantId` field, so listing such a model overrides the intent of
whoever declared it — since 11.35.0 that logs a warning naming the model.

| Situation                                                                      | Do                                                                                                                  |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Truly global lookup table (no `tenantId`)                                      | nothing — the plugin never attached                                                                                 |
| Global USERS: one account reaches several tenants, memberships carry the scope | `excludeSchemas: ['User']` is correct                                                                               |
| Per-tenant users: `User` has a `tenantId`                                      | do **not** list `User` — that switches isolation off for the account collection                                     |
| `populate()` returns null across tenants                                       | that is the isolation working. Scope the reference, or confirm the target really is global — do not silence it here |
| Membership model (`TenantMember`)                                              | added automatically, no entry needed                                                                                |

Earlier versions of this README suggested `excludeSchemas: ['User', 'Session']` as an example. That
suggestion is withdrawn: it is only right for the global-user model, and it was being copied into
projects whose users are per-tenant.

## Components

| Component                   | Purpose                                                  |
| --------------------------- | -------------------------------------------------------- |
| `CoreTenantMemberModel`     | User-tenant membership (join table with role + status)   |
| `CoreTenantGuard`           | APP_GUARD validating tenant header + membership          |
| `CoreTenantService`         | Membership CRUD (add, remove, update role, find)         |
| `@SkipTenantCheck()`        | Method/class decorator to skip tenant validation         |
| `@ResolveTenantSelection()` | Establish the tenant on a route without header (12.13.0) |
| `@CurrentTenant()`          | Parameter decorator extracting validated tenant ID       |
| `TenantMemberStatus`        | Enum: ACTIVE, INVITED, SUSPENDED                         |
| `DefaultHR`                 | Type-safe constants for default hierarchy roles          |
| `createHierarchyRoles()`    | Generate type-safe constants from custom hierarchy       |

## Usage

### Protecting Endpoints with Hierarchy Roles

Use `@Roles()` with hierarchy role strings. Higher levels include lower levels (level comparison).

```typescript
import { Roles, CurrentTenant, DefaultHR } from '@lenne.tech/nest-server';

@Controller('projects')
export class ProjectController {
  @Get()
  @Roles(DefaultHR.MEMBER) // any active member (level >= 1)
  async list(@CurrentTenant() tenantId: string) {
    return this.projectService.find({ tenantId });
  }

  @Put(':id')
  @Roles(DefaultHR.MANAGER) // at least manager level (level >= 2)
  async update(@Param('id') id: string, @Body() body: UpdateDto) {
    return this.projectService.update(id, body);
  }

  @Delete(':id')
  @Roles(DefaultHR.OWNER) // highest level only (level >= 3)
  async delete(@Param('id') id: string) {
    return this.projectService.delete(id);
  }
}
```

### Hierarchy Roles

The role hierarchy defines levels where higher includes lower:

| Role Key  | Level | Can Access                 |
| --------- | ----- | -------------------------- |
| `owner`   | 3     | Everything                 |
| `manager` | 2     | MANAGER + MEMBER endpoints |
| `member`  | 1     | MEMBER endpoints only      |

Multiple roles can share the same level (e.g., `editor: 2, manager: 2` → equivalent access).

### Custom Hierarchy

```typescript
// config.env.ts
multiTenancy: {
  roleHierarchy: { viewer: 1, editor: 2, manager: 2, admin: 3, owner: 4 },
}

// roles.ts — type-safe constants
import { createHierarchyRoles } from '@lenne.tech/nest-server';
export const HR = createHierarchyRoles({ viewer: 1, editor: 2, manager: 2, admin: 3, owner: 4 });
// HR.VIEWER = 'viewer', HR.EDITOR = 'editor', HR.MANAGER = 'manager', HR.ADMIN = 'admin', HR.OWNER = 'owner'

// resolver.ts
@Roles(HR.EDITOR)  // requires level >= 2 (editor, manager, admin, owner all pass)
```

### Normal (Non-Hierarchy) Roles

Roles not in `roleHierarchy` use exact match — no higher role can compensate:

```typescript
// membership.role = 'auditor' → @Roles('auditor') passes, @Roles('manager') fails
@Roles('auditor')
async auditLog(@CurrentTenant() tenantId: string) { ... }
```

### System Roles as OR Alternatives

When `@Roles()` includes system roles (`S_EVERYONE`, `S_USER`, `S_VERIFIED`, and since 12.17.0 `S_SELF`), `CoreTenantGuard` checks them **before** real roles in priority order. If a system role is satisfied, access is granted immediately — real roles in the same decorator are OR alternatives, not additional requirements.

```typescript
@Roles(RoleEnum.ADMIN)    // Class: admin can always access all methods
@Controller('users')
class UserController {
  @Roles(RoleEnum.S_USER)  // Method: any authenticated user (extends class ADMIN via OR)
  getProfile() { ... }     // → admin OR authenticated user can access

  @Roles(RoleEnum.S_EVERYONE) // Method: public endpoint (extends class ADMIN via OR)
  getPublicInfo() { ... }     // → anyone can access
}
```

**Method-level system roles take precedence** for the system role check. Class `@Roles(S_EVERYONE)` does not make a method `@Roles(S_USER)` endpoint public — the method's `S_USER` applies. Since 12.17.0 one rule decides this for every guard (`security.routeRoles.combine`: unset = this behaviour, `'extend'` = the same everywhere, `'override'` = a method's roles replace the class's); a method narrower than its class is reported at boot.

| System Role | No Header                                | Header Present                                                 |
| ----------- | ---------------------------------------- | -------------------------------------------------------------- |
| S_EVERYONE  | Pass (public)                            | Pass + optional tenant context enrichment                      |
| S_USER      | Pass if authenticated                    | Pass if authenticated member; admin bypass applies             |
| S_VERIFIED  | Pass if verified                         | Pass if verified member; admin bypass applies                  |
| S_SELF      | Pass if the route's `id` is the caller's | Pass if it is and the caller is a member; admin bypass applies |

`S_SELF` (12.17.0): the route parameter `id`, a GraphQL `id` argument or an agent / MCP call's `id` argument equals the
caller's id — `grantsSelf()`, the rule both role guards apply. Before, `@Roles(S_SELF, ADMIN)` refused a member their
own record under multi-tenancy.

### Tenant Context Rule

**When a tenant header is present:** For real role checks, only `membership.role` is checked. `user.roles` is ignored (except ADMIN bypass). For system role checks (`S_USER`, `S_VERIFIED`, a matching `S_SELF`), membership is validated to set tenant context (`tenantId`, `tenantRole`), but access depends on membership existence, not role level.

**When no tenant header:** `user.roles` is checked instead. Hierarchy roles use level comparison, normal roles use exact match.

```typescript
// Example: user.roles=['manager'], tenant membership.role='member'
// @Roles(DefaultHR.MANAGER) with X-Tenant-Id header → 403 (member < manager)
// @Roles(DefaultHR.MANAGER) without header → 200 (user.roles manager(2) >= manager(2))
```

### Refusal Codes

Every 403 of the guard carries a translatable error code; the text behind the code is the guard's
original wording, so a substring match on it keeps working:

| Code        | Message                       | Refused because                                                                         |
| ----------- | ----------------------------- | --------------------------------------------------------------------------------------- |
| `LTNS_0103` | `Not a member of this tenant` | the header names a tenant the user has no active membership in                          |
| `LTNS_0104` | `Insufficient tenant role`    | the membership role does not satisfy the required tenant role                           |
| `LTNS_0105` | `Insufficient role`           | `user.roles` does not meet the required role (no header, or a `@SkipTenantCheck` route) |
| `LTNS_0106` | `Tenant is inactive`          | `multiTenancy.isTenantActive` reports the header's tenant as switched off               |
| `LTNS_0107` | `Verification required`       | an `S_VERIFIED` endpoint, and the user is not verified                                  |

A project that calls tenants something else overrides the translations in its own error registry
(`errorCode.additionalErrorRegistry`, registered after the core and therefore winning).

### Skipping Tenant Checks

Use `@SkipTenantCheck()` for endpoints that intentionally work without tenant context:

```typescript
@SkipTenantCheck()
@Roles(RoleEnum.S_USER)
async listMyTenants() { ... }
```

Note: `@SkipTenantCheck()` with hierarchy roles still checks `user.roles` (no tenant context).
It also suppresses tenant membership validation for `S_USER`/`S_VERIFIED` system role paths — when set, these roles still enforce authentication/verification but skip the membership check even when a tenant header is present.

### Routes Without Tenant Header (`@ResolveTenantSelection()`, `selectionCookie`, 12.13.0)

A browser cannot send the tenant header with `<img src>`, a download link or a plain form post, and the
app's own tenant cookie lives on the app's host. A route carrying `@ResolveTenantSelection()` (the
framework's file controller and resolver do, also with `@SkipTenantCheck()`) gets its tenant after the
access decision, in this order — and since 12.15.1 a TUS upload too, through `resolveSelection` of
`core-tenant-context.registry.ts` (same implementation, `CoreTenantGuard.selectTenant()`):

1. the tenant header: an active membership; a foreign tenant answers 403 (on a public route: no tenant)
2. the selection cookie, when configured: an active membership; otherwise ignored and cleared
3. the caller's only active membership

Every candidate needs an active membership in an active tenant; an administrator under `adminBypass`
gets the named tenant or none. Several memberships and no selection: no tenant, never a guess.

```typescript
multiTenancy: {
  selectionCookie: true,                 // cookie lt-tenant-id, __Host-lt-tenant-id where cookies are Secure
  // selectionCookie: { name: 'my-tenant' } // another base name; `{ enabled: false }` off
}
```

The guard writes the cookie whenever a request's tenant header passed its check (HttpOnly,
SameSite=Lax, Path=/, no Domain, session cookie; `Secure` like the auth cookies). It is a selection, not
a right. Keep its name apart from the app's tenant cookie (nuxt-extensions: `lt-tenant`): behind
`apiProxy` both live on one host.

### Admin Bypass

System admins (`RoleEnum.ADMIN`) bypass the membership check by default.
Disable with `multiTenancy: { adminBypass: false }`.

`adminBypass: false` promises that a platform administrator has no way into a tenant. Since 11.42.0
two paths that went around that promise follow it too:

- **Credentials:** `CoreUserService.update()` refuses a change of another account's e-mail address or
  password (403) — for any caller, including the account's creator and other administrators. Exempt:
  the account itself, profile fields, an unchanged address sent along, and system work without a
  current user (invitation, password reset). Administrator TARGETS are deliberately not exempt: an
  administrator may write `roles`, so promote-then-change would open every account. Override
  `assertCredentialChangeAllowed()` to adjust.
- **AI tools** (chat and MCP): no ADMIN bypass in the tool registry; tenant-role tools need a
  membership role like anyone's.
- **Files** (12.13.0): the `file.access: 'tenant'` preset no longer lets an administrator read another
  tenant's files; an administrator reads them as an active member of that tenant.

### Deactivated Tenants (`isTenantActive`, since 11.42.0)

The guard validates a membership and nothing else, so a tenant a project switched off keeps working —
for members, API tokens and the header-less tenant list — unless the project tells the guard:

```typescript
// config.env.ts
multiTenancy: {
  // Any database: the project's tenant model, registered with CorePersistenceModule.forFeature()
  isTenantActive: async (tenantId, { store }) => (await store('Tenant').findById(tenantId))?.active !== false,
}
```

`store(modelName)` returns the data store of a model registered with `CorePersistenceModule.forFeature()` in the
running application, wherever `database` routes it. For a model registered any other way (`MongooseModule.forFeature()`,
which `lt server module` generates) it throws a `DataSourceConfigError`, and the request is refused: answering
`undefined` would make a hook written with `?.` count every deactivated tenant as active. `context.connection` (the MongoDB connection) is still passed
for a lookup on MongoDB only:
`(await connection.collection('tenants').findOne({ _id: new Types.ObjectId(tenantId) }))?.active !== false`.

| Path                                                           | Deactivated tenant                                                                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Header + tenant role, or `S_USER` / `S_VERIFIED` with a header | **403** `#LTNS_0106: Tenant is inactive`                                                                                                                                                   |
| Tenant API token                                               | **403**                                                                                                                                                                                    |
| `S_EVERYONE` with a header                                     | not blocked, but no tenant context is set                                                                                                                                                  |
| No header                                                      | dropped from the user's tenant list — its data stays out of reach                                                                                                                          |
| GraphQL over WebSocket                                         | no tenant resolved for a new subscription; an open one is closed (4403) on `invalidateTenant()`, or at its next event once `graphQl.subscriptionRevalidationMs` has passed (since 11.42.3) |
| Admin under `adminBypass`                                      | still allowed — somebody has to be able to switch it back on                                                                                                                               |

The hook is asked **after** the membership check, so a non-member learns nothing about a tenant's
state. Return `false` for inactive; anything else counts as active. Answers are cached for
`cacheTtlMs`; call `tenantGuard.invalidateTenant(tenantId)` right after switching a tenant on or off
(broadcast to every replica with Redis). A function cannot come through `NSC__*` — set it in
`config.env.ts`. A custom guard can override the protected `isTenantActive(tenantId)` instead.

### Service-Level Role Checks (`assertTenantRole`, since 11.42.0)

`@Roles()` protects a controller or resolver method — the route, not the operation. MCP tools, AI tools,
queue processors and other services call the service directly and never pass that route. Enforce a
tenant role in the service itself to close every entry point at once:

```typescript
import { assertTenantRole, DefaultHR } from '@lenne.tech/nest-server';

async updateAiModels(input: AiModelsInput, serviceOptions?: ServiceOptions) {
  assertTenantRole(DefaultHR.OWNER, 'Only owners may change the AI models');
  // …
}
```

Decided like the guard decides `@Roles()` on the header path: `adminBypass` passes, a global role
answers from `user.roles`, a tenant role from the request's membership role (by hierarchy; without
tenant context it fails). Several roles are alternatives. `hasTenantRole(...roles)` answers the same
question as a boolean.

| Caller                                                                                     | Result  |
| ------------------------------------------------------------------------------------------ | ------- |
| Signed in, role held                                                                       | passes  |
| Signed in, role not held                                                                   | **403** |
| Anonymous client request (public route)                                                    | **401** |
| System work — no request context, or one no client request created (cron, migration, seed) | passes  |

The last two rows are told apart by `RequestContext.fromRequest`, which `RequestContextMiddleware` and
the GraphQL WebSocket context set. Treating "no current user" alone as system work would wave the
anonymous caller of a public route through.

### Filtering Without Header

| User State                                            | Filter Applied                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------- |
| Not authenticated, no context                         | Safety Net: 401 `UnauthorizedException` on tenantId-schemas         |
| Authenticated, no memberships                         | Safety Net: 403 `ForbiddenException` on tenantId-schemas            |
| Authenticated, has memberships                        | `{ tenantId: { $in: [user's tenant IDs] } }`                        |
| Authenticated + hierarchy role                        | `{ tenantId: { $in: [qualified tenant IDs] } }` (filtered by level) |
| Admin without header                                  | No filter (sees all data via `isAdminBypass`)                       |
| Tenant deactivated (`isTenantActive` returns `false`) | Dropped from the user's tenant IDs (11.42.0+)                       |

## Extending via Module Inheritance

```typescript
@Injectable()
export class TenantService extends CoreTenantService {
  override async addMember(tenantId: string, userId: string, role?: string) {
    const member = await super.addMember(tenantId, userId, role);
    await this.notificationService.sendInvite(userId, tenantId);
    return member;
  }
}

// module
CoreTenantModule.forRoot({ service: TenantService });
```

## Performance Considerations

### Membership Cache (since 11.21.1)

The `CoreTenantGuard` uses an in-memory TTL cache for membership lookups and tenant ID resolution. This avoids repeated DB queries when the same user accesses the same tenant across multiple requests.

```typescript
// config.env.ts — configure or disable the cache
multiTenancy: {
  cacheTtlMs: 30000, // default: 30s. Set to 0 to disable.
}
```

**Cache behavior:**

- **Positive-only:** Only active memberships are cached. Non-member lookups always hit the DB (security-first).
- **Auto-invalidation:** `CoreTenantService.addMember/removeMember/updateMemberRole` automatically invalidate the cache.
- **Config-change detection:** Cache is flushed when `multiTenancy` config changes (e.g., `roleHierarchy` update).
- **Bounded:** Max 500 entries with FIFO eviction. Memory overhead: ~100-250 KB.

**Important:** The cache storage itself is always process-local — every replica keeps its own map. What changed in 11.33.0 is how _invalidations_ travel: with `redis` configured they are broadcast, without it they are not (see below). A membership change that happens **outside** `invalidateUser()` / `invalidateAll()` — a direct DB write, an admin tool, a migration — is still invisible to every replica until `cacheTtlMs` expires. Set `cacheTtlMs: 0` for security-sensitive deployments.

### Manual Cache Invalidation

When extending `CoreTenantService` with custom membership mutation methods, call `invalidateUser()` after changes:

```typescript
@Injectable()
export class TenantService extends CoreTenantService {
  async customMembershipChange(tenantId: string, userId: string) {
    // ... your logic ...
    this.tenantGuard?.invalidateUser(userId);
  }
}
```

Use `invalidateAll()` to flush the entire cache (e.g., after bulk operations).

Both are **instance** methods on the singleton `CoreTenantGuard` — inject it and call
`this.tenantGuard?.invalidateUser(userId)`. There is no static equivalent.

#### Cross-replica invalidation (since 11.33.0)

`invalidateUser()` / `invalidateAll()` are no longer a purely local clear:

| Setup                  | What happens                                                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`redis` configured** | The local caches are cleared **and** the invalidation is published to `<keyPrefix>:tenant-cache:invalidate`. Every replica subscribed to that channel clears its own caches, so a membership change takes effect fleet-wide within one round trip. |
| **No `redis`**         | Only the calling process clears. Other replicas keep serving the stale membership until `cacheTtlMs` expires — the pre-11.33.0 behaviour.                                                                                                          |

Mechanism, for anyone extending the guard (`core-tenant.guard.ts`):

- The channel is namespaced with the framework's Redis key prefix, so two applications sharing one Redis instance do not clear each other's caches. Two **stages** of the same application do, unless you set `redis.keyPrefix` or `redis.db`.
- The message is `{ scope: 'user', userId }`, `{ scope: 'tenant', tenantId }` (from `invalidateTenant()`, 11.42.0+) or `{ scope: 'all' }`, JSON-encoded.
- Subscription uses the shared subscriber connection from `CoreRedisService.getSubscriber()`; the listener is held in a field and detached on destroy, because that connection is shared.
- **The channel is registered with `CoreRedisService.subscribeChannel()` (12.1.1+)**, which subscribes it again on every `ready` of the subscriber connection. Before, a subscribe that failed because Redis was down at boot was logged on `debug` and never repeated: that replica received no invalidation for its whole life, so a removed membership or a deactivated tenant stayed valid there until `cacheTtlMs`. A failed subscribe is now a warning, and the subscription is established as soon as Redis answers.
- **A received broadcast clears locally and does NOT re-publish** (`applyInvalidation()` → `clearUser()` / `clearAll()`, the no-broadcast variants). Re-publishing would bounce the message around the cluster forever.
- **Publishing is fire-and-forget and failures are debug-level only.** A missed broadcast is not an error: it merely leaves the other replicas' caches stale until their TTL — exactly the no-Redis behaviour. Nothing about a request path depends on the broadcast succeeding.

### Removing a Tenant (`purgeTenantData`, since 12.3.0)

The core has no tenant model, so it cannot notice that a project deleted one — but it knows every place where it
stores tenant data itself. When the project deletes its tenant record, it calls:

```typescript
const report = await this.tenantService.purgeTenantData(tenantId);
// { TenantMember: 4, Invoice: 120, ApiToken: 2, AiConnection: 1 } — models with nothing to delete are left out

// Count first, e.g. for a confirmation dialog:
await this.tenantService.purgeTenantData(tenantId, { dryRun: true });

// Leave a model alone (in addition to multiTenancy.excludeSchemas):
await this.tenantService.purgeTenantData(tenantId, { exclude: ['AuditEntry'] });
```

| Step | What is deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | Every way in, so nobody writes into the tenant while its data goes: each membership in any status (`deleteAllMembers()`), its cached access invalidated at once — on every replica with Redis — the tenant's API tokens (`tenant`), which need no member, since 12.19.1 the MCP OAuth codes and refresh tokens bound to the tenant at the consent (`boundTenant`), and since 12.19.2 the one-time download links issued in the tenant (`downloadTickets`, `boundTenant`) |
| 2    | Every model registered with `CorePersistenceModule.forFeature()` that has a `tenantId` path, on whatever database it is routed to — the project's own models included                                                                                                                                                                                                                                                                                                    |
| 3    | Models with a `tenantId` path registered only through `MongooseModule.forFeature()` (MongoDB)                                                                                                                                                                                                                                                                                                                                                                            |
| 4    | Core models that name the tenant in another field: AI budget limits, connection preferences, tool grants and tool policies (`scope: 'tenant'`, `refId`)                                                                                                                                                                                                                                                                                                                  |
| 5    | AI connections: one only this tenant could use is deleted; from a shared one only the tenant is removed. An empty `tenantIds` list means "every tenant", so emptying it would hand the connection to all of them                                                                                                                                                                                                                                                         |

Not deleted:

- models in `multiTenancy.excludeSchemas` — a `tenantId` there is not ownership — and models named in `exclude`;
- users (the `users` table or collection): they are global and may belong to other tenants. That holds where `User`
  carries a `tenantId` too (per-tenant users): delete those through the user service before the purge, which also
  ends their Better-Auth sessions and accounts;
- **files**: the file metadata carries no `tenantId`, and only the project knows which files (GridFS, S3, file system)
  belonged to the tenant. Delete them through `CoreFileService` before the purge (a TUS upload records
  `metadata.tenantId`);
- references the core does not know of, e.g. a `companyId` field. Add them by overriding the protected
  `purgeTenantRecords()` and calling `super`.

The memberships cannot be excluded. Records go in batches of 1000 ids, so a large tenant never holds a synchronized
model's change lock (and with it every other tenant's writes to that model) for the whole purge. A synchronized model
(offline sync) keeps a tombstone per deleted record until the tombstone purge removes it. The purge runs as a system operation (no tenant filter), so call it only from a route that
checked who may delete the tenant.

`tenantGuard.invalidateTenant(tenantId)` clears the tenant's cached memberships as well (since 12.3.0). Before, it
forgot only the `isTenantActive` answer, so memberships removed without `invalidateUser()` kept counting for up to
`cacheTtlMs`.

### SkipTenantCheck

For high-frequency endpoints that don't access tenant-scoped data, use `@SkipTenantCheck()` to avoid the membership lookup entirely.

## Security Notes

> **Defense-in-Depth:** The Mongoose tenant plugin uses `tenantId` from `RequestContext`, which is only set by `CoreTenantGuard` after successful membership validation. The raw `X-Tenant-Id` header is **never** used directly for filtering. Even if the guard is bypassed (e.g., via `@SkipTenantCheck()`), the plugin's Safety Net refuses access to a tenantId-scoped schema without valid tenant context (401 when nobody is signed in, 403 otherwise).

> **Explicit tenantId on writes:** The plugin only auto-sets `tenantId` on new documents when no explicit value is provided. Service-layer code that accepts user-supplied `tenantId` as a creation parameter could allow cross-tenant writes. Never pass user-supplied `tenantId` directly to `create()` or `new Model()`.

### Secured Membership Controller Example

When building a tenant management UI, protect membership endpoints:

```typescript
@Controller('tenants/:tenantId/members')
export class TenantMemberController {
  @Get()
  @Roles(DefaultHR.MANAGER)
  async listMembers(@CurrentTenant() tenantId: string) {
    return this.tenantService.findMemberships(tenantId);
  }

  @Post()
  @Roles(DefaultHR.OWNER)
  async addMember(@CurrentTenant() tenantId: string, @Body() body: AddMemberDto) {
    return this.tenantService.addMember(tenantId, body.userId, body.role);
  }
}
```

### BetterAuth (IAM) Integration

When both Multi-Tenancy and BetterAuth are active, IAM endpoints (sign-up, sign-in, sign-out,
session, etc.) automatically skip tenant validation by default. This is because authentication
typically happens before tenant context is established.

**Behavior with `skipTenantCheck: true` (default):**

- No `X-Tenant-Id` header → skip tenant validation, proceed without tenant context
- `X-Tenant-Id` header IS provided → validate normally (membership check, tenant context set)

The tenant is optional but respected when present. This allows tenant-aware auth flows
(subdomain-based, invite links, etc.) to coexist with the default cross-tenant behavior.

**Configuration:**

```typescript
// config.env.ts — Default: skip tenant validation on IAM endpoints (most projects)
betterAuth: {
  skipTenantCheck: true, // (default) No X-Tenant-Id header → skip; header present → validate
}

// config.env.ts — Tenant-aware auth (subdomain-based, invite links, SSO per tenant)
betterAuth: {
  skipTenantCheck: false, // IAM endpoints ALWAYS require valid X-Tenant-Id header
}
```

When `skipTenantCheck: false`, IAM endpoints will require a valid `X-Tenant-Id` header
and the user must be a member of that tenant for protected endpoints.

## API Tokens

`apiTokens` (see `src/core/modules/api-token/README.md`) adds bearer tokens that respect every rule in
this module:

- A **TENANT token** belongs to one tenant, is managed by members holding `apiTokens.manageRole`, and
  acts with the LOWEST role of `roleHierarchy` inside that tenant only — an `X-Tenant-Id` naming another
  tenant is refused, and `@SkipTenantCheck()` does not unbind it. The boot refuses a hierarchy in which
  that lowest role would reach the manage role.
- A **USER token** acts as its user through the ordinary membership checks of `CoreTenantGuard`, with
  global roles removed (no admin bypass), optionally restricted to one tenant and capped by
  `maxTenantRole`.

Both are denied on routes without `@ApiTokenScopes()`. **When you delete a tenant, call
`CoreTenantService.purgeTenantData()` (or at least `CoreApiTokenService.deleteAllForTenant()`)** — the core has no
tenant model to notice the deletion, and a tenant token does not depend on any member, so it keeps authenticating
until then.

## Related

- [Integration Checklist](./INTEGRATION-CHECKLIST.md)
- [Configurable Features](../../../.claude/rules/configurable-features.md)

- [Request Lifecycle](../../../docs/REQUEST-LIFECYCLE.md)