# BetterAuth Integration Checklist

**For integrating BetterAuth into projects using `@lenne.tech/nest-server`.**

> **Estimated time:** 10-15 minutes (plus Step 0 on a fresh integration)

**Need customization?** See [CUSTOMIZATION.md](./CUSTOMIZATION.md) for:

- Module registration patterns (Zero-Config, Config-based, Separate Module)
- Controller, Resolver, and Service customization
- Email template customization

---

## Step 0: Install the Peer Dependencies (required from 11.37.0)

From `@lenne.tech/nest-server` 11.37.0, better-auth is **not** a dependency of this package. It is a
non-optional **peer dependency**, so your project declares and owns the version:

```bash
pnpm add better-auth@1.7.16 @better-auth/passkey@1.7.16 @better-auth/core@1.7.16
```

1.7.16 is the floor since nest-server 12.3.1: it closes the better-auth advisories published on 2026-11-03 (social
sign-in, passkeys, e-mail change links, revoked sessions with a session cache).

**Pin all three to the same exact version** — no `^`, no `~`. They are one release train, and a
mixed set fails in ways the type checker does not catch.

> **Do not rely on `pnpm install` to remind you.** On pnpm's default `autoInstallPeers: true` the
> packages are installed silently at whatever version satisfies `>=1.7.16 <1.8.0` — your build stays
> green while the version is unpinned and free to drift. Verify with `pnpm why better-auth`.

**Why peers rather than dependencies:** in a fullstack project the frontend talks to better-auth
too. When this package owned the version, the API and the app could silently end up on different
better-auth versions with incompatible payload shapes. Owning it in your own manifest makes that a
single, visible decision.

---

## Choose Your Scenario

| Scenario                         | Use When                        | CoreModule Signature                                     | Steps |
| -------------------------------- | ------------------------------- | -------------------------------------------------------- | ----- |
| **New Project (IAM-Only)**       | Starting fresh, no legacy users | `CoreModule.forRoot(envConfig)`                          | 1-6   |
| **Existing Project (Migration)** | Have legacy users to migrate    | `CoreModule.forRoot(AuthService, AuthModule, envConfig)` | 1-6   |

**Key difference:** New projects disable Legacy endpoints, existing projects keep them enabled during migration.

### Registration Patterns (Quick Reference)

| Pattern                     | Use When                           | Configuration                                                                                 |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| **Zero-Config**             | No customization needed            | Just use `CoreModule.forRoot(envConfig)`                                                      |
| **Overrides** (recommended) | Custom Controller/Resolver         | Pass `overrides` to `CoreModule.forRoot(envConfig, { betterAuth: { controller, resolver } })` |
| **Separate Module**         | Full control, additional providers | Set `autoRegister: false` in config                                                           |

**Details:** See [CUSTOMIZATION.md](./CUSTOMIZATION.md#module-registration-patterns)

---

## Reference Implementation

All files you need to create are already implemented as reference in the package:

**Local (in your node_modules):**

```
node_modules/@lenne.tech/nest-server/src/server/modules/better-auth/
```

**GitHub:**
https://github.com/lenneTech/nest-server/tree/develop/src/server/modules/better-auth

**Also see the UserService integration:**

- Local: `node_modules/@lenne.tech/nest-server/src/server/modules/user/user.service.ts`
- GitHub: https://github.com/lenneTech/nest-server/blob/develop/src/server/modules/user/user.service.ts

---

## Required Files (Create in Order)

### 1. BetterAuth Module

**Create:** `src/server/modules/better-auth/better-auth.module.ts`
**Copy from:** `node_modules/@lenne.tech/nest-server/src/server/modules/better-auth/better-auth.module.ts`

---

### 2. BetterAuth Controller

**Create:** `src/server/modules/better-auth/better-auth.controller.ts`
**Copy from:** `node_modules/@lenne.tech/nest-server/src/server/modules/better-auth/better-auth.controller.ts`

---

### 3. BetterAuth Resolver (CRITICAL!)

**Create:** `src/server/modules/better-auth/better-auth.resolver.ts`
**Copy from:** `node_modules/@lenne.tech/nest-server/src/server/modules/better-auth/better-auth.resolver.ts`

**WHY must ALL decorators be re-declared?**
GraphQL schema is built from decorators at compile time. The parent class (`CoreBetterAuthResolver`) is marked as `isAbstract: true`, so its methods are not registered in the schema. You MUST re-declare `@Query`, `@Mutation`, `@Roles` decorators in the child class for the methods to appear in the GraphQL schema.

**Note:** `@UseGuards(AuthGuard(JWT))` is NOT needed when using `@Roles(S_USER)` or `@Roles(ADMIN)` because `RolesGuard` already extends `AuthGuard(JWT)` internally.

**Sign-Up Validation (v11.13.0+):** The resolver includes `CoreBetterAuthSignUpValidatorService` injection with `@Optional()`. This enables the `termsAndPrivacyAccepted` parameter on the `betterAuthSignUp` mutation.

---

### 4. Update UserService (CRITICAL!)

**Modify:** `src/server/modules/user/user.service.ts`
**Reference:** `node_modules/@lenne.tech/nest-server/src/server/modules/user/user.service.ts`

**Required changes:**

1. Add import:

   ```typescript
   import { CoreBetterAuthUserMapper } from '@lenne.tech/nest-server';
   ```

2. Add constructor parameter:

   ```typescript
   @Optional() private readonly betterAuthUserMapper?: CoreBetterAuthUserMapper,
   ```

3. Pass to super() via options object:
   ```typescript
   super(configService, emailService, mainDbModel, mainModelConstructor, { betterAuthUserMapper });
   ```

**WHY is this critical?**
The `CoreBetterAuthUserMapper` enables bidirectional password synchronization:

- User signs up via BetterAuth → password synced to Legacy Auth (bcrypt hash)
- User changes password → synced between both systems
- User resets via IAM → mirrored into the legacy store (11.38.0+; see Password Reset below)
- User resets via the legacy user endpoint → synced into the IAM credential
- **Without this, users can only authenticate via ONE system!**

The mapper is also what the IAM→legacy reset mirror runs through. Without it registered, that
mirror is skipped — the reset itself still succeeds, and a warning names the divergence.

---

### 5. Update ServerModule

**Modify:** `src/server/server.module.ts`
**Reference:** `node_modules/@lenne.tech/nest-server/src/server/server.module.ts`

#### For New Projects (IAM-Only) - Recommended:

```typescript
@Module({
  imports: [
    CoreModule.forRoot(envConfig), // Simplified signature
    BetterAuthModule.forRoot({
      config: envConfig.betterAuth,
      fallbackSecrets: [envConfig.jwt?.secret],
      // registerRolesGuardGlobally defaults to true - @Roles() decorators work automatically!
    }),
    // ... other modules
  ],
})
export class ServerModule {}
```

**Note:** Since 11.10.3, `registerRolesGuardGlobally` defaults to `true`. You don't need to set it explicitly.

#### For Existing Projects (Migration):

```typescript
@Module({
  imports: [
    CoreModule.forRoot(AuthService, AuthModule.forRoot(envConfig.jwt), envConfig),
    BetterAuthModule.forRoot({
      config: envConfig.betterAuth,
      fallbackSecrets: [envConfig.jwt?.secret],
    }),
    // ... other modules
  ],
})
export class ServerModule {}
```

---

### 6. Update config.env.ts

**Modify:** `src/config.env.ts`
**Reference:** `node_modules/@lenne.tech/nest-server/src/config.env.ts`

> **Since v11.25.0 — Cookie & CORS Defaults**
>
> Cookies are now **enabled by default** (`cookies: true`). Authentication responses
> set signed httpOnly session cookies and **remove the token from the response body**.
>
> For test environments where `TestHelper` reads the token from the response body
> (signIn → token → subsequent requests with `Authorization: Bearer`), set:
>
> ```typescript
> ci: { cookies: { exposeTokenInBody: true }, cors: { allowAll: true } },
> e2e: { cookies: { exposeTokenInBody: true }, cors: { allowAll: true } },
> ```
>
> **Never set `exposeTokenInBody: true` in production** — the framework throws at
> startup if this is detected in `production` or `staging` environments (XSS-risk guard).
>
> **In this hybrid mode the body token and the session cookie carry DIFFERENT values** whenever
> the JWT plugin is also active: the body gets a JWT, the cookie keeps the opaque Better-Auth
> session token. If you override a sign-in handler or `processCookies()`, read
> [CUSTOMIZATION.md → _Session cookie vs. body token_](./CUSTOMIZATION.md#session-cookie-vs-body-token--do-not-conflate-them)
> before you derive the cookie value yourself — conflating the two is what caused 11.36.3.
>
> To keep the old behavior (cookies off, tokens in body everywhere), set `cookies: false`.

#### Zero-Config (Default):

BetterAuth is **enabled by default** with 2FA. No configuration required! The JWT plugin is on by default only while
cookies are off (12.16.0); set `betterAuth.jwt: true` for clients that send JWTs next to the cookie.

```typescript
const config = {
  // BetterAuth is automatically enabled with:
  // - session cookies (httpOnly); JWT tokens only with cookies: false or betterAuth.jwt: true
  // - 2FA/TOTP (users can enable it in settings)
  // No betterAuth config needed!

  // For new projects, disable Legacy Auth:
  auth: {
    legacyEndpoints: {
      enabled: false,
    },
  },
};
```

#### With Passkey (auto-detected from baseUrl):

```typescript
const config = {
  // Passkey is auto-activated when URLs can be resolved
  // Option 1: Set root-level baseUrl (production)
  baseUrl: 'https://api.example.com', // rpId, origin, trustedOrigins auto-detected
  env: 'production',

  // Option 2: Use env: 'local'/'ci'/'e2e' (development)
  // env: 'local',  // Uses localhost defaults: API=:3000, App=:3001
};
```

#### Disabling Features:

```typescript
const config = {
  betterAuth: {
    jwt: false, // Disable JWT (use cookies only)
    twoFactor: false, // Disable 2FA
  },
  // OR disable BetterAuth completely:
  betterAuth: false,
};
```

---

## Email Verification (v11.13.0+)

Email verification is **enabled by default** via Better-Auth's `emailVerification` plugin.

### Default Behavior

- Users receive a verification email after sign-up
- Email contains a verification link with token
- After verification, `verifiedAt` is automatically set on the user
- The user is **not** signed in by the verification link and signs in once afterwards (12.3.0+, as in Better-Auth).
  `emailVerification: { autoSignInAfterVerification: true }` signs in whoever opens the link, to the link owner's
  account — a forwarded link signs its recipient in to the sender's account. Your frontend's verify page should lead
  to the sign-in rather than expect a session
- Templates are provided in German and English

### Configuration

```typescript
const config = {
  betterAuth: {
    // Email verification is enabled by default
    // To customize:
    emailVerification: {
      expiresIn: 86400, // Token expiration in seconds (default: 24h)
      template: 'custom-verify', // Custom template name
      locale: 'en', // Template locale (default: 'de')
    },
    // To disable:
    emailVerification: false,
  },
};
```

### Custom Email Templates

Create custom templates in your project's templates directory:

- `templates/email-verification-de.ejs` - German
- `templates/email-verification-en.ejs` - English

Available variables: `name`, `link`, `expiresIn`, `appName`

---

## Password Reset (v11.36.1+)

**Native password reset is ON by default and needs no configuration.**
`CoreBetterAuthModule` injects the `emailAndPassword.sendResetPassword` hook, so
`POST /iam/request-password-reset` is live from the first boot. Before 11.36.1 no hook was wired
and the route answered `RESET_PASSWORD_DISABLED`, so **this changes behaviour on upgrade**: reset
mail starts going out to real users.

Check these four things when integrating:

- [ ] **Rate limiting is on.** The route is unauthenticated and sends mail. `betterAuth.rateLimit`
      is off unless you configure it — providing the object at all (even `{}`) enables it. The
      mailer additionally holds a per-ADDRESS cooldown (`emailVerification.resendCooldownSeconds`,
      60 s), which is the axis that matters against mail-bombing one victim from rotating IPs.
- [ ] **Your reset page exists and points at `POST /iam/reset-password`** with `{ token, newPassword }`.
      Tokens are valid for 1 h by default.
- [ ] **The IAM→legacy mirror is wired (11.38.0+).** `emailAndPassword.onPasswordReset` mirrors an
      applied IAM reset into the legacy bcrypt store, for every native reset route (token,
      email-OTP, phone-number), so a deployment running both systems does not keep the OLD
      password valid on the legacy path — including after a reset performed _because_ it leaked.
      Automatic, but it needs `CoreBetterAuthUserMapper` resolvable (see above), and it is skipped
      entirely when no legacy endpoint is enabled. A skipped mirror logs
      `Could not mirror the IAM password reset to the legacy store` — if you see that, the mapper
      is missing, not the reset.
- [ ] **You did not add your own `options.emailAndPassword.onPasswordReset`** expecting it to
      replace the framework's. It cannot: the two are CHAINED, framework first. That is
      deliberate — a project hook is an addition, never a way to silently switch off credential-
      store parity.
- [ ] **Password length is enforced client-side too.** The middleware normalizes a plaintext reset
      password to sha256 before Better-Auth sees it, so Better-Auth's own
      `minPasswordLength`/`maxPasswordLength` cannot fire. nest-server checks the raw value it
      receives — but a client that hashes before sending (every lt frontend does) presents a
      64-hex string that carries no length information. The policy has to live in the form.
- [ ] **`trustedOrigins` contains no wildcard.** `redirectTo` is validated against it and the reset
      redirect carries the token, so a wildcard hands a live token to any origin it admits. The
      framework warns at boot if it finds one.
- [ ] **If you ship your own `password-reset.ejs`, it must render from `{ link, name }` alone.**
      The legacy `POST /users/password/reset-request` flow resolves that exact template name and
      passes nothing else. Locale variants (`password-reset-de.ejs` / `-en.ejs`) are only reached
      by the IAM flow and may use `appName`.

To turn the flow off entirely (support-mediated or SSO-primary reset policies):

```typescript
betterAuth: {
  emailAndPassword: { passwordReset: false },
},
```

Optional: `betterAuth.emailVerification.passwordResetBrevoTemplateId` routes the mail through
Brevo. It deliberately does **not** fall back to `brevoTemplateId` — that is the verification
template, which would tell the user to confirm their address instead of resetting their password.

---

## Sign-Up Checks (v11.13.0+)

Sign-up validation is **enabled by default** requiring `termsAndPrivacyAccepted`.

### Default Behavior

- `termsAndPrivacyAccepted: true` is required for sign-up
- When accepted, `termsAndPrivacyAcceptedAt` is stored in the user record
- Sign-up fails with error `LTNS_0021` if not accepted

### GraphQL Usage

```graphql
mutation {
  betterAuthSignUp(
    email: "user@example.com"
    password: "hashedPassword"
    name: "User Name"
    termsAndPrivacyAccepted: true # Required by default
  ) {
    success
    user {
      id
      email
    }
  }
}
```

### Configuration

```typescript
const config = {
  betterAuth: {
    // Sign-up checks are enabled by default
    // To customize required fields:
    signUpChecks: {
      requiredFields: ['termsAndPrivacyAccepted', 'ageConfirmed'],
    },
    // To disable all sign-up checks:
    signUpChecks: false,
  },
};
```

### REST API

For REST sign-up, include `termsAndPrivacyAccepted` in the request body:

```json
POST /iam/sign-up/email
{
  "email": "user@example.com",
  "password": "hashedPassword",
  "name": "User Name",
  "termsAndPrivacyAccepted": true
}
```

---

## Verification Checklist

After integration, verify:

- [ ] `npm run build` succeeds without errors
- [ ] `npm test` passes
- [ ] GraphQL Playground shows `betterAuthEnabled` query
- [ ] REST endpoint `GET /iam/session` responds
- [ ] Sign-up via BetterAuth creates user in database with `iamId`
- [ ] Sign-in via BetterAuth works correctly

### Additional checks for v11.13.0+ features:

- [ ] Sign-up without `termsAndPrivacyAccepted` returns error `LTNS_0021`
- [ ] Sign-up with `termsAndPrivacyAccepted: true` succeeds
- [ ] User record contains `termsAndPrivacyAcceptedAt` timestamp after sign-up
- [ ] Email verification link is sent after sign-up (check console in local mode)
- [ ] After clicking verification link, `verifiedAt` is set on user
- [ ] Passkey login returns user data in response (verify enrichment works)
- [ ] Passkey login redirects to dashboard after successful authentication
- [ ] Passkey can be registered, listed, and deleted from security settings

### Optional: Disable Sign-Up (`emailAndPassword.disableSignUp: true`)

- [ ] REST `POST /iam/sign-up/email` returns `400` with error `LTNS_0026`
- [ ] GraphQL `betterAuthSignUp` returns error `LTNS_0026`
- [ ] `GET /iam/features` reports `signUpEnabled: false`
- [ ] Sign-in still works for existing users
- [ ] With a social provider: a first social sign-in of an unknown user creates no account (`error=signup_disabled`),
      an existing user still signs in through it. A provider meant for self-registration carries
      `disableSignUp: false` (12.3.0+)

### Optional: Social provider with its own options (12.10.0+, e.g. Microsoft Entra ID)

- [ ] `GET /iam/features` lists the provider in `socialProviders`
- [ ] `POST /iam/sign-in/social` with `{ "provider": "microsoft", "disableRedirect": true }` answers a `url` with the
      configured tenant in the path (`login.microsoftonline.com/<tenantId>/…`, not `common`) and exactly the
      configured scopes in `scope` (`openid profile email` for an identity-only sign-in)
- [ ] The app registration's redirect URI is `<baseUrl>/iam/callback/<provider>`
- [ ] A failed sign-in lands in the app (12.10.0+): `GET <baseUrl>/iam/callback/<provider>` without parameters answers
      `302` to `<appUrl>/auth/login?error=state_not_found`, not the API's "Error" page (`betterAuth.errorUrl`)
- [ ] The login page shows a text of its own for each `error` code and never renders `error_description`

### Optional: Sign-in through a provider alone (`emailAndPassword.enabled: false`, no plugin sign-in route, 12.11.0+)

The provider decides who gets in, so nothing of the framework's own may keep someone in after it withdrew the
assignment (README → "Sign-in through a provider alone"):

- [ ] `GET /iam/features` answers `emailAndPassword: false`, `passkey: false`, `twoFactor: false`; the login page hides
      the e-mail form on `emailAndPassword: false`
- [ ] `POST /iam/passkey/verify-authentication` answers `404` — unless the project switched Passkey on deliberately
      with `passkey: true`
- [ ] `POST /iam/sign-in/social` with `{ "provider": "microsoft", "idToken": { "token": "…" } }` answers
      `ID_TOKEN_NOT_SUPPORTED` (only a native app or Google One Tap sets `disableIdTokenSignIn: false`)
- [ ] After `POST /iam/sign-out` the JWT of that session answers `401` at once
- [ ] Where a withdrawal must take effect within a fixed time: `session: { expiresInHours: <n>, extendOnUse: false }`

### Optional: Two-factor codes by e-mail (`twoFactor.otp`, 12.20.1+)

Off unless configured (README → "Two-factor codes by e-mail"). Prepared but off: leave `otp` unset or set
`otp: { enabled: false, … }` — nothing changes then.

- [ ] `config.env.ts`: `betterAuth.twoFactor.otp: true` (or `{ period, digits, brevoTemplateId }`); `totp: false` only
      when no user may keep an authenticator app — users who set one up then sign in with the e-mail code
- [ ] `GET /iam/features` answers `twoFactorMethods: ['otp', 'totp']` (or `['otp']`)
- [ ] The mail looks like the project's other mails: a project template `two-factor-otp[-<locale>].ejs` with the
      variables `appName`, `code`, `expiresInMinutes`, `name`, or a Brevo template with the same parameters
- [ ] Enable with `POST /iam/two-factor/enable` `{ password, method: 'otp' }`; the next sign-in answers
      `requiresTwoFactor: true, twoFactorMethods: ['otp']`; `POST /iam/two-factor/send-otp` mails a code;
      `POST /iam/two-factor/verify-otp` `{ code }` signs in
- [ ] The 2FA page reads `twoFactorMethods` from the sign-in answer and offers the code by e-mail only when `otp` is in
      it — a user with an authenticator app is named `totp` alone (`otp.offerToTotpUsers: false`, the default)
- [ ] `betterAuth.rateLimit` is on in production (`send-otp` / `verify-otp` are strict endpoints); a project
      `strictEndpoints` list replaces the defaults, so add both routes to it
- [ ] The enable page shows the `backupCodes` of the answer once, for `method: 'otp'` as for the app

### Additional checks for Migration scenario:

- [ ] Sign-in via Legacy Auth works for BetterAuth-created users
- [ ] Sign-in via BetterAuth works for Legacy-created users
- [ ] `betterAuthMigrationStatus` query shows correct counts

---

## Common Mistakes

| Mistake                                                                                   | Symptom                                                 | Fix                                                                                                                                          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Forgot to re-declare decorators in Resolver                                               | GraphQL endpoints missing (404)                         | Copy resolver from reference, keep ALL decorators                                                                                            |
| Forgot `CoreBetterAuthUserMapper` in UserService                                          | Auth systems not synced, users can't cross-authenticate | Add `@Optional()` parameter and pass to super()                                                                                              |
| Missing `fallbackSecrets` in ServerModule                                                 | Session issues without explicit secret                  | Add `fallbackSecrets: [envConfig.jwt?.secret, ...]`                                                                                          |
| Wrong `basePath` in config                                                                | 404 on BetterAuth endpoints                             | Ensure basePath matches controller (default: `/iam`)                                                                                         |
| Using wrong CoreModule signature                                                          | Build errors or missing features                        | New projects: 1-parameter, Existing: 3-parameter                                                                                             |
| AuthResolver override missing `checkLegacyGraphQLEnabled()`                               | Legacy endpoint disabling doesn't work (no HTTP 410)    | Call `this.checkLegacyGraphQLEnabled('signIn')` in overrides                                                                                 |
| Missing `signUpValidator` in custom Resolver (v11.13.0+)                                  | Sign-up validation not working                          | Add `@Optional() signUpValidator?: CoreBetterAuthSignUpValidatorService` to constructor and pass to `super()`                                |
| Missing `termsAndPrivacyAccepted` parameter in Resolver (v11.13.0+)                       | GraphQL error "Unknown argument"                        | Add `@Args('termsAndPrivacyAccepted', { nullable: true })` to `betterAuthSignUp` method                                                      |
| A JWT client keeps the JWT it had before `verify-totp` while enabling 2FA (12.11.0+)      | `401` right after 2FA was switched on                   | Use the `token` of the `verify-totp` answer: the first confirmation replaces the session, and a JWT is bound to its session                  |
| A JWT client keeps the JWT it had before `two-factor/disable` (12.11.0)                   | Signed out right after 2FA was switched off             | Update to 12.11.1 and use the `token` of the answer: turning 2FA off replaces the session                                                    |
| An SSO-only project (`emailAndPassword.enabled: false`) expects Passkey or 2FA (12.11.0+) | Passkey and 2FA routes answer `404`                     | Switch them on deliberately with `passkey: true` / `twoFactor: true` — they keep a user signed in after the provider withdrew the assignment |

---

## Important: AuthResolver Override Pattern

If your project has a custom `AuthResolver` that extends `CoreAuthResolver` and overrides `signIn()` or `signUp()`, you **MUST** call the protected check method:

```typescript
// src/server/modules/auth/auth.resolver.ts
@Mutation(() => Auth)
override async signIn(...): Promise<Auth> {
  this.checkLegacyGraphQLEnabled('signIn');  // Required!
  const result = await this.authService.signIn(input, serviceOptions);
  return this.processCookies(ctx, result);
}
```

**WHY?** When `auth.legacyEndpoints.enabled: false`, this method throws `LegacyAuthDisabledException` (HTTP 410). Without this call, legacy endpoints remain accessible even when configured as disabled.

See: `.claude/rules/module-inheritance.md` for the full pattern.

---

## Client-Side Configuration

Clients must be configured to use the correct base path and hash passwords.

> **Nuxt projects on `@lenne.tech/nuxt-extensions`** get all of this preconfigured: `useLtAuthClient()`
> is the Better-Auth client (base path, password hashing, plugins), and `useLtAuth()` holds the auth
> state plus the JWT-safe passkey helpers used below. The hand-written client that follows is for
> clients outside that stack.

```typescript
// auth-client.ts (e.g., for Nuxt/Vue)
import { passkeyClient } from '@better-auth/passkey/client';
import { twoFactorClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/vue';
import { sha256 } from '~/utils/crypto';

const baseClient = createAuthClient({
  baseURL: import.meta.env.VITE_API_URL,
  basePath: '/iam', // Must match server config
  fetchOptions: {
    credentials: 'include', // Required for cross-origin cookie handling
  },
  plugins: [
    twoFactorClient({
      onTwoFactorRedirect() {
        navigateTo('/auth/2fa');
      },
    }),
    passkeyClient(),
  ],
});

// Wrap signIn/signUp to hash passwords before sending
export const authClient = {
  ...baseClient,
  useSession: baseClient.useSession,
  passkey: (baseClient as any).passkey,
  signIn: {
    ...baseClient.signIn,
    email: async (params, options?) => {
      const hashedPassword = await sha256(params.password);
      return baseClient.signIn.email({ ...params, password: hashedPassword }, options);
    },
    // Passkey sign-in (pass through to plugin)
    passkey: (baseClient.signIn as any).passkey,
  },
  signUp: {
    ...baseClient.signUp,
    email: async (params, options?) => {
      const hashedPassword = await sha256(params.password);
      return baseClient.signUp.email({ ...params, password: hashedPassword }, options);
    },
  },
  twoFactor: {
    ...(baseClient as any).twoFactor,
    enable: async (params, options?) => {
      const hashedPassword = await sha256(params.password);
      return (baseClient as any).twoFactor.enable({ password: hashedPassword }, options);
    },
    disable: async (params, options?) => {
      const hashedPassword = await sha256(params.password);
      return (baseClient as any).twoFactor.disable({ password: hashedPassword }, options);
    },
    verifyTotp: (baseClient as any).twoFactor.verifyTotp,
    verifyBackupCode: (baseClient as any).twoFactor.verifyBackupCode,
  },
};
```

### 2FA Login Flow (Client-Side)

Handle the `twoFactorRedirect` response when signing in:

```typescript
// login.vue - Handle 2FA redirect
async function onSubmit(email: string, password: string) {
  const result = await authClient.signIn.email({ email, password });

  // Check for error
  if (result.error) {
    showError(result.error.message);
    return;
  }

  // Check if 2FA is required
  if (result.data?.twoFactorRedirect) {
    // User has 2FA enabled - redirect to verification page
    await navigateTo('/auth/2fa');
    return;
  }

  // Login successful
  if (result.data?.user) {
    setUser(result.data.user);
    await navigateTo('/app');
  }
}
```

```typescript
// 2fa.vue - Verify TOTP code
async function verifyCode(code: string) {
  const result = await authClient.twoFactor.verifyTotp({
    code,
    trustDevice: trustDeviceCheckbox.value,
  });

  if (result.error) {
    showError(result.error.message || 'Invalid code');
    return;
  }

  // 2FA verification successful
  const userData = result.data?.user;
  if (userData) {
    setUser(userData);
  } else {
    // Fallback: validate session to get user data
    await validateSession();
  }

  await navigateTo('/app');
}

// Alternative: Use backup code
async function useBackupCode(code: string) {
  const result = await authClient.twoFactor.verifyBackupCode({ code });
  // Handle same as verifyTotp...
}
```

With `twoFactor.otp` (12.20.1) the sign-in answer of `POST /iam/sign-in/email` also names the methods the user can
answer with (`twoFactorMethods: ['otp']`, `['totp']`, or both). For `otp`, call
`authClient.twoFactor.sendOtp()` first (it mails the code) and then `authClient.twoFactor.verifyOtp({ code })`.

### Passkey Login Flow (Client-Side)

Handle passkey authentication with session validation fallback.

**IMPORTANT:** For JWT mode (`cookies: false`), you MUST use the `authenticateWithPasskey()` function from `useLtAuth()` instead of `authClient.signIn.passkey()` directly. This is because JWT mode requires sending a `challengeId` to the server for challenge verification.

**Note on Passkey Login Response (v11.13.0+):** The server enriches the passkey verify-authentication response with user data. Better Auth's passkey plugin only returns `{ session }`, but the server fetches the user from the database and adds it to the response. The composable handles both scenarios (user in response vs. fallback to get-session).

```typescript
// login.vue - Passkey login (JWT-compatible)
// authenticateWithPasskey from useLtAuth() (@lenne.tech/nuxt-extensions)
const { authenticateWithPasskey, setUser, validateSession } = useLtAuth();

async function onPasskeyLogin() {
  try {
    // Use composable method which handles challengeId for JWT mode
    const result = await authenticateWithPasskey();

    // Check for error (returns { success, error?, user?, session? })
    if (!result.success) {
      showError(result.error || 'Passkey authentication failed');
      return;
    }

    // Update auth state with user data if available
    if (result.user) {
      setUser(result.user);
    } else {
      // Passkey auth may return success without user - fetch via session validation
      await validateSession();
    }

    await navigateTo('/app');
  } catch (err) {
    // Handle WebAuthn-specific errors
    if (err instanceof Error && err.name === 'NotAllowedError') {
      showError('Passkey authentication was cancelled');
      return;
    }
    showError(err instanceof Error ? err.message : 'Passkey login failed');
  }
}
```

**Why not use `authClient.signIn.passkey()` directly?**

In JWT mode (`cookies: false`), the server stores WebAuthn challenges in the database instead of cookies. The server returns a `challengeId` in the generate-options response, which must be sent back in the verify request. The `authenticateWithPasskey()` composable function handles this automatically.

| Mode                                | Challenge Storage                                  | Client Approach         |
| ----------------------------------- | -------------------------------------------------- | ----------------------- |
| Cookie (`cookies: true` or not set) | Cookie (`iam.better-auth-passkey`)                 | Either approach works   |
| JWT (`cookies: false`)              | Database with `challengeId` mapping (auto-enabled) | **Must use composable** |

**Note:** Database challenge storage is automatically enabled when `options.cookies: false` is set. No additional configuration is required.

### Passkey Registration (Client-Side)

Register a new passkey for an authenticated user.

**IMPORTANT:** For JWT mode (`cookies: false`), you MUST use the `registerPasskey()` function from `useLtAuth()`. This ensures the `challengeId` is correctly sent to the server.

```typescript
// settings.vue - Register new passkey (JWT-compatible)
// registerPasskey from useLtAuth(); listing and deleting go through the Better-Auth client
const { registerPasskey } = useLtAuth();
const authClient = useLtAuthClient();

async function onRegisterPasskey() {
  try {
    // Use composable method which handles challengeId for JWT mode
    const result = await registerPasskey('My Device'); // Optional name

    if (!result.success) {
      showError(result.error || 'Passkey registration failed');
      return;
    }

    showSuccess('Passkey registered successfully!');
    // Refresh passkey list
    await loadPasskeys();
  } catch (err) {
    if (err instanceof Error && err.name === 'NotAllowedError') {
      showError('Passkey registration was cancelled');
      return;
    }
    showError('Failed to register passkey');
  }
}

// List user's passkeys (works in both modes)
async function loadPasskeys() {
  const { data, error } = await authClient.passkey.listUserPasskeys();
  if (!error) {
    passkeys.value = data ?? [];
  }
}

// Delete a passkey (works in both modes)
async function onDeletePasskey(passkeyId: string) {
  const { error } = await authClient.passkey.deletePasskey({ id: passkeyId });
  if (!error) {
    await loadPasskeys();
  }
}
```

**Alternative for Cookie mode only:**

If you're only using Cookie mode (`cookies: true`), you can use `authClient.passkey` directly:

```typescript
// Cookie mode ONLY - does NOT work with JWT mode
const result = await authClient.passkey.addPasskey({ name: 'My Device' });
```

---

## Better-Auth Hooks: Limitations & Warnings

### Why nest-server Uses Custom Controllers

nest-server implements custom REST endpoints instead of relying solely on Better-Auth hooks. This is **by design** due to fundamental hook limitations.

### Hook Limitations Summary

| Limitation                                       | Impact                                                |
| ------------------------------------------------ | ----------------------------------------------------- |
| **After-hooks cannot access plaintext password** | Cannot sync password to Legacy Auth after sign-up     |
| **Hooks cannot modify HTTP response**            | Cannot customize response format or add custom fields |
| **Hooks cannot set cookies**                     | Cannot implement multi-cookie auth strategy           |
| **No NestJS Dependency Injection**               | Cannot access services like UserService, EmailService |
| **Before-hooks cannot inject tokens**            | Cannot add session tokens to request headers          |

### What You CAN Do with Hooks

Better-Auth hooks are suitable for:

- ✅ Logging and analytics (side effects only)
- ✅ Sending notifications after events
- ✅ Simple validation in before-hooks
- ✅ Database writes using global connection (not recommended)

### What You CANNOT Do with Hooks

Do NOT try to implement these via hooks:

- ❌ Password synchronization between auth systems
- ❌ Custom response formats
- ❌ Setting authentication cookies
- ❌ User role mapping
- ❌ Legacy auth migration

### Recommended Approach

If you need custom authentication logic:

1. **Extend the Controller** - Override methods in `BetterAuthController`
2. **Use NestJS Services** - Inject services via constructor
3. **Call super()** - Reuse base implementation where possible

```typescript
// Correct: Custom logic via controller extension
@Controller('iam')
export class BetterAuthController extends CoreBetterAuthController {
  constructor(
    betterAuthService: CoreBetterAuthService,
    userMapper: CoreBetterAuthUserMapper,
    configService: ConfigService,
    private readonly analyticsService: AnalyticsService, // Custom service
  ) {
    super(betterAuthService, userMapper, configService);
  }

  @Post('sign-up/email')
  @Roles(RoleEnum.S_EVERYONE)
  override async signUp(
    @Res({ passthrough: true }) res: Response,
    @Body() input: CoreBetterAuthSignUpInput,
  ): Promise<CoreBetterAuthResponse> {
    const result = await super.signUp(res, input);

    // Custom logic with full NestJS DI access
    if (result.success) {
      await this.analyticsService.trackSignUp(result.user.id);
    }

    return result;
  }
}
```

### Further Reading

See README.md section "Architecture: Why Custom Controllers?" for detailed explanation.

---

## Detailed Documentation

For complete configuration options, API reference, and advanced topics:

- **README.md:** `node_modules/@lenne.tech/nest-server/src/core/modules/better-auth/README.md`
- **GitHub:** https://github.com/lenneTech/nest-server/blob/develop/src/core/modules/better-auth/README.md