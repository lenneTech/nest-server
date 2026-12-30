---
paths: src/core/modules/better-auth/**
---

# Better-Auth Module Development Rules

These rules apply when working in `src/core/modules/better-auth/`.

## 1. Maximize Better-Auth Standard Compliance

When making changes to the Better-Auth module:

- **Stay as close as possible to Better-Auth's standard behavior**
- **Minimize custom implementations** - use Better-Auth's built-in functionality wherever possible
- **Never bypass or disable security mechanisms** provided by Better-Auth
- **Maintain update compatibility** - changes must not break when Better-Auth releases updates

### Rationale

Better-Auth is a security-critical library. Custom implementations:
- May introduce security vulnerabilities
- Can break with Better-Auth updates
- Add maintenance burden
- May not benefit from Better-Auth's security audits

### Example: Adapter Pattern

When extending functionality (e.g., JWT mode for Passkey), prefer adapter patterns:

```typescript
// GOOD: Adapter that bridges to Better-Auth's mechanisms
// - Uses Better-Auth's verificationToken
// - Lets Better-Auth handle all WebAuthn logic
// - Only bridges the cookie gap for JWT mode

// BAD: Custom implementation that replaces Better-Auth logic
// - Stores challenges separately
// - Implements own verification
// - Bypasses Better-Auth's security checks
```

## 2. Security-First Implementation

All Better-Auth code must be implemented with maximum security:

### Mandatory Security Measures

1. **Cryptographically secure IDs** - Use `crypto.randomBytes(32)` for tokens/IDs
2. **TTL-based expiration** - All temporary data must have automatic cleanup
3. **One-time use** - Tokens/challenges must be deleted after use
4. **Secrets protection** - Never expose internal tokens to clients
5. **Cookie signing** - Use proper HMAC signatures for cookies
6. **Server-managed user fields are `input: false`** - Any user field that must never be settable
   from client input (privilege/verification/2FA/identity boundaries) MUST be registered with
   `input: false` on the Better-Auth additional-fields schema, and re-asserted AFTER the
   `additionalUserFields` merge so a project override cannot re-open it (see below)

### Rule: Server-managed user fields must be `input: false` (and re-asserted after the merge)

`buildUserFields()` (`better-auth.config.ts`) builds the Better-Auth `user.additionalFields`. Better-Auth
defaults `input: true`, so **any additional field is client-settable via `POST /iam/sign-up/email` and
`POST /iam/update-user`** — and `/iam/update-user` runs under Better-Auth's native `sessionMiddleware`
(any authenticated user), bypassing the controller's class-level `@Roles(ADMIN)` and nest-server's
`checkRoles`. A server-managed field left at the default is therefore a direct vulnerability:

| Field | If client-settable |
|-------|--------------------|
| `roles` | vertical privilege escalation (self-granting `admin`) |
| `verified` / `verifiedAt` | email-verification bypass |
| `twoFactorEnabled` | self-toggling the 2FA state |
| `iamId` | identity / account-linking hijack |

**Invariants (enforced in `buildUserFields()`):**

1. Every server-managed core field is declared with `input: false`.
2. The security-critical subset lives in a single `PROTECTED_INPUT_FALSE_KEYS` constant and is
   **re-asserted after** the project `additionalUserFields` merge — an override (even one that
   replaces the field wholesale, dropping `input`) cannot silently re-open a protected key.
3. The re-assertion also locks any **shadow field** whose `fieldName` maps to a protected column
   (e.g. `{ customRoles: { fieldName: 'roles', input: true } }`), so the lock is column-scoped, not
   just key-scoped.
4. `input: false` only gates Better-Auth's native input parsing. nest-server's own role path
   (`UserService.setRoles`, `CrudService.update` via `checkRoles`, the user mapper's `$set`) does
   **not** use it and stays fully functional — verify with a positive no-regression test.

When adding a new server-managed field, add `input: false`; if it is a privilege/verification/identity
boundary, also add its key to `PROTECTED_INPUT_FALSE_KEYS`. Regression coverage lives in
`tests/stories/better-auth-privilege-escalation.e2e-spec.ts`.

### Security Review Checklist

Before completing any Better-Auth changes:

- [ ] No secrets/tokens exposed to client (only opaque IDs)
- [ ] All temporary data has TTL-based expiration
- [ ] One-time tokens are deleted after use
- [ ] Cryptographically secure random generation used
- [ ] No OWASP Top 10 vulnerabilities introduced
- [ ] Cookie signing uses proper HMAC with application secret
- [ ] Rate limiting considered for authentication endpoints
- [ ] Input validation on all user-supplied data
- [ ] A token read from a cookie, header, query or body is a non-empty string (`isQueryableString()`) before it
      reaches a lookup. cookie-parser turns a `j:` cookie into parsed JSON, so `iam.session_token=j:{"$ne":null}`
      arrives as an object, and a raw `{ $match: { token } }` reads it as an operator. Until 12.7.3 the guard fallback
      signed such a request in as the owner of a stored session (DEV-4138). Check at the query too, not only where the
      value is read: projects call `getSessionByToken()` with cookie values of their own (pinned by
      `tests/unit/better-auth-session-token-type.spec.ts`, mutations `session-cookie-object-accepted`,
      `session-lookup-object-token-matched`, and `tests/session-token-cookie-type.e2e-spec.ts`)
      Since 12.8.0 two framework layers close the class (DEV-4144): `MapAndValidatePipe` refuses an object at a
      `string` / `number` / `boolean` parameter, and `StringCookiesMiddleware` drops non-string cookies. The guards at
      the individual queries stay — union-typed parameters, DTO fields without a type validator, a number at a
      `string` parameter (MySQL / MariaDB compare it numerically) and aggregations are not covered by either layer
- [ ] A user Better-Auth returns from a sign-up is written to the app user only after
      `CoreBetterAuthService.isPersistedUser()` confirmed it. With `requireEmailVerification: true` or
      `autoSignIn: false` Better-Auth (1.5.0+) answers a sign-up for a KNOWN address with a placeholder it never stored
      (enumeration protection). Until 12.8.1 the REST and GraphQL sign-up and the legacy sign-up with IAM linked it to the
      real account found by address — `iamId` re-pointed, `verified: false`, its legacy password set to the caller's,
      its roles in the answer, and the legacy path returned its tokens. The answer to a placeholder stays that of a new
      sign-up (`mapUnstoredSessionUser()`, `equalizeLegacyPasswordSync()` for the timing); only the writes are left out.
      Pinned by `tests/unit/better-auth-sign-up-existing-address.spec.ts` (mutations
      `sign-up-placeholder-linked-rest`, `-graphql`, `-legacy`)
- [ ] On a deployed environment Better-Auth's origin check is never left to Better-Auth's own `isTest()`:
      `createBetterAuthInstance()` pins `advanced.disableOriginCheck: false` for every config env that is not local /
      ci / e2e, and a project's explicit value is the only thing that overrides it. Unset, `NODE_ENV=test` or a truthy
      `TEST` switches off the origin check, the CSRF check and the `callbackURL` / `redirectTo` validation — and a
      deployed stage named `test` is that environment. local / ci / e2e are left alone because vitest sets `TEST=true`:
      a suite that tests these checks sets `disableOriginCheck: false` itself (`better-auth-signin-csrf.e2e-spec.ts`). Until 12.8.2 a reset mail there
      carried any caller-chosen `redirectTo` with a valid token. `buildPasswordResetUrl()` takes the caller's
      `redirectTo` only while the check runs (`isOriginCheckDisabled()`). Pinned by
      `tests/unit/better-auth-origin-check-test-env.spec.ts` and `tests/unit/password-reset-link.spec.ts` (mutations
      `iam-origin-check-follows-node-env`, `iam-origin-check-merge-drops-pin`, `reset-link-trusts-unchecked-redirect`)

### Example: Challenge Storage

```typescript
// Security measures applied:
// 1. challengeId: 256-bit entropy (crypto.randomBytes(32))
// 2. verificationToken: never sent to client
// 3. TTL index: automatic MongoDB cleanup
// 4. One-time use: deleted after verification
// 5. User binding: challenges tied to specific user
```

## 3. Comprehensive Testing Requirements

All Better-Auth changes require comprehensive tests:

### Test Requirements

1. **New functionality tests** - Cover all new features completely
2. **Security tests** - Verify authentication/authorization works correctly
3. **Edge case tests** - Token expiration, invalid input, race conditions
4. **Regression tests** - Existing tests must pass (adapt if needed)

### Pre-Commit Checklist

Before completing any Better-Auth changes:

```bash
# All tests must pass
pnpm test

# Specific test file for targeted changes
pnpm test -- tests/stories/better-auth-*.ts
```

### Test Categories for Better-Auth

| Category | Focus | Example Tests |
|----------|-------|---------------|
| Authentication | Login/logout flows | `better-auth-api.story.test.ts` |
| Authorization | Role-based access | `better-auth-rest-security.e2e-spec.ts` |
| Security | Token validation, rate limiting | `better-auth-rate-limit.story.test.ts` |
| Integration | Module initialization | `better-auth-integration.story.test.ts` |
| Plugins | 2FA, Passkey, Social Login | `better-auth-plugins.story.test.ts` |

### Adapting Existing Tests

When changes affect existing test expectations:

1. **Understand why** the test was written that way
2. **Verify the change is correct** - not breaking intended behavior
3. **Update test** to match new correct behavior
4. **Document** why the test was changed in commit message

## 4. Customization Patterns

When a project needs custom BetterAuth behavior, follow these patterns:

### Module Registration Patterns

| Pattern | Use When | Configuration |
|---------|----------|---------------|
| **Zero-Config** | No customization needed | `CoreModule.forRoot(envConfig)` |
| **Overrides Parameter** (recommended) | Custom Controller/Resolver | `CoreModule.forRoot(envConfig, { betterAuth: { controller, resolver } })` |
| **Separate Module** | Full control, additional providers | `betterAuth: { autoRegister: false }` |

### Pattern Selection Decision Tree

1. Does the project need custom Controller or Resolver?
   - No → Use Zero-Config (Pattern 1)
   - Yes → Continue to 2

2. Does the project need additional providers or complex module structure?
   - No → Use Overrides Parameter (Pattern 2) - pass `{ betterAuth: { controller, resolver } }` as second arg to `CoreModule.forRoot()`
   - Yes → Use Separate Module (Pattern 3) - set `autoRegister: false`

### Critical: Resolver Decorator Re-declaration

When customizing the Resolver, **ALL decorators MUST be re-declared**:

```typescript
// WRONG - method won't appear in GraphQL schema!
override async betterAuthSignUp(...) {
  return super.betterAuthSignUp(...);
}

// CORRECT - all decorators re-declared
@Mutation(() => BetterAuthAuthModel)
@Roles(RoleEnum.S_EVERYONE)
override async betterAuthSignUp(...) {
  return super.betterAuthSignUp(...);
}
```

**Why:** GraphQL schema is built from decorators at compile time. Parent class is `isAbstract: true`.

### Email Template Customization

Templates are resolved in order:
1. `<template>-<locale>.ejs` in project templates
2. `<template>.ejs` in project templates
3. `<template>-<locale>.ejs` in nest-server (fallback)
4. `<template>.ejs` in nest-server (fallback)

To override: Create `src/templates/email-verification-de.ejs` in the project.

### Avoiding "forRoot() called twice" Warning

If you see this warning, the project has duplicate registration:

**Solutions:**
1. Use the `overrides` parameter on `CoreModule.forRoot()` (Pattern 2): `CoreModule.forRoot(envConfig, { betterAuth: { controller, resolver } })`
2. Set `betterAuth.autoRegister: false` (Pattern 3)

**See:** `src/core/modules/better-auth/CUSTOMIZATION.md` for complete documentation.

## 5. RolesGuard Architecture

### Two Guard Implementations

The BetterAuth module provides two RolesGuard implementations:

| Guard | Used In | Key Characteristics |
|-------|---------|---------------------|
| `RolesGuard` | Legacy + Hybrid Mode | Extends `AuthGuard(JWT)`, supports Passport |
| `BetterAuthRolesGuard` | IAM-Only Mode | No Passport, no constructor dependencies |

### Why BetterAuthRolesGuard Exists

**Problem:** `AuthGuard()` from `@nestjs/passport` is a **mixin** that generates `design:paramtypes` metadata. When `RolesGuard extends AuthGuard(JWT)` is registered as `APP_GUARD` in a dynamic module (Pattern 3: `autoRegister: false`), NestJS DI fails to inject `Reflector` and `ModuleRef`.

**Error:** `Reflector not available - RolesGuard cannot function without it`

**Solution:** `BetterAuthRolesGuard` with NO constructor dependencies:

```typescript
import { getBetterAuthTokenService } from './core-better-auth.registry';

@Injectable()
export class BetterAuthRolesGuard implements CanActivate {
  // NO constructor dependencies - avoids mixin DI conflict

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Use Reflect.getMetadata directly (not NestJS Reflector)
    const roles = Reflect.getMetadata('roles', context.getHandler());

    // Read the token service from the registry LEAF — never from CoreBetterAuthModule.
    // Importing the module here re-creates the guard <-> module import cycle (see §6).
    const tokenService = getBetterAuthTokenService();

    // ... role checking logic identical to RolesGuard
  }
}
```

> The guard must NOT do `CoreBetterAuthModule.getTokenServiceInstance()`. That static accessor is
> still public API and still works — but calling it *from the guard* means importing the module,
> which is exactly the cycle §6 exists to prevent. Everywhere else, the static accessor is fine.

### Guard Selection Logic

In `CoreBetterAuthModule.createDeferredModule()`:

```typescript
// IAM-Only Mode: Use BetterAuthRolesGuard (no Passport dependency)
providers: [
  BetterAuthRolesGuard,
  { provide: APP_GUARD, useExisting: BetterAuthRolesGuard },
]
```

In `CoreAuthModule` (Legacy Mode):

```typescript
// Legacy Mode: Use RolesGuard (extends AuthGuard for Passport support)
providers: [
  { provide: APP_GUARD, useClass: RolesGuard },
]
```

### Security Equivalence

Both guards implement identical security logic:
- Same `@Roles()` decorator processing
- Same role checks (S_USER, S_EVERYONE, S_VERIFIED, S_SELF, S_CREATOR, S_NO_ONE) — `S_SELF` through the shared
  `grantsSelf()` since 12.17.0 (before, `RolesGuard` never granted it), checked before the delegation to `CoreTenantGuard`
- Same token verification (via BetterAuthTokenService)
- Same error responses (401 Unauthorized, 403 Forbidden)

### When Working on Guards

1. **Changes to role logic** → Update BOTH guards. How handler and class `@Roles()` combine is `resolveRouteRoles()`
   (`common/helpers/route-roles.helper.ts`, 12.17.0) for both — and for `CoreTenantGuard`; never merge metadata in a guard
2. **New system roles** → Add to BOTH guards
3. **Token verification changes** → Update `BetterAuthTokenService` (shared by both)
4. **Testing** → Test both Legacy Mode and IAM-Only Mode
5. **Reaching services from `BetterAuthRolesGuard`** → go through `core-better-auth.registry.ts`,
   **never** through `CoreBetterAuthModule` (see §6 — importing the module from the guard
   re-creates an import cycle)

## 6. DI Token Placement (SWC-Safe)

### The rule

**DI tokens and static service references belong in an import-free leaf file — never in
`*.module.ts` or `*.service.ts`.**

| File | Contents | Imports |
|------|----------|---------|
| `core-better-auth.constants.ts` | `BETTER_AUTH_INSTANCE`, `BETTER_AUTH_CONFIG`, `BETTER_AUTH_COOKIE_DOMAIN` | **none** |
| `core-better-auth.registry.ts` | `BetterAuthTokenService` reference for `BetterAuthRolesGuard` | **`import type` only** (erased by tsc and SWC) |

### The problem

The tokens used to live in the module (`BETTER_AUTH_INSTANCE`) and the service (`BETTER_AUTH_CONFIG`,
`BETTER_AUTH_COOKIE_DOMAIN`), so module and service imported each other.

**Error (only under `nest start -b swc` / `nest build -b swc`):**

```
ReferenceError: Cannot access 'BETTER_AUTH_INSTANCE' before initialization
```

The lethal ingredient is **not the cycle by itself** — it is a cycle **plus a read of the cyclic
binding at module-evaluation time**. `@Inject(BETTER_AUTH_INSTANCE)` is a constructor-parameter
decorator, and decorator arguments are evaluated when the class is *defined*, i.e. while the module
is still initializing. On a cycle, the importing side then reads a `const` that is still in its
temporal dead zone.

This is why the same cycle is harmless when both sides only dereference each other **inside method
bodies** (deferred to call time) — and why such a cycle is nonetheless a loaded gun: hoisting a
lazy lookup into a static field, or adding a typed constructor parameter (which emits
`design:paramtypes` at top level), weaponizes it instantly.

### The solution

```typescript
// core-better-auth.constants.ts — imports NOTHING
export const BETTER_AUTH_INSTANCE = 'BETTER_AUTH_INSTANCE';

// core-better-auth.module.ts AND core-better-auth.service.ts
import { BETTER_AUTH_INSTANCE } from './core-better-auth.constants';
```

A file with zero imports can never be mid-evaluation when someone imports it — in any module
system, under any compiler.

### Why you cannot rely on the test suite here

This bug class is **invisible** to everything except one specific step:

| Tool | Sees it? | Why |
|------|:--------:|-----|
| `tsc` / `pnpm run build` | ❌ | Compiles the cycle without complaint |
| `pnpm test` (vitest) | ❌ | vitest runs SWC through **Vite's module runner**, whose getter-based live bindings tolerate cycles |
| `oxlint` | ❌ | oxlint does **not** implement `import/no-cycle` |
| `pnpm run check:swc-tdz` | ✅ | SWC → CommonJS → `require()`: the exact path consumers hit |
| `tests/unit/better-auth-di-tokens.spec.ts` | ✅ | Asserts the leaf invariant structurally |

The bug shipped to `develop` with a fully green CI. Treat a green `pnpm test` as **no evidence** on
this question.

### Common mistakes

| Mistake | Symptom | Fix |
|---------|---------|-----|
| Importing a token from `./core-better-auth.module` or `./core-better-auth.service` inside the better-auth module | Green tsc + green tests; `ReferenceError` for consumers on SWC | Import from `./core-better-auth.constants` |
| Adding any runtime `import` to `core-better-auth.constants.ts` | `better-auth-di-tokens.spec.ts` fails | Keep it a leaf; move whatever you needed elsewhere |
| Importing `CoreBetterAuthModule` into `better-auth-roles.guard.ts` | Re-creates the guard ↔ module cycle | Use `getBetterAuthTokenService()` from `./core-better-auth.registry` |
| Hoisting `getBetterAuthTokenService()` into a static field / class property initializer | Evaluation-time deref → TDZ crash returns | Keep the lookup inside the method body |

> The backward-compat re-exports in `core-better-auth.module.ts` / `core-better-auth.service.ts` are
> marked `@deprecated` and exist **only** for external deep importers. Never use them from inside
> the module — that is precisely the path that re-creates the cycle.

## 7. Session Cookie vs. Body Token — Never the Same Value

The session cookie and the token in the response body are **two different things** whenever both
delivery modes are active at once (`cookies: { exposeTokenInBody: true }`).

| Carrier | Value | Why |
|---|---|---|
| `Set-Cookie: <prefix>.session_token` | the **opaque session token** | Better-Auth resolves a session by exactly this value |
| response body `token` | a **JWT** (via `resolveJwtToken`) — **only when the JWT plugin is enabled** | what a bearer-using client needs |

`shouldConvertSessionTokenToJwt()` turns the session token into a JWT as soon as the body is meant
to carry one **and** the JWT plugin is active. With `exposeTokenInBody` but no JWT plugin, no
conversion happens and both carriers hold the same value — the divergence needs all three. Writing that JWT into the cookie is silent and catastrophic: the sign-in itself
succeeds, and **every request afterwards is anonymous** — `/iam/session` answers `success: false`
for a session that plainly exists in the database. A browser client is therefore logged out again
the moment it navigates.

The failure hides especially well because `cookies`-only mode (the usual `local` baseline) is
unaffected — there the two values are the same thing. It only appears in environments that set
`exposeTokenInBody` (typically `e2e` / `ci`), which is exactly where nobody browses manually.
`assertCookiesProductionSafe()` refuses `exposeTokenInBody` in `production` and `staging`, so a live
deployment can never be in this state — the blast radius is development and CI.

**Rule:** every **IAM** authentication path must hand the session token to `processCookies()`
explicitly. Do not rely on `result.token` — by then it may already be a JWT. This is about
`CoreBetterAuthController`; the identically-named `processCookies()` on the LEGACY
`CoreAuthController` / `CoreAuthResolver` takes two arguments and legitimately carries the JWT.

```ts
// A PRECEDENCE CHAIN, not a ternary on hasSession(): `session.token` is OPTIONAL on the type
// guard, so a response with a `session` object but no token inside it would satisfy the guard,
// yield undefined, skip the fallback and hand the JWT to the cookie. api.signInEmail() is the
// mirror case — top-level token, no `session` object at all.
const sessionToken = this.sessionTokenForCookie(response);

return this.processCookies(res, result, sessionToken);
```

**The invariant does not depend on remembering this.** `setSessionCookies()` refuses a JWT-shaped
value outright, so a call site that forgets produces no cookie and an error log — loud, rather than
a cookie that authenticates nothing.

Covered on two levels, because a unit test of the helper cannot see a call site:

| Level | Test | Mutation |
|---|---|---|
| Helper contract | `tests/unit/better-auth-cookie-helper.spec.ts` → *"session cookie vs. body token"* | `session-cookie-must-not-carry-body-jwt` |
| The repaired path | `tests/stories/cookies-security-property.e2e-spec.ts` → hybrid mode, replaying the cookie against `/iam/session` | `signin-cookie-drops-session-token` |

Both are needed. `processCookies()` returns early once a session token is present, so
`processAuthResult()` — and every unit test of it — is **unreachable** from the path the fix
repairs. Only the second row observes the defect the way a browser would.

### Forwarded responses (12.6.1)

The rule above was enforced on the framework's own routes only. Everything the API middleware or the controller's
catch-all forwards to Better-Auth's handler — two-factor `verify-totp` / `verify-backup-code` / `verify-otp`, passkey
verify, OTP and magic-link sign-in, `get-session` — went out as Better-Auth wrote it: `{ token: <session token>, user }`
and `session.token`, in cookie mode too, where a frontend then stored the 7-day session token where scripts can read it.

**Rule:** a response of Better-Auth's handler reaches the client only through
`CoreBetterAuthService.sendBetterAuthResponse()`, which applies `presentSessionTokens()`
(`core-better-auth-session-token.helper.ts`): cookie mode removes the session token (top-level `token` and
`session.token`), token-in-body mode replaces it with the JWT sign-in hands out. It recognises the session token by the
session cookie the response sets, by `session.token`, or by asking the session store (`getSessionByToken()`), and leaves
a JWT (`/token`) and other plugins' tokens alone. Since 12.7.0 (DEV-4109) a session RECORD (`token` + `userId` +
`expiresAt`) loses its `token` in every mode, also inside an array: `list-sessions` names the sessions by `id`, and
`POST /revoke-session` takes `{ sessionId }`, which `CoreBetterAuthApiMiddleware.resolveRevokeSessionId()` resolves
among the caller's own sessions (`CoreBetterAuthService.sessionTokenOfUser()`; an unknown or foreign id becomes an
empty token, so nothing is revoked and nothing is disclosed); `{ token }` keeps working. The caller is looked up under
the `userId` of its own session, not `user.id` (12.7.2, DEV-4133): until 12.17.1 the session lookup preferred a STORED
`id`, which the legacy migration wrote next to `_id`, while every session references `_id` — under `user.id` a migrated
user's sessions were never found (mutation `revoke-session-id-by-stored-user-id`). Since 12.17.1 the migration writes no
second id, the session lookup and `CorePersistenceModel.map()` identify a MongoDB document by its `_id`, and a role
change clears the user cache under the row's id as well as the stored `iamId`, which an account migrated earlier may
still hold as a random value (mutations `session-user-id-prefers-stored-id`, `migration-writes-random-user-id`,
`map-prefers-stored-id`, `role-change-cache-misses-row-id`). Never call `sendWebResponse()` for a
forwarded response directly — pinned by `tests/unit/better-auth-session-token-presentation.spec.ts` (mutations
`session-token-*`, `session-lookup-not-wired`, `session-cookie-name-not-from-instance`,
`forwarded-session-token-not-presented`, `session-list-tokens-kept`, `revoke-session-id-not-resolved`,
`session-id-of-other-user-resolved`) and end to end on the second factor (`second-factor-hands-out-session-token`) and
in `tests/session-token-exposure.e2e-spec.ts` (`list-sessions-hands-out-tokens`, `revoke-session-id-not-wired`), whose
last case searches every answer of the suite for every session token the users hold.

Cases the cookie alone does not cover, each found in a release review:

- **A signed-in user verifying a second factor** (step-up, an authenticator added next to e-mail OTP) gets
  `{ token: <the session they already hold>, user }` and NO session cookie. Only the store lookup identifies it — the
  shape is otherwise identical to another plugin's token. The lookup runs only for a non-JWT top-level token the
  response does not already name; a failed lookup vouches for nothing.
- **A rotated session** (12.7.1): the first `verify-totp` while enabling 2FA creates a new session, sets its cookie,
  deletes the old one and answers `{ token: <the OLD token>, user }`. A response in that `{ token, user }` shape whose
  body token differs from the session cookie it sets counts as a rotation. The shape is load-bearing: a session
  refresh (`getSessionFromCtx()`, once per `updateAge`) sets the session cookie on ANY session-protected request, so a
  plugin's own `{ token }` (`/one-time-token/generate`) can sit next to one. For the same reason the LAST session
  cookie of a response counts — the refresh sets the current one before the new one. Mutations
  `rotated-session-token-kept`, `session-cookie-first-of-several-read`, `plugin-token-read-as-rotation`,
  `enable-2fa-hands-out-replaced-token`.
- **A rotation the answer does not name** (12.11.1): `two-factor/disable`, and `two-factor/enable` with OTP or
  `skipVerificationOnEnable`, replace the request's session and answer `{ status: true }` / `{ method }` without a
  token. Only the request's own session token tells that from a refresh (which sets the cookie of the SAME session), so
  every forwarding passes it: `sendBetterAuthResponse(res, response, { requestSessionToken })`. Where the body carries
  a token the answer gains the JWT of the new session; in cookie mode it stays as it is. Without it a client with
  `cookies: false` held a JWT of a deleted session (401 since 12.11.0) and no session cookie to get another, so
  turning 2FA off signed it out. Mutations `disable-2fa-request-session-replaced-without-token`,
  `disable-2fa-leaves-jwt-client-dead-token`, `request-session-token-not-presented`,
  `api-middleware-drops-request-session-token`.
- **The cookie's name comes from the instance** (`$context.authCookies.sessionToken.name`, via
  `sessionCookieNameOfInstance()`), not from `getSessionCookieName()`: under `advanced.useSecureCookies` Better-Auth
  sets `__Secure-iam.session_token`, and a passkey sign-in in token-in-body mode — which answers `{ session }` and gains
  its JWT from that cookie — got none.

## 8. `issuer` follows the INSTALLED better-auth — and is never added to a READ

better-auth 1.7.0–1.7.2 keyed accounts by `(issuer, accountId)`; 1.7.3 restored the 1.6 schema,
`(providerId, accountId)`, and removed both the field and `createLocalAccountIssuer`. This package
supports both lines (its peer range starts at 1.7.7, but a project that has not raised its pin must
keep signing users in), and ONE helper decides which is installed:
`core-better-auth-account-issuer.helper.ts` (`legacyCredentialAccountIssuer()` /
`usesLegacyAccountIssuer()`), which probes `@better-auth/core/db` at call time. Never import
`createLocalAccountIssuer` directly: it does not even compile against 1.7.3+.

| | better-auth 1.7.0–1.7.2 | better-auth 1.7.3+ |
|---|---|---|
| This package's account WRITES (`migrateAccountToIam()`, system setup's `linkAccount`) | set `issuer`, derived via the helper | write no `issuer` |
| Boot (`CoreBetterAuthService.onModuleInit`) | `backfillAccountIssuers()` for rows written by 1.6 | `dropLegacyAccountIssuerIndex()`: drops the unique `(issuer, accountId)` index 1.7.0–1.7.2 left behind (it would refuse a second provider with the same account ID), and forgets the backfill marker so a rollback backfills again |

**Reads never filter on `issuer`** — on either line. This package's own reads of the `account`
collection filter on `providerId` alone:

| Method | File |
|---|---|
| `syncPasswordChangeToIam()` | `core-better-auth-user.mapper.ts` |
| `migrateAccountToIam()` (the fast-path existence check) | `core-better-auth-user.mapper.ts` |
| `getMigrationStatus()` | `core-better-auth-user.mapper.ts` |

Adding `issuer` there looks like consistency and is a regression: on 1.7.0–1.7.2 the reads must keep
working on rows the (deliberately non-fatal) backfill has not reached — `getMigrationStatus()` would
report zero migrated users, `syncPasswordChangeToIam()` would stop finding its account — and on
1.7.3+ new rows carry no issuer at all.

Covered by mutations `account-issuer-backfill-missing` (boot, legacy line),
`account-issuer-missing-on-migrate` (write, legacy line), `legacy-issuer-index-drop-skipped`,
`issuer-backfill-marker-kept` and `legacy-issuer-index-never-dropped` (boot, 1.7.3+) in
`tests/regression-mutations.json`. The legacy line is reached through a mocked helper — this
repository installs 1.7.3+.

## 9. The internal `openAPI()` plugin — never public, and the one source of the documented routes

`buildPlugins()` registers Better-Auth's `openAPI({ disableDefaultReference: true })` unless the project
put `openAPI()` into `betterAuth.plugins` itself (`projectProvidesOpenApiPlugin()`). It exists for one
reason: Better-Auth exposes its OpenAPI generator only through that plugin (`generator` is in the type
exports of `better-auth/plugins` but NOT in its runtime exports, verified on 1.7.7), and
`setupSwagger()` needs it to document the routes Better-Auth serves itself.

| Piece | Where | Rule |
|---|---|---|
| Plugin registration | `better-auth.config.ts` → `buildPlugins()` | only when the project did not register it |
| Description | `CoreBetterAuthService.onApplicationBootstrap()` → `getOpenApiSchema()` | built once; a failure costs Swagger the generated routes, never the boot. Its own hook, because `onModuleInit()` returns early without a DB connection |
| `/iam/open-api/*` | `serverOnlyPlugin()` in `better-auth.config.ts` | **not on the router at all** while nest-server owns the plugin: both endpoints carry `metadata.SERVER_ONLY`, which better-call skips when it builds the router, while `auth.api.generateOpenAPISchema()` still runs in-process. NEVER replace this with a path check in the middleware or controller — that is what the first version did, and it sees the request as SENT while Better-Auth matches the path after `new URL()` removed dot segments: `/iam/./open-api/…`, `/iam/%2e/open-api/…` and `/iam/sign-in/email/../../open-api/…` all served the full schema anonymously. A path deny-list over Better-Auth's routes has this shape in general |
| What the document leaves out | `switchedOffBetterAuthPaths()` (nest-server switches) + `unavailableBetterAuthOperations()` (Better-Auth's own options, read from the LIVE instance via `$context` at bootstrap — `CoreBetterAuthService.getUnavailableOperations()`), both in `core-better-auth-openapi.helper.ts` | applied to explicit and generated routes alike. Better-Auth's generator lists every registered endpoint regardless of the options it checks per request, so each row mirrors one such check; `tests/unit/better-auth-openapi-availability.spec.ts` pins the rows AND asserts the checks still exist in better-auth's shipped source — on a better-auth upgrade that test is the place to look |
| Security of a generated route | `CoreBetterAuthService.sessionGuardedOperations()` + `HANDLER_SESSION_PATHS` | the generator marks EVERY route bearer-only; the document instead says what Better-Auth enforces — a session middleware in the endpoint's `use` chain (matched by identity against `better-auth/api`'s exports) or one of the social-account routes that check in the handler means the global requirement, anything else `security: []`. Middlewares are matched recursively (`organization()` nests `sessionMiddleware` in its own). Routes of any plugin outside `BUILT_IN_BETTER_AUTH_PLUGIN_IDS` always keep the global requirement — `admin()` checks the session inside a middleware of its own, so its routes (`/admin/ban-user`) were documented public until the second review round caught it. No endpoint matching any middleware (two copies of better-auth) falls back to "all authenticated" with a warning: a public route documented as authenticated costs a header, the reverse sends clients without one. A new handler-checked route in a better-auth upgrade would be documented as public — the source-marker contract in `better-auth-openapi-availability.spec.ts` covers the known three |
| What the controller handles | `CONTROLLER_HANDLED_PATHS` (same file) | the middleware and the Swagger helper read the same list — an explicit route always wins over a generated one |

Pinned by `tests/better-auth-openapi.e2e-spec.ts` (404 against the assembled `ServerModule` for the
canonical path, and 400 or 404 for six dot-segment spellings, sent raw with `http.request` because supertest
and fetch normalise them away; mutation `openapi-plugin-routable` drops `serverOnlyPlugin()` and turns the
canonical case red — the spellings are refused by the path guard below either way) and the "framework routes"
cases in `tests/unit/swagger-helper.spec.ts`, which run against the REAL generator output rather than a fixture.

### The path guard: the general answer to "the check reads a different path" (12.3.0)

The same mismatch reached past the open-api routes: the rate limiter skipped `/callback/../sign-in/email` as a
callback (its skip list matched the raw path) while Better-Auth ran it as a sign-in — no counter on sign-in at all.
`CoreBetterAuthPathGuardMiddleware` (`core-better-auth-path-guard.middleware.ts`) is therefore the FIRST middleware
under the base path, registered unconditionally in `CoreBetterAuthModule.configure()`, and refuses with 400
(`#LTNS_0305`) any path with a `.` / `..` segment (also `%2e`-encoded), a backslash, an encoded `/` or `\`, or a `#`
(Express routes the part before it, the forwarding to Better-Auth reads the whole string, so `sign-in/email#x` skipped
the controller and its e-mail verification check). No
route under the base path needs any of them. Behind it, the limiter still decides on `canonicalRequestPath()` and
matches its lists by whole segments (`pathContainsSegments()`), so it stays correct where the guard is not
registered.

| Rule | Why |
|---|---|
| A new check on the request path under the base path reads it AFTER the guard, never instead of it | the guard is what makes "the path as sent" and "the path Better-Auth routes" the same string |
| Do not widen the guard into a deny-list of routes | it refuses a SHAPE no route has; a route list is the §9 trap again |
| Match route lists by whole segments, not `includes()` | `includes('/session')` also matched `/sessions-export` |
| A middleware under the base path reads `req.originalUrl`, never `req.path` | Nest mounts it on `${basePath}/*path`, and Express moves the whole match into `req.baseUrl`: `req.path` is "/" there. The rate-limit middleware read it until 12.3.0, so every IAM request of a client shared one counter with the full limit and neither the skip list nor the strict sign-in limit applied over HTTP |
| Lower-case before comparing or keying | Express routes case-insensitively: `/sign-in/EMAIL` is the same sign-in and must share its counter |

Pinned by `tests/unit/better-auth-path-guard.spec.ts` (mutations `iam-path-guard-dot-segments-allowed`,
`iam-rate-limit-reads-raw-path`, `iam-rate-limit-case-sensitive`, `iam-rate-limit-middleware-reads-req-path`) and the
raw-request cases in `tests/better-auth-openapi.e2e-spec.ts` (mutations `iam-path-guard-not-registered`,
`iam-http-rate-limit-reads-req-path`), which also check the limit headers over HTTP.

## 10. Direct `api.*` calls must hand Better-Auth the request — or its CSRF protection does not run

`signInEmail` and `signUpEmail` carry Better-Auth's `formCsrfMiddleware`: it refuses a cross-site navigation
(`Sec-Fetch-Site: cross-site` + `Sec-Fetch-Mode: navigate`) and validates a present `Origin` / `Referer` against
`trustedOrigins`. It reads them from `ctx.request`. `CoreBetterAuthController` called both via `api.*({ body })` — no
request, so the check was skipped and a hostile page could sign a visitor in to the attacker's account (login CSRF,
fixed in 11.43.0; on the MCP consent page that turned into "approve a client for the attacker's account").

| Rule | Why |
|------|-----|
| Pass `request: this.csrfCheckedRequest(req, '<path>')` AND `asResponse: false` | with a request Better-Auth answers a `Response` by default; the controller reads the data |
| Forward `Origin`, `Referer`, `Sec-Fetch-*` only — never the cookie | a cookie alone makes Better-Auth demand an `Origin`, refusing non-browser clients with a cookie jar |
| Forward them only from a BROWSER request: one carrying `Origin`, `Referer` or `Sec-Fetch-Site` | Node's built-in `fetch` (undici) sends a lone `Sec-Fetch-Mode: cors` and no `Origin`; Better-Auth reads any fetch metadata without an origin as `MISSING_OR_NULL_ORIGIN`, so forwarding it unconditionally answered every server-side `fetch` sign-in with 403. A browser always sends `Origin` on a POST and `Sec-Fetch-Site` with its metadata, so nothing a hostile page can make it send escapes the check (mutations `iam-signin-csrf-nonbrowser-metadata-forwarded`, `iam-signin-csrf-site-not-a-browser-signal`) |
| Use `globalThis.Request`, not `Request` | the file imports Express's `Request` type; under Vitest (Vite SSR) the bare name resolves to that import, which is `undefined` at runtime — tsc happens to emit the global |
| Map `CROSS_SITE_NAVIGATION_LOGIN_BLOCKED` / `INVALID_ORIGIN` / `MISSING_OR_NULL_ORIGIN` to 403 (`rethrowCsrfRefusal`) | "invalid credentials" would send whoever debugs a missing `trustedOrigins` entry looking at the password |

**Tests:** Better-Auth skips its origin/CSRF checks under a test runner (`skipOriginCheck: isTest()`). A spec that pins
this protection must set `betterAuth.options.advanced.disableOriginCheck: false` — otherwise it is green with the check
removed. `tests/better-auth-signin-csrf.e2e-spec.ts` does; mutations `iam-signin-csrf-check-skipped` /
`iam-signup-csrf-check-skipped`.

## 11. Better-Auth on a SQL source — it follows the users table (db-agnostic phase 3)

Better-Auth keeps its data where the user model lives. `DataSourceRuntime.iamStorage()` finds the persisted model whose
table is `users`; when that model is routed to a SQL source, `CoreBetterAuthModule.createInstance()` hands Better-Auth
the application role's pool of that source, and Better-Auth runs its own Kysely adapter on it — the core imports no
Kysely. Which pool is the dialect's answer (`SqlDialect.foreignPool()`): the `pg` pool on PostgreSQL (Better-Auth
recognises it by `connect`), and on MySQL / MariaDB (12.1.1+, DEV-3904) the `mysql2` pool's promise wrapper — Better-Auth
recognises it by `getConnection` and builds `new MysqlDialect(wrapper)`, whose `pool` field is the callback pool Kysely
needs. Passing the callback pool itself leaves that field empty. Either way it is the framework's own pool, so Better-Auth's
statements run in the session the framework set up (strict mode, UTC). On MongoDB nothing changes.

| Piece | Where | Rule |
|---|---|---|
| Naming | `withSqlStorage()` in `better-auth-sql.helper.ts` | `user` → `users`, every table and field snake_case — the plugins' too, on copies, never the plugin objects; ids are ObjectId hex (`generateId`), so a Better-Auth user id IS the framework's id and `iamId` equals it |
| One row per user | the same helper + `registerForeignColumns('users', …)` | Better-Auth's own columns (`name`, `email_verified`, `image`) live in the framework's `users` table; its required ones are added nullable first, so a row the user model writes alone stays valid, and the framework's schema planner does not report them as undeclared |
| Schema | `applyBetterAuthSchema()` | Better-Auth validates its schema when the instance is created, so its migrations run BEFORE, as the owner, under the framework's schema lock (`SqlDialect.withForeignSchemaLock()`), followed by the grants and the safe-role check. Without an owner connection the boot stops while anything is pending — the application role never runs DDL. On MySQL / MariaDB the lock is `GET_LOCK`, the database-level grant of the framework's own schema run already covers Better-Auth's tables, and the database's default collation is `utf8mb4_bin` while Better-Auth creates a table (`withFrameworkDefaultCollation()`): Better-Auth names no collation, MariaDB refuses its foreign keys to `users.id` across collations, and on MySQL its tokens would compare case-insensitively (mutation `mysql-iam-tables-default-collation`). Only on a run that creates a table (`anyTableMissing()`), and with `lock_wait_timeout` of 5 s: `ALTER DATABASE` takes an exclusive lock on every table, so on every boot it stalled all traffic behind any open transaction (mutation `mysql-collation-switch-every-boot`). The columns Better-Auth needs on `users` are added in each dialect's own SQL (`addRequiredUserColumnsAsNullable()`) |
| Framework access | `BetterAuthSqlStore` (`core-better-auth-sql.store.ts`), reached through the import-free leaf `core-better-auth-sql.registry.ts` | framework fields of the user row go through the user model's `DataStore` (its policies apply); Better-Auth's own fields and tables go through Better-Auth's `internalAdapter` / `adapter` (its hooks run — a deleted session reaches `wsSessionRevocationPlugin()`). Every MongoDB path keeps its code; the SQL branch sits beside it (`*OnSql` in the user mapper) |
| Passkey challenges | `storeChallenge()` | Better-Auth verification values with the identifier prefix `lt-passkey-challenge:` — no table of the framework's own, expiry checked on read, expired ones removed as new ones arrive |
| Expired rows | `BetterAuthSqlStore.deleteExpired()`, scheduled by `CoreBetterAuthService.startExpirySweep()` | Better-Auth never deletes an expired session and clears expired verification values only when one is looked up; on MongoDB the verification TTL index does it. On SQL the expiry sweep (`scheduleExpirySweep()`, every 15 min, one replica per interval) removes both — through Better-Auth's adapter, so its naming applies. Stopped in `onModuleDestroy()`, before the data sources close (mutation `iam-expired-sessions-kept`) |
| Per-request path | token service, middlewares, guard, web and cookie helpers | ids are strings; only `BetterAuthMongoUsers` (`core-better-auth-mongo.users.ts`) knows what an ObjectId is. Pinned by `tests/unit/iam-request-path-ids.spec.ts` |
| Boot steps | `CoreBetterAuthService.onModuleInit()` | `ensureIndices()` and the account-issuer backfill concern MongoDB's collections and are skipped on SQL |
| Counting | `BetterAuthSqlStore.migrationCounts()` | counts in SQL (`count(*)`, `EXISTS` over `account`), names from `$context.tables` — one statement for every SQL database, only the identifier quotes differ, and the counts are converted to numbers (MySQL answers them as strings). **Never read a whole table through Better-Auth's `adapter.findMany()`**: without a `limit` it stops at 100 rows (`defaultFindManyLimit`), which capped the migration status at 100 migrated users (mutation `iam-migration-status-capped-at-a-page`) |
| Readers outside the module | `CoreAiMcpOAuthService.loadUser()` | every native read of `users` needs the SQL branch too — an OAuth subject's roles came from MongoDB, i.e. nobody or a stale copy (mutation `mcp-oauth-user-on-mongo`). Find candidates with `grep -rn "collection('users')" src/core` |

**The `mysql2` peer floor is load-bearing on MySQL / MariaDB.** Better-Auth's Kysely adapter sends its values through
`mysql2`'s client-side escaping (`sql-escaper`), and `/iam/update-user` accepts any JSON for `name` and `image`. From
`sql-escaper` 1.5.1 on, an object turns into `key = value` pairs only after a bare `SET ?`, which Kysely never writes
(it writes `col = ?`); before that, `{"name": {"roles": "[\"admin\"]"}}` assigned `roles` — a signed-in user making
themselves an administrator. The peer range (`>= 3.24.6`; `>= 3.25.0` since 12.13.0, for GHSA-f763-mv98-7rv9)
guarantees the fixed escaper; never lower it. Since 12.15.0 the floor is `>= 3.26.0`: 3.25 and older carry
GHSA-jxvc-9hcf-fw42 (critical: SQL injection through `query()` on non-UTF-8 connection charsets — Kysely's path),
GHSA-mxg9-wm8p-75g7 (high: forged packets before the TLS handshake ends) and GHSA-cc6q-ch5m-cffx (the server's RSA key
fetched from whoever answers). 3.26 fetches that key over a connection without TLS only when allowed, which
`mysqlKeyRetrievalOption()` decides for every pool the framework opens — Better-Auth's included
(`.claude/rules/persistence.md` → "Connections to MySQL without TLS").

**Sign-up holds a pool connection while it hashes (accepted).** Better-Auth runs its Kysely adapter with transactions
on a `pg` pool, and `/sign-up/email` hashes the password inside its transaction — on the framework's application pool
(10 connections). A burst of concurrent sign-ups therefore makes other queries wait (measured: ~0.16 s at 20, ~1.3 s
at 100). Kept on purpose: it is Better-Auth's standard behaviour on PostgreSQL, it makes user and account creation
atomic, and switching it off would need a Kysely instance the core cannot rely on (`kysely` is an optional peer).
`betterAuth.rateLimit` bounds it.

**Not on SQL, and why that is no gap:** the account-issuer backfill (§8) repairs account documents better-auth 1.6
wrote to MongoDB before the field existed. On a SQL source every account row is written with what the installed line
expects — by Better-Auth itself, and by the framework's own writes through the issuer helper (`migrateAccountToIamOnSql()`,
the system setup) — so there is nothing to backfill. Nothing is copied from MongoDB when a project routes its users to
SQL.

**The challenge cookie is named by Better-Auth.** The API middleware reads the passkey challenge token from the cookie
Better-Auth sets and asks the instance for its name (`createAuthCookie(<key>).name`, `iam.better-auth-passkey` by
default) — a hard-coded `better-auth.` prefix missed it after the cookie prefix began to follow the base path, so no
mapping was stored and no `challengeId` returned, on every database (mutation `passkey-challenge-cookie-unprefixed`).
`passkey.webAuthnChallengeCookie` is the KEY; it reaches the plugin as `advanced.webAuthnChallengeCookie`, the only
place the plugin reads it.

Tests: every IAM suite runs on MongoDB, on PostgreSQL with each engine, and on MySQL and MariaDB (`.claude/rules/testing.md` → the IAM
projects); `tests/better-auth-storage-paths.e2e-spec.ts` covers the four paths the stories pass either way (session
token as bearer, token service, passkey challenge, e-mail verified), `tests/persistence-sql-wiring.e2e-spec.ts` the
boot (one row, ownership, a second boot, the system setup), `tests/persistence-mysql-wiring.e2e-spec.ts` the MySQL /
MariaDB boot on a database in the server's default collation, and the `iam-*` cases of the core module matrix the
security rules on every database.

## 12. A Better-Auth JWT is bound to its session (12.11.0)

The JWT carries the id of the session it was issued from (`sid`, `definePayload` in `buildPlugins()`), and
`CoreBetterAuthService.verifyJwtToken()` accepts it only while that session exists, belongs to the token's `sub` and has
not expired (`isJwtSessionLive()`). Before, a JWT was checked on signature and expiry alone and outlived a sign-out by
up to 15 minutes; a JWT client's `POST /iam/sign-out` read the cookie alone and ended no session, and the middleware
handed Better-Auth the user's NEWEST session for a JWT request.

| Rule | Why |
|---|---|
| Every JWT verification goes through `verifyJwtToken()` | it is the one place with the session check; a second `jwtVerify()` of a login JWT would accept a signed-out session's token |
| The session of a JWT request is `getJwtSession(payload)` — by `sid`, never "the user's active session" | a sign-out or a plugin route acts on the JWT's own session |
| A session deleted outside Better-Auth's adapter is caught by the cache interval only (`jwtSessionCacheTtlMs`, 10 s) | the immediate forget runs from Better-Auth's `session.delete` hook (`wsSessionRevocationPlugin()`); delete through Better-Auth |
| The cache lives in the import-free leaf `core-better-auth-jwt-session.cache.ts`, bounded, keyed by session id and checked against the user | config, service and user mapper reach it without importing each other; an entry never vouches for another user |
| After a session rotation the answer's `token` is the JWT of the NEW session — also when Better-Auth's answer names no token (two-factor disable, 12.11.1) | the old JWT names a deleted session and answers 401 |
| The JWT cookie is read under `resolveJwtCookieName()`: `<COOKIE_PREFIX>-jwt-token`, else `lt-jwt-token`, no fallback while a prefix is set (12.11.2) | `@lenne.tech/nuxt-extensions` names it after `NUXT_PUBLIC_COOKIE_PREFIX`; a fixed `lt-jwt-token` left every cookie-only request (SSR, passkey, stream re-check) anonymous with a prefix. Mutations `jwt-cookie-name-ignores-cookie-prefix`, `middleware-jwt-cookie-ignores-prefix`, `stream-recheck-jwt-cookie-ignores-prefix` |

Pinned by `tests/unit/better-auth-jwt-session-binding.spec.ts` and `tests/better-auth-jwt-session.e2e-spec.ts`.

## 13. Better-Auth's own rate limit keys on the client IP nest-server hands it (12.15.4)

Better-Auth limits every request its handler serves (`onRequestRateLimit()` in its router; direct `api.*` calls are not
counted), on by default with `NODE_ENV=production`, per client IP and path: 3 per 10 s on `/sign-in*`, `/sign-up*`,
`/change-password*`, `/change-email*` and (two-factor plugin) `/two-factor/*`, 3 per 60 s on password-reset and
verification mails, 100 per 10 s elsewhere. It reads the IP from `X-Forwarded-For` only when the header holds exactly one
address; otherwise it uses ONE counter per path for everybody (`no-trusted-ip|<path>`).

| Rule | Why |
|---|---|
| Every request built for `authInstance.handler()` goes through `applyBetterAuthClientIp(headers, req)` (`toWebRequest()` does it) | with `trustProxy` decided it writes `X-Forwarded-For: <request.ip>`, so Better-Auth counts the address the framework's limiters count and a client-written header picks nothing. The 2FA branch of `signIn()` built its request by hand without it: every 2FA sign-in shared one counter (mutation `two-factor-sign-in-without-client-ip`) |
| Without `trustProxy` (and without `trust proxy` in `main.ts`), nothing is rewritten | `request.ip` is then the proxy's address behind a reverse proxy; rewriting would put every client into the proxy's counter, where an overwriting proxy (Traefik's default) works today. `CoreBetterAuthService.warnUndecidedClientIp()` refuses to start a deployment in that state (12.25.0) and warns locally |
| A decided value must match the deployment | `false` or a subnet list that misses the reverse proxy makes `request.ip` the proxy's address: every client shares its counter, where the proxy's one-address header counted them apart before 12.15.4. A project's `trustedProxies` apply only while nothing is decided; its `ipAddressHeaders` and `disableIpTracking` still decide. The migration guide asks projects with a value to check it. A value that does not fit is reported once per application (log context `TrustProxy`, `reportUnfittingProxyChain()`): a public request without `X-Forwarded-For` on a trusted hop (reachable without a proxy), a private `request.ip` with untrusted entries before it. Addresses are never logged |
| Never derive Better-Auth's `trustedProxies` from `trustProxy` | a hop count is no CIDR list; one decision (`trustProxy`) feeds both limiters through `request.ip` |

Pinned by `tests/unit/better-auth-client-ip.spec.ts`, which runs Better-Auth's own `getIPFromHeader()` on what nest-server
produces (mutations `better-auth-forward-raw-client-ip`, `two-factor-sign-in-without-client-ip`).

## 14. An unreachable database is not "no session" (12.16.0)

Every lookup on the authentication path (session by token, JWT session binding, JWKS key, user mapping, legacy user,
IAM password check) used to catch its error and answer "nothing found". During a database outage that read as an
anonymous request: a signed-in user got 401 and every frontend signed them out; a sign-in answered "invalid
credentials". Each such catch block now starts with `rethrowDatabaseOutage(error)`, and `DatabaseUnavailableFilter`
answers 503 (`.claude/rules/configurable-features.md` → Database Unavailable Filter).

| Rule | Why |
|---|---|
| A new catch block that turns a failed lookup into "no user", "invalid", `null` or `false` calls `rethrowDatabaseOutage(error)` first | one catch without it brings the 401 back for every request that passes through it (mutations `auth-middleware-swallows-outage`, `legacy-guard-outage-as-invalid-token`). A route that authenticates its caller itself counts: `/ai/mcp` was left out until 12.17.0, and an MCP client answers 401 by asking the user to connect again (mutations `mcp-session-token-outage-as-no-session`, `mcp-oauth-load-user-outage-as-missing`) |
| A response of Better-Auth's handler goes through `sendBetterAuthResponse()` | Better-Auth catches the error in its own route and answers 500; only its logger sees it (`noteBetterAuthDatabaseOutage()` in `logThroughNest()`), and `sendBetterAuthResponse()` turns that 500 into the outage (mutation `better-auth-route-outage-as-500`). A project that replaces `options.logger` loses this and gets Better-Auth's 500 |
| Sign-out stays a success during an outage: `POST <basePath>/sign-out` is the one route on which the Better-Auth middleware and `RolesGuard.tryIdentifyOptionalUser()` do not rethrow (`isIamSignOutRequest()`) | it clears the cookies; the session ends at its expiry. Only the server can clear the httpOnly session cookie: a 503 kept the browser signed in, and the next person at a shared device was its owner once the database was back (mutations `sign-out-outage-keeps-cookie-middleware`, `sign-out-outage-keeps-cookie-guard`). The path may carry a global prefix or URI version before the base path (`/api/iam/sign-out`, mutation `sign-out-outage-ignores-global-prefix`), and only an outage reads it, trimmed without a regex: it comes from an unauthenticated request (mutation `better-auth-sign-out-check-quadratic-trim`) |
| The SQL session lookup (`liveSession()`) rethrows like the MongoDB one | without it a session token sent as bearer answered 401 on PostgreSQL, MySQL and MariaDB (mutation `sql-session-lookup-swallows-outage`) |

## Summary

| Principle | Requirement |
|-----------|-------------|
| Standard Compliance | Stay close to Better-Auth, minimize custom code |
| Security | Maximum security, thorough review before completion |
| Testing | Full coverage, all tests pass, security tests included |
| Customization | Use correct registration pattern, re-declare Resolver decorators |
| Guards | Maintain both RolesGuard and BetterAuthRolesGuard in sync |
| DI Tokens | Import-free leaf file only — never in `*.module.ts` / `*.service.ts` (§6) |
| Session cookie | Always the opaque session token — never the body JWT (§7) |
| Forwarded responses | Better-Auth's own answers go through `sendBetterAuthResponse()` / `presentSessionTokens()`: no session token in a body in cookie mode, a JWT where the body carries one (§7) |
| `account` reads / writes | Reads filter on `providerId` alone, never `issuer`. Writes set `issuer` only on better-auth 1.7.0–1.7.2, via the helper (§8) |
| `openAPI()` plugin | Registered internally for `setupSwagger()`, kept off the router (`SERVER_ONLY`) unless the project registered it — never by a path check (§9) |
| Request path under the base path | `CoreBetterAuthPathGuardMiddleware` refuses a non-canonical path first; checks match whole segments of the canonical path (§9) |
| Direct `api.*` calls | Hand Better-Auth the request (CSRF headers only) + `asResponse: false`, or its login-CSRF check is skipped (§10) |
| SQL source | Better-Auth follows the users table; the framework reaches its data through `BetterAuthSqlStore`, ids stay strings (§11) |
| JWT | Bound to its session (`sid`), verified in `verifyJwtToken()` only, resolved by `getJwtSession()` (§12) |
| Client IP | Requests for Better-Auth's handler carry `request.ip` once `trustProxy` is decided (`applyBetterAuthClientIp()`), so its own rate limit counts per client (§13) |
| Database outage | A failed lookup on the auth path rethrows an outage (`rethrowDatabaseOutage()`), never "no session": 503, not 401 (§14) |
