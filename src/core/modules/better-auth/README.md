# Better-Auth Module

Integration of the [better-auth](https://better-auth.com) authentication framework with @lenne.tech/nest-server.

## TL;DR

```typescript
// 1. Follow INTEGRATION-CHECKLIST.md to create required files
// 2. Add to server.module.ts:
CoreModule.forRoot(envConfig),  // IAM-only (new projects)
CoreBetterAuthModule.forRoot({ config: envConfig.betterAuth, fallbackSecrets: [envConfig.jwt?.secret] }),

// 3. Configure in config.env.ts (zero-config - enabled by default):
// BetterAuth is enabled automatically with JWT + 2FA
// Passkey is auto-activated when URLs can be resolved:
//   - via root-level baseUrl (server-wide)
//   - or env: 'local'/'ci'/'e2e' (uses localhost defaults)
const config = {
  baseUrl: 'https://api.example.com',  // Root-level - Passkey auto-detected from this
  env: 'production',
}
```

**Quick Links:** [Integration Checklist](./INTEGRATION-CHECKLIST.md) | [Customization Guide](./CUSTOMIZATION.md) | [REST API](#rest-api-endpoints) | [GraphQL API](#graphql-api) | [Configuration](#configuration)

---

## Table of Contents

- [Features](#features)
- [Quick Integration](#quick-integration-for-claude-code--ai-assistants)
- [Project Integration Guide](#project-integration-guide-required-steps)
- [Boot-Time Behaviour](#boot-time-behaviour)
- [Configuration](#configuration)
- [REST API Endpoints](#rest-api-endpoints)
- [GraphQL API](#graphql-api)
- [CoreModule Signatures](#coremoduleforroot-signatures)
- [Customization](#customization)
- [Migration Roadmap](#migration-roadmap-legacy-auth--betterauth)
- [Password Synchronization](#bidirectional-password-synchronization)
- [Security Integration](#security-integration)
- [Troubleshooting](#troubleshooting)

---

## Features

### Built-in Plugins

- **JWT Tokens** - For API clients and stateless authentication (**enabled by default**)
- **Two-Factor Authentication (2FA)** - TOTP-based second factor (**enabled by default**)
- **Passkey/WebAuthn** - Passwordless authentication (**enabled by default**, requires resolvable URLs)
- **Email Verification** - Verify user email addresses (**enabled by default** since v11.13.0)
- **Sign-Up Checks** - Validate sign-up requirements like `termsAndPrivacyAccepted` (**enabled by default** since v11.13.0)

### Core Features

- **Email/Password Authentication** - Standard username/password login
- **Social Login** - Any OAuth provider (Google, GitHub, Apple, Discord, etc.)
- **Parallel Operation** - Runs alongside Legacy Auth without side effects
- **Bidirectional Sync** - Users can sign in via Legacy Auth or Better-Auth interchangeably

### Extensible via Plugins

- **Organization** - Multi-tenant, teams, member management
- **Admin** - User impersonation, banning
- **SSO** - Single Sign-On (OIDC, SAML)
- **And many more** - See [Plugins and Extensions](#plugins-and-extensions)

---

## Quick Integration (for Claude Code / AI Assistants)

**Use [INTEGRATION-CHECKLIST.md](./INTEGRATION-CHECKLIST.md)** for a concise checklist with references to the actual implementation files.

---

## Reference Implementation

A complete working implementation exists in this package:

**Local (in your node_modules):**

```
node_modules/@lenne.tech/nest-server/src/server/modules/better-auth/
```

**GitHub:**
https://github.com/lenneTech/nest-server/tree/develop/src/server/modules/better-auth

**UserService integration:**

- Local: `node_modules/@lenne.tech/nest-server/src/server/modules/user/user.service.ts`
- GitHub: https://github.com/lenneTech/nest-server/blob/develop/src/server/modules/user/user.service.ts

---

## Project Integration Guide (Required Steps)

### Step 1: Create BetterAuth Module

**Create:** `src/server/modules/better-auth/better-auth.module.ts`
**Copy from:** Reference implementation (see above)

### Step 2: Create BetterAuth Resolver (CRITICAL!)

**Create:** `src/server/modules/better-auth/better-auth.resolver.ts`
**Copy from:** Reference implementation

**WHY must ALL decorators be re-declared?**
GraphQL schema is built from decorators at compile time. The parent class (`CoreBetterAuthResolver`) is marked as `isAbstract: true`, so its methods are not registered in the schema. You MUST re-declare `@Query`, `@Mutation`, `@Roles` decorators in the child class for the methods to appear in the GraphQL schema.

**Note:** `@UseGuards(AuthGuard(JWT))` is NOT needed when using `@Roles(S_USER)` or `@Roles(ADMIN)` because `RolesGuard` already extends `AuthGuard(JWT)` internally.

### Step 3: Create BetterAuth Controller

**Create:** `src/server/modules/better-auth/better-auth.controller.ts`
**Copy from:** Reference implementation

### Step 4: Inject BetterAuthUserMapper in UserService (CRITICAL!)

**Modify:** `src/server/modules/user/user.service.ts`
**Reference:** See UserService in reference implementation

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

**Why is this critical?**
The `CoreBetterAuthUserMapper` enables bidirectional password synchronization:

- User signs up via BetterAuth → password synced to Legacy Auth (bcrypt hash)
- User changes password → synced between both systems
- **Without this, users can only authenticate via ONE system!**

### Step 5: Import in ServerModule

**Modify:** `src/server/server.module.ts`
**Reference:** See ServerModule in reference implementation

Add import and include CoreBetterAuthModule in imports array with `fallbackSecrets`:

```typescript
CoreBetterAuthModule.forRoot({
  config: envConfig.betterAuth,
  fallbackSecrets: [envConfig.jwt?.secret, envConfig.jwt?.refresh?.secret],
}),
```

### Step 6: Configure in config.env.ts

**Modify:** `src/config.env.ts`
**Reference:** See config.env.ts in reference implementation

Add `betterAuth` configuration block. See reference for all available options including `jwt`, `passkey`, `twoFactor`, and `socialProviders`.

---

## Quick Reference

**Configuration formats:**

```typescript
betterAuth: true               // Enable with all defaults (JWT enabled)
betterAuth: false              // Disable completely
betterAuth: {}                 // Same as true
betterAuth: { ... }            // Enable with custom settings
betterAuth: { enabled: false } // Disable (allows pre-configuration)
```

**Default values (used when not configured):**

- **JWT**: Enabled by default
- **2FA/TOTP**: Enabled by default (users can optionally set up 2FA)
- **Passkey**: Enabled by default (requires resolvable URLs via `baseUrl`, `appUrl`, or `env: 'local'`)
- **Secret**: Falls back to `jwt.secret` → `jwt.refresh.secret` → auto-generated
- **Base URL**: `http://localhost:3000`
- **Base Path**: `/iam`

To **explicitly disable** Better-Auth:

```typescript
const config = {
  betterAuth: false, // or betterAuth: { enabled: false }
};
```

Read the security section below for production deployments.

---

## Understanding Core Settings

### Base URL (`baseUrl`)

**Purpose:** Absolute URL generation for links and redirects

**Technically used for:**

- **Email Links**: Password reset links, email verification links
  ```text
  https://your-domain.com/iam/reset-password?token=xyz
  ```
- **OAuth Redirect URIs**: Callback URLs for social login providers
  ```text
  https://your-domain.com/iam/callback/google
  ```
- **CORS Origin Validation**: If no `trustedOrigins` are set, `baseUrl` is used as the trusted origin
- **JWT issuer and audience**: Bearer JWTs are accepted only with this origin as `iss` and `aud`. A token issued for
  another base URL (an old domain, another stage) is rejected; since 11.46.12 the rejection logs a warning naming the
  expected and the received issuer, at most once per hour and issuer (`core-better-auth-jwt-rejection.helper.ts`)

**Impact of incorrect value:** Email links point to wrong server, OAuth callbacks fail, Bearer JWTs are rejected.

### Base Path (`basePath`)

**Purpose:** URL prefix for all Better-Auth REST endpoints

**Technically used for:**

- **Routing**: All endpoints are registered under this path
  ```text
  /iam/sign-in
  /iam/sign-up
  /iam/session
  /iam/callback/:provider
  ```
- **Middleware Matching**: `CoreBetterAuthMiddleware` only forwards requests to paths starting with `basePath`

**Default `/iam`** avoids collisions with existing `/auth` routes from Legacy Auth.

### Passkey Origin (`passkey.origin`)

**Purpose:** WebAuthn/Passkey security validation

**Technically used for:**

- **Passkey Registration/Authentication**: Browser sends origin in WebAuthn request
- **Origin Verification**: Server validates that request comes from expected origin
- **Phishing Protection**: Prevents passkeys from being used on other domains

**Impact of incorrect value:** Passkey authentication fails with "origin mismatch" error.

### Configuration Summary

| Setting          | Technical Purpose  | Impact of Wrong Value       |
| ---------------- | ------------------ | --------------------------- |
| `baseUrl`        | Email links, OAuth | Links point to wrong server |
| `basePath`       | Endpoint routing   | 404 on API calls            |
| `passkey.origin` | WebAuthn security  | Passkey auth fails          |

**Global server-level settings that affect BetterAuth behavior (since v11.25.0):**

| Setting (top-level `IServerOptions`)                                          | Technical Purpose                                                                                                                                                                                                                                                                                    | Impact of Wrong Value                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cookies` (`boolean \| ICookiesConfig`, default: `true`)                      | Controls cookie-parser middleware and session cookie setting. `cookies.exposeTokenInBody` additionally returns a token in the response body — a JWT when the JWT plugin is active, which is NOT the value the session cookie carries (see CUSTOMIZATION.md) (test-only; **forbidden in production**) | Tokens missing from response body surprises test clients; `exposeTokenInBody` in prod = XSS-risk, framework throws at startup                                                                                          |
| `cors` (`boolean \| ICorsConfig`, default: enabled with auto-derived origins) | Unified CORS config — propagates to GraphQL (Apollo), REST (Express), and BetterAuth `trustedOrigins` from a single source                                                                                                                                                                           | `cors.enabled: false` disables the REST/GraphQL layers; `cors.allowAll` mirrors any request origin for REST/GraphQL (dev only) but BetterAuth keeps restricting to `appUrl` (its origin check has no "allow all" mode) |

**For Development:** The defaults (`http://localhost:3000`, `/iam`) are correct.

### Passkey Auto-Detection (Recommended)

**New in v11.x:** Passkey configuration can be auto-detected from URLs:

```typescript
// RECOMMENDED: Set root-level baseUrl - Passkey values are auto-detected
const config = {
  baseUrl: process.env.BASE_URL, // e.g., 'https://api.example.com'
  env: 'production',
  // Passkey is AUTO-ACTIVATED with:
  // - rpId: 'example.com' (derived from appUrl)
  // - origin: 'https://example.com' (= appUrl, derived from baseUrl)
  // - trustedOrigins: ['https://example.com'] (= appUrl)
};

// OR for local development - env: 'local' uses localhost defaults:
const localConfig = {
  env: 'local', // Uses API=localhost:3000, App=localhost:3001
};
```

**Benefits:**

- **One config per stage**: Only set `BASE_URL` in your environment
- **No duplication**: Passkey values derived automatically
- **Graceful Degradation**: If auto-detection fails (no baseUrl), Passkey is disabled with a warning - other auth methods (Email/Password, 2FA) continue to work

**Auto-Detection Resolution:**

| Value            | Priority                                                                                          | Source |
| ---------------- | ------------------------------------------------------------------------------------------------- | ------ |
| `baseUrl`        | 1. Explicit `betterAuth.baseUrl` → 2. Root-level `baseUrl` → 3. Localhost default (env: 'local')  |
| `appUrl`         | 1. Root-level `appUrl` → 2. Derived from `baseUrl` (removes `api.` prefix) → 3. Localhost default |
| `rpId`           | 1. Explicit `passkey.rpId` → 2. Auto-detect from appUrl hostname                                  |
| `origin`         | 1. Explicit `passkey.origin` → 2. Auto-detect from appUrl                                         |
| `trustedOrigins` | 1. Explicit `trustedOrigins` → 2. Auto-detect from appUrl                                         |

### Explicit Passkey Configuration (Advanced)

For production scenarios where you need full control:

```typescript
const config = {
  baseUrl: 'https://api.your-domain.com', // Root-level
  betterAuth: {
    passkey: {
      origin: 'https://your-domain.com', // Frontend domain (if different from API)
      rpId: 'your-domain.com', // Domain without protocol
      rpName: 'Your Application',
    },
    trustedOrigins: ['https://your-domain.com', 'https://admin.your-domain.com'],
  },
};
```

## IMPORTANT: Secret Configuration

### Secret Resolution (Fallback Chain)

Better-Auth resolves the secret in the following order:

1. **`betterAuth.secret`** - If explicitly configured
2. **`jwt.secret`** - Fallback for backwards compatibility (if ≥32 chars)
3. **`jwt.refresh.secret`** - Second fallback (if ≥32 chars)
4. **Auto-generated** - Secure random secret (with warning)

### Backwards Compatibility

If you already have `jwt.secret` configured with ≥32 characters, **Better-Auth will automatically use it** as a fallback. This means:

- No configuration needed for existing projects with proper JWT secrets
- Sessions persist across server restarts (uses existing secret)
- A warning reminds you to set `betterAuth.secret` explicitly

### Development (Auto-Generated Secret)

When no valid secret is found (including fallbacks), Better-Auth **automatically generates a secure random secret** at server startup.

**Consequences:**

- **Secure** - The secret is cryptographically random (32 bytes)
- **Sessions lost on restart** - All user sessions become invalid when the server restarts
- **Acceptable for development** - Frequent restarts during development are normal

### Production (Recommended)

For production, explicitly set `betterAuth.secret` or ensure `jwt.secret` is ≥32 characters:

```bash
# Generate a secure secret:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# Set in your environment:
export BETTER_AUTH_SECRET="your-generated-secret-here"
```

**Consequences of using auto-generated secret in production:**

- Sessions lost on every deployment - All users must re-login after each deploy
- Sessions lost on server restart - Any restart invalidates all sessions
- No session sharing in clusters - Multiple server instances can't share sessions

### Secret Requirements

| Requirement     | Value                                                 |
| --------------- | ----------------------------------------------------- |
| Minimum length  | 32 characters                                         |
| Recommended     | 44+ characters (32 bytes base64)                      |
| Character types | At least 2 of: lowercase, uppercase, numbers, special |

### Changing the secret of a deployment with data

Better-Auth encrypts two kinds of stored data with its secret: the private key of the JWT signing key (`jwks`) and
the TOTP secrets of two-factor users (`twoFactor`). A deployment that takes over its database under a NEW secret (a
move to another platform, a regenerated secret) cannot read them: every `GET /iam/token` answers 500 ("Failed to
decrypt private key"), and two-factor users cannot complete their sign-in. Nothing else fails, so this can go
unnoticed for months.

Since 11.46.15 `CoreBetterAuthService` test-decrypts the newest live `jwks` key and up to five `twoFactor` rows at boot,
with the secret Better-Auth uses (`secretConfig`, versioned secrets of `BETTER_AUTH_SECRETS` included), and logs ONE
error per finding. It reads through Better-Auth's own adapter (MongoDB and SQL alike), never deletes anything and never
logs key material. The fixes the error names:

| Data        | Fix                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `jwks`      | Restore the previous secret, or delete the rows of `jwks`: Better-Auth mints a new key on the next request, and JWTs issued under the old key stop verifying |
| `twoFactor` | Restore the previous secret. Deleting the rows is no fix: each affected user needs two-factor authentication reset and enrolls again                         |

Move a database together with its secret. To change the secret of a deployment that has data, use rotation
(11.46.15+):

1. Keep the OLD secret as `betterAuth.secret`. It reads everything encrypted before the rotation (that data carries no
   version).
2. Name the NEW secret in `betterAuth.secrets`, newest first: `[{ version: 1, value: <new> }]`, or as a string
   `NSC__BETTER_AUTH__SECRETS="1:<new>"`. Better-Auth's own environment variable `BETTER_AUTH_SECRETS` works as well;
   `betterAuth.options.secrets` wins over both.
3. Better-Auth and nest-server now sign cookies and tokens with the new secret, and new data is encrypted with it under
   its version. Existing sessions end once, because their cookies were signed with the old secret.
4. For a later change, put the next secret first (`"2:<newer>,1:<new>"`) and keep the previous versions listed as long
   as data written under them exists.

The old secret can only go once nothing encrypted with it is left: the `jwks` key is replaced (delete its rows, or
configure Better-Auth's `jwks.rotationInterval`), and every two-factor user enrolled again (backup codes are re-encrypted
when one is used, TOTP secrets only on a new enrollment). In practice keep it.

### Configuration Examples

**Via Environment Variable (Recommended):**

```bash
# A random value of its own per stage: openssl rand -base64 48
BETTER_AUTH_SECRET=<your value>
```

**Via config.env.ts:**

```typescript
const config = {
  betterAuth: {
    // enabled: true by default - no need to set explicitly
    secret: process.env.BETTER_AUTH_SECRET,
  },
};
```

## Configuration

**Optional** - Better-Auth works without any configuration (true zero-config). Only add this block if you need to customize behavior.

### Default Behavior Overview

The following table shows which features are active based on your configuration:

| Configuration                         | BetterAuth | JWT | 2FA |   Passkey   |
| ------------------------------------- | :--------: | :-: | :-: | :---------: |
| _not set_ (no URLs)                   |     ✅     | ✅  | ✅  | ⚠️ disabled |
| `env: 'local'/'ci'/'e2e'` (auto URLs) |     ✅     | ✅  | ✅  |   ✅ auto   |
| `baseUrl` set                         |     ✅     | ✅  | ✅  |   ✅ auto   |
| `betterAuth: false`                   |     ❌     | ❌  | ❌  |     ❌      |
| `{ passkey: false }`                  |     ✅     | ✅  | ✅  |     ❌      |
| `{ twoFactor: false }`                |     ✅     | ✅  | ❌  |   ✅ auto   |

**Key points:**

- **BetterAuth** is enabled by default (zero-config)
- **JWT** is enabled by default (stateless authentication)
- **2FA/TOTP** is enabled by default (users can optionally set up 2FA)
- **Passkey/WebAuthn** is enabled by default, but requires resolvable URLs:
  - Explicitly: `passkey.rpId`, `passkey.origin`, `trustedOrigins`
  - Or via `baseUrl` → auto-detects `appUrl`, `rpId`, `origin`, `trustedOrigins`
  - Or via `env: 'local'/'ci'/'e2e'` → uses localhost defaults

### URL Configuration (Important for Passkey!)

**Typical Architecture:**

- **API**: `https://api.example.com` (NestJS server)
- **App**: `https://example.com` (Frontend where browser runs)

**URL Resolution:**

| Config                               | `baseUrl` (API)         | `appUrl` (Frontend)                  | Passkey     |
| ------------------------------------ | ----------------------- | ------------------------------------ | ----------- |
| `env: 'local'/'ci'/'e2e'`            | `http://localhost:3000` | `http://localhost:3001`              | ✅ auto     |
| `baseUrl: 'https://api.example.com'` | as set                  | `https://example.com` (auto-derived) | ✅ auto     |
| `baseUrl: 'https://example.com'`     | as set                  | `https://example.com` (same)         | ✅ auto     |
| `appUrl: 'https://app.example.com'`  | -                       | as set                               | ✅ auto     |
| Neither set                          | -                       | -                                    | ⚠️ disabled |

**Auto-Detection Logic:**

1. `appUrl` is derived from `baseUrl` by removing `api.` prefix
2. `rpId` is extracted from `appUrl` (e.g., `example.com`)
3. `origin` = `appUrl` (e.g., `https://example.com`)
4. `trustedOrigins` = `[appUrl]` (e.g., `['https://example.com']`)

### Configuration Examples

```typescript
// In config.env.ts
export default {
  // ... other config

  // MINIMAL: Just enable BetterAuth (JWT enabled by default)
  betterAuth: true,

  // OR with customization:
  betterAuth: {
    // enabled: true by default - only set to false to disable
    // secret: auto-generated if not set (see Security section above)
    // baseUrl: 'http://localhost:3000', // Default
    // basePath: '/iam', // Default

    // JWT Plugin - ENABLED BY DEFAULT (no config needed)
    // Only add this block to customize or explicitly disable
    jwt: {
      expiresIn: '30m', // Default: '15m'
      // enabled: false,  // Uncomment to disable JWT
    },

    // Two-Factor Authentication - ENABLED BY DEFAULT
    // Only add this block to customize or explicitly disable
    twoFactor: {
      appName: 'My Application', // Default: 'Nest Server'
      // enabled: false,  // Uncomment to disable 2FA
    },

    // Passkey/WebAuthn - Auto-detection from baseUrl!
    // If baseUrl is set, rpId/origin/trustedOrigins are auto-detected
    passkey: true, // Just enable - values derived from baseUrl

    // OR with explicit configuration (overrides auto-detection):
    // passkey: {
    //   rpId: 'localhost',       // Auto-detected from baseUrl hostname
    //   rpName: 'My Application',
    //   origin: 'http://localhost:3000', // Auto-detected from baseUrl
    // },

    // Social Providers (enabled by default when credentials are configured)
    // Set enabled: false to explicitly disable a provider
    socialProviders: {
      google: {
        clientId: 'your-google-client-id',
        clientSecret: 'your-google-client-secret',
      },
      github: {
        clientId: 'your-github-client-id',
        clientSecret: 'your-github-client-secret',
      },
    },

    // Trusted Origins for CORS
    // Auto-detected from baseUrl when Passkey is enabled!
    // Only set explicitly if you need additional origins
    trustedOrigins: ['http://localhost:3000', 'https://your-app.com'],

    // Rate Limiting (optional)
    rateLimit: {
      enabled: true,
      max: 10,
      windowSeconds: 60,
      message: 'Too many requests, please try again later.',
      strictEndpoints: ['/sign-in', '/sign-up', '/forgot-password', '/reset-password'],
      skipEndpoints: ['/session', '/callback', '/features'],
    },
  },
};
```

## Advanced Configuration

### Email Verification (v11.13.0+)

Email verification is **enabled by default**. Users receive a verification email after sign-up and `verifiedAt` is automatically set when verified.

```typescript
const config = {
  betterAuth: {
    // Email verification is enabled by default
    // To customize:
    emailVerification: {
      expiresIn: 86400, // Token expiration in seconds (default: 24h)
      template: 'custom-verify', // Custom template name
      locale: 'en', // Template locale (default: 'de')
      brevoTemplateId: 42, // Send via Brevo transactional API (optional)
    },
    // To disable:
    emailVerification: false,
  },
};
```

**Custom Templates:** Create `templates/email-verification-{locale}.ejs` in your project. Available variables: `name`, `link`, `expiresIn`, `appName`.

**Auto sign-in after verification (`autoSignInAfterVerification`, default `false` since 11.46.0):** with it on,
`GET /iam/verify-email` signs in the browser that opens the link — to the account the link belongs to, whoever opens
it. Someone who signs up with their own address and forwards the unopened link then has the recipient's browser signed
in to their account, and what the recipient enters there lands with them (login CSRF). Off, the user verifies and then
signs in once, as in Better-Auth's own default. Switch it on (`emailVerification: { autoSignInAfterVerification: true }`)
only where a verification link reaches nobody but its owner.

**Brevo Integration:** When `brevoTemplateId` is set and Brevo is configured (`config.brevo`), verification emails are sent via Brevo's transactional API instead of SMTP/EJS templates. The same template variables (`name`, `link`, `appName`, `expiresIn`) are passed to the Brevo template.

### Sign-Up Checks (v11.13.0+)

Sign-up validation is **enabled by default** requiring `termsAndPrivacyAccepted: true`.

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

When `termsAndPrivacyAccepted: true` is provided, `termsAndPrivacyAcceptedAt` is automatically stored in the user record.

**GraphQL Example:**

```graphql
mutation {
  betterAuthSignUp(
    email: "user@example.com"
    password: "hashedPassword"
    name: "User"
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

### Email/Password Authentication

Email/password authentication is enabled by default. You can disable it if you only want social login:

```typescript
const config = {
  betterAuth: {
    emailAndPassword: {
      enabled: false, // Disable email/password, only allow social login
    },
  },
};
```

### Disable Sign-Up

Disable user registration while keeping sign-in active (e.g., invite-only apps, admin-created accounts):

```typescript
const config = {
  betterAuth: {
    emailAndPassword: {
      disableSignUp: true, // Block new registrations (REST + GraphQL)
    },
  },
};
```

When disabled:

- REST `POST /iam/sign-up/email` returns `400 Bad Request` with error `LTNS_0026`
- GraphQL `betterAuthSignUp` mutation returns error `LTNS_0026`
- `betterAuthFeatures` reports `signUpEnabled: false`
- A first sign-in through a social provider creates no account (since 11.44.1, 12.3.0 on 12.x): the OAuth callback redirects with
  `error=signup_disabled`, `/sign-in/social` with an `idToken` answers 401 `signup disabled`
- Sign-in continues to work for existing users, through e-mail and every social provider

**Defense in Depth:** The flag is enforced at two layers:

1. **Custom check** (`CoreBetterAuthService.ensureSignUpEnabled()`) runs in Controller/Resolver _before_ any BetterAuth API call and returns a structured `LTNS_0026` error.
2. **Native BetterAuth** `emailAndPassword.disableSignUp` acts as a safety net for any direct API access that bypasses the custom check.

**Social providers:** Better-Auth reads `emailAndPassword.disableSignUp` for `/sign-up/email` only and decides a social
sign-up per provider, so `buildSocialProviders()` hands every provider the flag as its own `disableSignUp`. One provider
can deviate on purpose:

```typescript
socialProviders: {
  google: { clientId: '...', clientSecret: '...', disableSignUp: false }, // new users through Google despite the global flag
  github: { clientId: '...', clientSecret: '...', disableSignUp: true },  // closed for GitHub even while sign-up is open
},
```

Only a boolean counts on the provider; any other value follows `emailAndPassword.disableSignUp`, so a string from
`NEST_SERVER_CONFIG` cannot open a closed registration. Plugins a project adds itself through `betterAuth.plugins`
(Generic OAuth, Magic Link, …) are not covered and need their own sign-up options (`magicLink({ disableSignUp: true })`). Before 11.44.1 every provider created
accounts whatever `disableSignUp` said.

**Default:** `false` (sign-up enabled) - fully backward compatible.

### Additional User Fields

Add custom fields to the Better-Auth user schema:

```typescript
const config = {
  betterAuth: {
    additionalUserFields: {
      phoneNumber: { type: 'string', defaultValue: null },
      department: { type: 'string', required: true },
      preferences: { type: 'string', defaultValue: '{}' },
      isActive: { type: 'boolean', defaultValue: true },
      // Server-managed field: reject any client-supplied value (sign-up / update-user)
      internalScore: { type: 'number', defaultValue: 0, input: false },
    },
  },
};
```

**Available field types:** `'string'`, `'number'`, `'boolean'`, `'date'`, `'json'`, `'string[]'`, `'number[]'`

**Field options:**

| Option         | Type       | Default                      | Description                                                                                                                                                                                                                                                     |
| -------------- | ---------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`         | field type | —                            | Required. One of the field types above.                                                                                                                                                                                                                         |
| `defaultValue` | any        | —                            | Value used when the client does not (or may not) supply one.                                                                                                                                                                                                    |
| `required`     | boolean    | `false`                      | Whether the field is required.                                                                                                                                                                                                                                  |
| `input`        | boolean    | `true` (Better-Auth default) | When `false`, Better-Auth rejects client-supplied values: it throws `FIELD_NOT_ALLOWED` (HTTP 400) on `POST /iam/update-user` and substitutes the server default on sign-up. Use it to mark **server-managed** fields that must never be set from client input. |

> **⚠️ Security — server-managed core fields are hard-locked.** The core fields `roles`, `verified`,
> `verifiedAt`, `twoFactorEnabled` and `iamId` are registered with `input: false` and **re-asserted
> after** your `additionalUserFields` are merged, so a project override **cannot** re-open them for
> client input. This closes a vertical privilege-escalation path (a client can no longer self-grant
> `roles: ['admin']`, self-verify, or toggle 2FA via `POST /iam/update-user`). The lock also applies
> to any shadow field whose `fieldName` maps to one of those columns. `roles`/`verified` etc. are
> still assigned server-side through nest-server's own service layer (`UserService.setRoles`,
> `CrudService.update` with `checkRoles`) — that path does not use Better-Auth input parsing and is
> unaffected. (`termsAndPrivacyAcceptedAt` is `input: false` by default but is intentionally NOT
> hard-locked — it is a consent timestamp, not a privilege boundary, so a project may re-open it.)

### Module Integration (Recommended Pattern)

By default (`autoRegister: false`), projects integrate BetterAuth via an **extended module** in their project. This follows the same pattern as Legacy Auth and allows for custom resolvers, controllers, and project-specific authentication logic.

```typescript
// src/server/modules/better-auth/better-auth.module.ts
import { Module, DynamicModule } from '@nestjs/common';
import { CoreBetterAuthModule } from '@lenne.tech/nest-server';

@Module({})
export class BetterAuthModule {
  static forRoot(options): DynamicModule {
    return {
      module: BetterAuthModule,
      imports: [CoreBetterAuthModule.forRoot(options)],
      // Add custom providers, resolvers, etc.
    };
  }
}

// src/server/server.module.ts
import { BetterAuthModule } from './modules/better-auth/better-auth.module';

@Module({
  imports: [
    CoreModule.forRoot(environment),
    BetterAuthModule.forRoot({
      config: environment.betterAuth,
      resolver: CustomBetterAuthResolver, // Optional custom resolver
    }),
  ],
})
export class ServerModule {}
```

### Auto-Registration (Simple Projects)

For simple projects that don't need customization, you can enable auto-registration:

```typescript
// In config.env.ts
const config = {
  betterAuth: {
    autoRegister: true, // Enable auto-registration in CoreModule
  },
};

// No manual import needed - CoreModule handles everything
@Module({
  imports: [CoreModule.forRoot(environment)],
})
export class ServerModule {}
```

### Options Passthrough

For full Better-Auth customization, use the `options` passthrough. These options are passed directly to Better-Auth:

```typescript
const config = {
  betterAuth: {
    options: {
      emailAndPassword: {
        requireEmailVerification: true,
        sendResetPassword: async ({ user, url }) => {
          // Custom password reset email logic
        },
      },
      account: {
        accountLinking: { enabled: true },
      },
      session: {
        expiresIn: 60 * 60 * 24 * 7, // 7 days
        updateAge: 60 * 60 * 24, // 1 day
      },
      advanced: {
        cookiePrefix: 'my-app',
        // Since v11.27.6 the framework pins `useSecureCookies: false` so Better-Auth's native
        // handlers read the same UNPREFIXED cookie the nest-server helper writes (the `Secure`
        // attribute is still applied on https via `advanced.defaultCookieAttributes`). Only set
        // `true` if Better-Auth manages your cookies entirely — otherwise its native handlers
        // look for a `__Secure-`-prefixed cookie that is never written and answer 401 on
        // 2FA / passkey / `/token`.
        useSecureCookies: true,
      },
    },
  },
};
```

See [Better-Auth Options Reference](https://www.better-auth.com/docs/reference/options) for all available options.

#### Cross-Subdomain Cookies (v11.15.1+)

When your API and other services run on different subdomains (e.g., `api.example.com` and `ws.example.com`), authentication cookies need to be shared across subdomains.

**Recommended: Boolean Shorthand (v11.15.1+)**

```typescript
const config = {
  baseUrl: 'https://api.dev.example.com',
  appUrl: 'https://dev.example.com',
  betterAuth: {
    crossSubDomainCookies: true, // Domain auto-derived → 'dev.example.com'
  },
};
```

**Domain resolution order:**

1. `appUrl` hostname (if set) — e.g., `https://dev.example.com` → `dev.example.com`
2. `baseUrl` hostname with `api.` prefix removed — e.g., `https://api.dev.example.com` → `dev.example.com`
3. `baseUrl` hostname as-is (if no `api.` prefix) — e.g., `https://example.com` → `example.com`

**Options:**

| Value                           | Behavior                                                  |
| ------------------------------- | --------------------------------------------------------- |
| `undefined`                     | Disabled (default, backward compatible)                   |
| `true` or `{}`                  | Enabled, domain auto-derived (see resolution order above) |
| `{ domain: 'example.com' }`     | Enabled with explicit domain                              |
| `false` or `{ enabled: false }` | Disabled                                                  |

**Explicit domain:**

```typescript
betterAuth: {
  crossSubDomainCookies: { domain: 'example.com' }, // Cookies shared across *.example.com
}
```

This sets the `domain` attribute on all authentication cookies (both Better-Auth's native cookies and nest-server's cookie helper), allowing them to be sent to any subdomain of the configured domain.

> **Important: `crossSubDomainCookies` + `trustedOrigins`**
>
> `crossSubDomainCookies` only configures cookie sharing (the `domain` attribute). Better-Auth also validates the **origin** of incoming requests via `trustedOrigins`. Both are required for cross-subdomain setups to work:
>
> - `crossSubDomainCookies` → Browser **sends** cookies to subdomains
> - `trustedOrigins` → Server **accepts** requests from those subdomains
>
> `trustedOrigins` is auto-derived from `baseUrl` and `appUrl` (e.g., `https://api.example.com` and `https://example.com`). If you have **additional** subdomains (e.g., `https://ws.example.com`), add them explicitly:
>
> ```typescript
> betterAuth: {
>   crossSubDomainCookies: true,
>   trustedOrigins: ['https://ws.example.com'], // Merged with auto-derived origins
> }
> ```

> **Note:** For localhost environments, cross-subdomain cookies are automatically disabled even when `true` is set, since subdomains are not meaningful on localhost.

**Legacy approach (still supported):** You can also configure cross-subdomain cookies via `options.advanced.crossSubDomainCookies` passthrough. However, the Boolean Shorthand above is recommended as it also sets the domain on nest-server's own cookie helper (middleware + controller).

## Plugins and Extensions

Better-Auth provides a rich plugin ecosystem. This module uses a **hybrid approach**:

- **Built-in plugins** (JWT, 2FA, Passkey): Explicitly configured with typed options
- **Additional plugins**: Dynamically added via the `plugins` array

### Built-in Plugins

| Plugin         | Default State | Config to Disable  | Default Values                                                 |
| -------------- | ------------- | ------------------ | -------------------------------------------------------------- |
| **JWT**        | **ENABLED**   | `jwt: false`       | `expiresIn: '15m'`                                             |
| **Two-Factor** | **ENABLED**   | `twoFactor: false` | `appName: 'Nest Server'`                                       |
| **Passkey**    | **ENABLED**   | `passkey: false`   | Auto-detected from `baseUrl`/`appUrl`, `rpName: 'Nest Server'` |

**All three plugins are enabled by default** - no configuration needed. Passkey requires resolvable URLs to function (via `baseUrl`, `appUrl`, or `env: 'local'/'ci'/'e2e'`). If URLs cannot be resolved, Passkey is disabled with a warning (graceful degradation).

#### Minimal Syntax (Recommended for Development)

```typescript
const config = {
  // JWT and 2FA are enabled automatically with BetterAuth
  betterAuth: true, // or betterAuth: {}

  // Passkey is auto-activated when URLs can be resolved:
  // Option 1: Set root-level baseUrl (production)
  baseUrl: 'https://api.example.com', // Passkey values auto-detected from this

  // Option 2: Use env: 'local'/'ci'/'e2e' (development)
  env: 'local', // Uses localhost defaults: API=:3000, App=:3001
};
```

#### Custom Configuration (Recommended for Production)

```typescript
const config = {
  betterAuth: {
    jwt: { expiresIn: '30m' },
    twoFactor: { appName: 'My App' },
    passkey: {
      rpId: 'example.com',
      rpName: 'My App',
      origin: 'https://example.com',
    },
  },
};
```

#### Disabling Plugins

```typescript
const config = {
  betterAuth: {
    jwt: false, // Disable JWT (or jwt: { enabled: false })
    twoFactor: false, // Disable 2FA (or twoFactor: { enabled: false })
    passkey: false, // Disable Passkey (or passkey: { enabled: false })
  },
};
```

**Note:** All three plugins (JWT, 2FA, Passkey) are enabled by default. Passkey requires resolvable URLs to function. Use `false` or `{ enabled: false }` to disable any plugin.

### Dynamic Plugins (plugins Array)

For all other Better-Auth plugins, use the `plugins` array. This provides maximum flexibility without requiring updates to this package.

```typescript
import { organization } from 'better-auth/plugins';
import { admin } from 'better-auth/plugins';
import { multiSession } from 'better-auth/plugins';
import { apiKey } from 'better-auth/plugins';

const config = {
  betterAuth: {
    // Built-in plugins
    jwt: { expiresIn: '30m' },

    // Additional plugins via array
    plugins: [
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: 'owner',
      }),
      admin({
        impersonationSessionDuration: 60 * 60,
      }),
      multiSession({
        maximumSessions: 5,
      }),
      apiKey(),
    ],
  },
};
```

### Available Better-Auth Plugins

| Plugin           | Use Case                                     | Recommendation             |
| ---------------- | -------------------------------------------- | -------------------------- |
| **organization** | Multi-tenant apps, teams, member management  | Common for SaaS/B2B        |
| **admin**        | User impersonation, banning, user management | Common for admin panels    |
| **multiSession** | Multiple active sessions per user            | Account switching apps     |
| **apiKey**       | API key based authentication                 | Public APIs                |
| **sso**          | Single Sign-On (OIDC, SAML 2.0)              | Enterprise apps            |
| **oidcProvider** | Build your own identity provider             | Identity platforms         |
| **genericOAuth** | Custom OAuth providers                       | Special OAuth integrations |
| **polar**        | Usage-based billing with Polar               | SaaS billing               |

For the complete list of plugins, see:

- [Official Plugins](https://www.better-auth.com/docs/concepts/plugins)
- [Community Plugins](https://www.better-auth.com/docs/plugins/community-plugins)

### Example: Organization Plugin

Multi-tenant support with teams and roles:

```typescript
import { organization } from 'better-auth/plugins';

const config = {
  betterAuth: {
    plugins: [
      organization({
        allowUserToCreateOrganization: true,
        creatorRole: 'owner',
        membershipLimit: 100,
        organizationLimit: 5,
        teams: {
          enabled: true,
          maximumTeams: 10,
        },
      }),
    ],
  },
};
```

### Example: Admin Plugin

User management and impersonation:

```typescript
import { admin } from 'better-auth/plugins';

const config = {
  betterAuth: {
    plugins: [
      admin({
        impersonationSessionDuration: 60 * 60,
        defaultRole: 'user',
        adminRole: 'admin',
      }),
    ],
  },
};
```

### Example: SSO Plugin

Enterprise Single Sign-On:

```typescript
import { sso } from 'better-auth/plugins';

const config = {
  betterAuth: {
    plugins: [
      sso({
        issuer: 'https://your-identity-provider.com',
        // ... OIDC/SAML configuration
      }),
    ],
  },
};
```

### Why This Hybrid Approach?

| Approach                         | Pros                                              | Cons                              |
| -------------------------------- | ------------------------------------------------- | --------------------------------- |
| **Built-in** (jwt, 2fa, passkey) | TypeScript types, IDE autocomplete, documentation | Package update needed for changes |
| **Dynamic** (plugins array)      | Any plugin works immediately, future-proof        | No typed config in IBetterAuth    |

**Best of both worlds:**

- Core auth plugins with great developer experience
- Full flexibility for specialized plugins
- No package updates needed for new Better-Auth plugins

## Boot-Time Behaviour

`CoreBetterAuthService.onModuleInit()` runs two steps against the database before the application
starts listening. Both are `protected`, so a subclass can override either — **an override of
`onModuleInit()` that does not call `super.onModuleInit()` skips both.**

### 1. `ensureIndices()` — performance

Idempotent indices on `session`, `users`, `account` and `verification`, including a TTL index that
expires unconsumed verification and password-reset documents. Failures are logged at `warn` and do
not block the boot: these help speed, not correctness.

### 2. The account issuer — correctness (depends on the INSTALLED better-auth)

better-auth 1.7.0–1.7.2 keyed accounts by `(issuer, accountId)`; 1.7.3 restored the 1.6 schema,
`(providerId, accountId)`. The boot runs ONE of two steps, decided by what is installed
(`core-better-auth-account-issuer.helper.ts`):

- **better-auth 1.7.3+ (11.41.8+ requires it): `dropLegacyAccountIssuerIndex()`.** Databases that ran
  1.7.0–1.7.2 (nest-server 11.37–11.41.7) carry a unique `(issuer, accountId)` index. With the field
  no longer written it refuses a second provider with the same account ID, so the boot drops it —
  recognised by shape, so a renamed collection or field is covered. Existing `issuer` values stay;
  they are inert. The backfill marker is deleted, so a rollback to a better-auth that needs the
  issuer runs the backfill again. Log line: `Dropped the unique index "…" on account(issuer,
  accountId)`. A failure is logged at `error` and the boot continues.
- **better-auth 1.7.0–1.7.2: `backfillAccountIssuers()`, described below.** Kept for a project that
  has not raised its better-auth pin yet.

From better-auth 1.7.0 to 1.7.2 an account is keyed by `(issuer, accountId)` and the sign-in route
filters on it verbatim. Rows written by better-auth 1.6 have no `issuer` field, so **every existing
password user would be locked out by the upgrade**, with a bare 401 and nothing in the log to
explain it. The backfill repairs those rows on the first boot after the upgrade.

| Property         | Behaviour                                                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope            | Credential accounts only. OAuth/SSO rows are reported, never rewritten — see below                                                                                                           |
| Idempotency      | Structural: only rows missing the field are selected                                                                                                                                         |
| Repeat cost      | A completion marker in `better-auth-backfills` short-circuits later boots to one `_id` lookup. Neither backfill query is indexable, so without it every boot would scan the whole collection |
| Schema overrides | Collection and field names are resolved from the running better-auth instance; a customised name is logged at `warn`                                                                         |
| Partial failure  | The write is unordered, so one bad row cannot shadow the rest. The marker is **not** written, and the next boot retries                                                                      |
| Failure          | Logged at `error`; the boot continues. A server that starts with a loud error beats one that will not start                                                                                  |

**Log lines to expect on the first boot after upgrading:**

| Line                                                           | Meaning                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Backfilled account.issuer on N credential account(s)`         | Success — those N users can sign in again                                                              |
| `Backfilled N/M credential accounts. X user(s) CANNOT sign in` | Partial. Usually a duplicate `(issuer, accountId)` pair from an earlier migration. Resolve and restart |
| `Could not backfill the account issuer: …`                     | The operation failed entirely. Affected users cannot sign in until it succeeds                         |
| `At least one non-credential account has no "issuer"`          | See below — act before the next social sign-in                                                         |
| `Backfilling the account issuer against a customised schema`   | You renamed the account model or issuer field                                                          |

**Why OAuth/SSO rows are not backfilled.** `local:credential` is a pure function of the provider id
and therefore derivable. An OAuth issuer is not — it is either the provider's real OIDC issuer or
the synthetic `local:oauth:<providerId>` fallback, decided per provider. Guessing would not fail
loudly: better-auth falls back to matching the user by the provider-asserted email and implicitly
links a **second** account row; if that email has changed, it creates a **new user** and orphans the
old account together with its provider tokens, which no unlink will ever remove. So those rows are
reported and the decision stays with the project. Set the issuer per provider **before** the first
social sign-in after the upgrade — see
[migration-guides/11.36.x-to-11.37.0.md](../../../../migration-guides/11.36.x-to-11.37.0.md) §4.

> **Do not add `issuer` to this package's own reads of the `account` collection**
> (`syncPasswordChangeToIam`, `migrateAccountToIam`, `getMigrationStatus`). They filter on
> `providerId` alone on purpose, so they keep working on rows the backfill has not reached yet —
> which matters most when the backfill has failed.

---

## Module Setup

See the [Project Integration Guide](#project-integration-guide-required-steps) at the top of this document for complete step-by-step instructions.

### Summary

Better-Auth is **enabled by default** but requires explicit module integration (`autoRegister: false` by default). This follows the same pattern as Legacy Auth, giving projects full control over customization.

**Required components:**

1. `BetterAuthModule` - Wraps CoreBetterAuthModule with custom resolver/controller
2. `BetterAuthResolver` - Extends CoreBetterAuthResolver for GraphQL operations
3. `BetterAuthController` - Extends CoreBetterAuthController for REST endpoints
4. `UserService` - Inject `CoreBetterAuthUserMapper` for bidirectional auth sync

### Simple: Auto-Registration

For simple projects without customization needs (not recommended for production):

```typescript
// In config.env.ts
const config = {
  betterAuth: {
    autoRegister: true, // Let CoreModule handle registration
  },
};

// In server.module.ts - no manual import needed
@Module({
  imports: [CoreModule.forRoot(environment)],
})
export class ServerModule {}
```

### Disable Better-Auth

To explicitly disable Better-Auth:

```typescript
const config = {
  betterAuth: false, // Simple boolean
  // or
  betterAuth: { enabled: false }, // Allows pre-configuration
};
```

## REST API Endpoints

When enabled, Better-Auth exposes the following endpoints at the configured `basePath` (default: `/iam`):

| Endpoint               | Method | Description                   |
| ---------------------- | ------ | ----------------------------- |
| `/iam/sign-up/email`   | POST   | Register new user             |
| `/iam/sign-in/email`   | POST   | Sign in with email/password   |
| `/iam/sign-out`        | GET    | Sign out (invalidate session) |
| `/iam/session`         | GET    | Get current session           |
| `/iam/token`           | GET    | Get fresh JWT token           |
| `/iam/forgot-password` | POST   | Request password reset        |
| `/iam/reset-password`  | POST   | Reset password with token     |
| `/iam/verify-email`    | POST   | Verify email address          |

### In the Swagger document (since 11.42.9)

`setupSwagger()` documents every route this module makes reachable under the base path, as the server
is configured:

- The routes `CoreBetterAuthController` handles itself (`sign-in/email`, `sign-up/email`, `sign-out`,
  `session`, `features`) come from the controller, as for any Nest controller.
- The routes Better-Auth serves itself — everything the configured plugins add (two-factor, passkey,
  sessions, password change, …) — come from Better-Auth's own OpenAPI generator
  (`CoreBetterAuthService.getOpenApiSchema()`, prepared at bootstrap). They are documented under the
  project's Better-Auth controller: its tags, its `operationTags`, operation ids
  `<Controller>_betterAuth_<betterAuthOperationId>`, schemas prefixed `BetterAuth` (`BetterAuthUser`).
- Only what can succeed is documented. `switchedOffBetterAuthPaths()` reads the nest-server switches
  (sign-in/sign-up under `emailAndPassword.enabled: false`, `sign-up/email` under `disableSignUp`, the
  reset routes under `passwordReset: false`); `unavailableBetterAuthOperations()` reads the LIVE
  instance at bootstrap — so `betterAuth.options` and project plugins count — and drops e.g. POST
  `/get-session` without `session.deferSessionRefresh`, social routes without a provider, two-factor OTP
  routes without `otpOptions.sendOTP`. Both apply to the controller's own routes as well.
- Security says what Better-Auth enforces, not what its generator writes (every route bearer-only): a
  route guarded by one of Better-Auth's session middlewares — or one of the three social-account routes
  that check the session in their handler (`HANDLER_SESSION_PATHS`) — carries the document's global
  requirement; every other route is public (`security: []`): sign-in, password reset, get-session, the
  two-factor verification steps of a sign-in. Routes of a plugin the module does not register itself
  (`admin()`, `organization()`, anything in `betterAuth.plugins`) always keep the global requirement:
  such a plugin may check the session in a middleware of its own, which cannot be recognised from outside.
- Under a global prefix or URI versioning the middleware does not forward Better-Auth's own routes, so
  they are not documented then (a warning says so).

Better-Auth exposes its generator only through its `openAPI()` plugin, so the module registers that plugin
itself (`disableDefaultReference: true`). Its own route, `/iam/open-api/generate-schema`, is not part of
the API: the plugin's endpoints are marked server-only, so Better-Auth never routes them (404, however the
path is spelled) and the module calls the generator in-process. A project that adds `openAPI()` to
`betterAuth.plugins` itself keeps those routes — then it is the project's decision.

### JWT Token Endpoint

The `/iam/token` endpoint returns a fresh JWT token for the current session. Use this when your JWT has expired but your session is still valid.

**Request:**

```bash
curl -X GET https://api.example.com/iam/token \
  -H "Cookie: better-auth.session_token=..."
```

**Response:**

```json
{
  "token": "eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCIsImtpZCI6Ii4uLiJ9..."
}
```

**A JWT is bound to the session it was issued from (11.52.0, claim `sid`).** The API refuses it (401) once that
session is signed out, revoked, expired or its user deleted: at once in the process that ended the session, within 10
seconds on other replicas. A JWT without `sid` (issued before 11.52.0) is refused. `POST /iam/sign-out` with a JWT ends
that JWT's own session. Turning two-factor authentication on or off replaces the session; where tokens are part of the
answer (`cookies: false`), it carries the JWT of the new session, and the client continues with that one. A service that
verifies JWTs itself through JWKS checks the signature only and does not see a sign-out.

**Use case:** Microservice authentication - pass the JWT to other services that verify tokens via JWKS (`/iam/jwks`) without database access.

### Social Login Endpoints

| Endpoint                  | Method | Description           |
| ------------------------- | ------ | --------------------- |
| `/iam/sign-in/social`     | POST   | Initiate social login |
| `/iam/callback/:provider` | GET    | OAuth callback        |

### Two-Factor Authentication Endpoints (Native Better Auth)

These endpoints are handled by Better Auth's native `twoFactor` plugin:

| Endpoint                                | Method | Description              |
| --------------------------------------- | ------ | ------------------------ |
| `/iam/two-factor/enable`                | POST   | Enable 2FA, get TOTP URI |
| `/iam/two-factor/disable`               | POST   | Disable 2FA              |
| `/iam/two-factor/verify-totp`           | POST   | Verify TOTP code         |
| `/iam/two-factor/generate-backup-codes` | POST   | Generate backup codes    |
| `/iam/two-factor/verify-backup-code`    | POST   | Verify backup code       |

### Passkey Endpoints (Native Better Auth)

These endpoints are handled by Better Auth's native `passkey` plugin:

| Endpoint                                     | Method | Description                         |
| -------------------------------------------- | ------ | ----------------------------------- |
| `/iam/passkey/generate-register-options`     | POST   | Get WebAuthn registration options   |
| `/iam/passkey/verify-registration`           | POST   | Verify and store passkey            |
| `/iam/passkey/generate-authenticate-options` | POST   | Get WebAuthn authentication options |
| `/iam/passkey/verify-authentication`         | POST   | Verify passkey authentication       |
| `/iam/passkey/list-user-passkeys`            | POST   | List user's passkeys                |
| `/iam/passkey/delete-passkey`                | POST   | Delete a passkey                    |
| `/iam/passkey/update-passkey`                | POST   | Update passkey name                 |

## GraphQL API

In addition to REST endpoints, Better-Auth provides GraphQL queries and mutations:

### Queries

| Query                       | Arguments | Return Type                      | Description                      |
| --------------------------- | --------- | -------------------------------- | -------------------------------- |
| `betterAuthEnabled`         | -         | `Boolean`                        | Check if Better-Auth is enabled  |
| `betterAuthFeatures`        | -         | `BetterAuthFeaturesModel`        | Get enabled features status      |
| `betterAuthSession`         | -         | `BetterAuthSessionModel`         | Get current session (auth req.)  |
| `betterAuthToken`           | -         | `String`                         | Get fresh JWT token (auth req.)  |
| `betterAuthListPasskeys`    | -         | `[BetterAuthPasskeyModel]`       | List user's passkeys (auth req.) |
| `betterAuthMigrationStatus` | -         | `BetterAuthMigrationStatusModel` | Migration status (admin only)    |

### Mutations

#### Authentication

| Mutation              | Arguments                                                | Return Type           | Description              |
| --------------------- | -------------------------------------------------------- | --------------------- | ------------------------ |
| `betterAuthSignIn`    | `email`, `password`                                      | `BetterAuthAuthModel` | Sign in with email/pass  |
| `betterAuthSignUp`    | `email`, `password`, `name?`, `termsAndPrivacyAccepted?` | `BetterAuthAuthModel` | Register new account     |
| `betterAuthSignOut`   | -                                                        | `Boolean`             | Sign out (requires auth) |
| `betterAuthVerify2FA` | `code`                                                   | `BetterAuthAuthModel` | Verify 2FA code          |

**Note (v11.13.0+):** `termsAndPrivacyAccepted` is required by default. Set `signUpChecks: false` to disable.

#### 2FA Management (requires authentication)

| Mutation                        | Arguments  | Return Type               | Description               |
| ------------------------------- | ---------- | ------------------------- | ------------------------- |
| `betterAuthEnable2FA`           | `password` | `BetterAuth2FASetupModel` | Enable 2FA, get TOTP URI  |
| `betterAuthDisable2FA`          | `password` | `Boolean`                 | Disable 2FA for user      |
| `betterAuthGenerateBackupCodes` | -          | `[String]`                | Generate new backup codes |

#### Passkey Management (requires authentication)

| Mutation                        | Arguments   | Return Type                       | Description            |
| ------------------------------- | ----------- | --------------------------------- | ---------------------- |
| `betterAuthGetPasskeyChallenge` | -           | `BetterAuthPasskeyChallengeModel` | Get WebAuthn challenge |
| `betterAuthDeletePasskey`       | `passkeyId` | `Boolean`                         | Delete a passkey       |

### Response Types

#### CoreBetterAuthAuthModel

```graphql
type CoreBetterAuthAuthModel {
  success: Boolean!
  requiresTwoFactor: Boolean
  token: String
  user: BetterAuthUserModel
  session: BetterAuthSessionInfoModel
  error: String
}
```

#### CoreBetterAuthFeaturesModel

```graphql
type CoreBetterAuthFeaturesModel {
  enabled: Boolean!
  jwt: Boolean!
  twoFactor: Boolean!
  passkey: Boolean!
  signUpEnabled: Boolean!
  socialProviders: [String!]!
}
```

#### CoreBetterAuth2FASetupModel

```graphql
type CoreBetterAuth2FASetupModel {
  success: Boolean!
  totpUri: String
  backupCodes: [String!]
  error: String
}
```

#### CoreBetterAuthPasskeyModel

```graphql
type CoreBetterAuthPasskeyModel {
  id: String!
  name: String
  credentialId: String!
  createdAt: DateTime!
}
```

#### CoreBetterAuthPasskeyChallengeModel

```graphql
type CoreBetterAuthPasskeyChallengeModel {
  success: Boolean!
  challenge: String
  error: String
}
```

### Example Usage

```graphql
# Check if Better-Auth is enabled
query {
  betterAuthEnabled
}

# Get available features
query {
  betterAuthFeatures {
    enabled
    jwt
    twoFactor
    passkey
    signUpEnabled
    socialProviders
  }
}

# Sign in
mutation {
  betterAuthSignIn(email: "user@example.com", password: "password123") {
    success
    requiresTwoFactor
    token
    user {
      id
      email
      name
      roles
    }
  }
}

# Sign up (v11.13.0+: termsAndPrivacyAccepted required by default)
mutation {
  betterAuthSignUp(
    email: "newuser@example.com"
    password: "securePassword123"
    name: "New User"
    termsAndPrivacyAccepted: true
  ) {
    success
    user {
      id
      email
    }
  }
}

# Verify 2FA (after sign-in with requiresTwoFactor: true)
mutation {
  betterAuthVerify2FA(code: "123456") {
    success
    token
    user {
      id
      email
    }
  }
}

# Enable 2FA (requires authentication)
mutation {
  betterAuthEnable2FA(password: "yourPassword") {
    success
    totpUri
    backupCodes
    error
  }
}

# Disable 2FA
mutation {
  betterAuthDisable2FA(password: "yourPassword")
}

# Generate new backup codes
mutation {
  betterAuthGenerateBackupCodes
}

# List passkeys
query {
  betterAuthListPasskeys {
    id
    name
    credentialId
    createdAt
  }
}

# Get passkey registration challenge (for WebAuthn)
mutation {
  betterAuthGetPasskeyChallenge {
    success
    challenge
    error
  }
}

# Delete a passkey
mutation {
  betterAuthDeletePasskey(passkeyId: "passkey-id-here")
}
```

## Using CoreBetterAuthService

Inject `CoreBetterAuthService` to access Better-Auth functionality:

```typescript
import { CoreBetterAuthService } from '@lenne.tech/nest-server';

@Injectable()
export class MyService {
  constructor(private readonly betterAuthService: CoreBetterAuthService) {}

  async checkUser(req: Request) {
    // Check if Better-Auth is enabled
    if (!this.betterAuthService.isEnabled()) {
      return null;
    }

    // Get current session
    const { session, user } = await this.betterAuthService.getSession(req);

    if (session) {
      console.log('User:', user.email);
      console.log('Session expires:', session.expiresAt);

      // Check if session is expiring soon
      if (this.betterAuthService.isSessionExpiringSoon(session)) {
        console.log('Session expiring soon!');
      }

      // Get remaining time
      const remaining = this.betterAuthService.getSessionTimeRemaining(session);
      console.log(`Session valid for ${remaining} seconds`);
    }

    return user;
  }

  async logout(sessionToken: string) {
    const success = await this.betterAuthService.revokeSession(sessionToken);
    return success;
  }
}
```

### Available Methods

| Method                               | Description                                |
| ------------------------------------ | ------------------------------------------ |
| `isEnabled()`                        | Check if Better-Auth is enabled            |
| `getInstance()`                      | Get the Better-Auth instance               |
| `getApi()`                           | Get the Better-Auth API                    |
| `getConfig()`                        | Get the current configuration              |
| `isJwtEnabled()`                     | Check if JWT plugin is enabled             |
| `isTwoFactorEnabled()`               | Check if 2FA is enabled                    |
| `isPasskeyEnabled()`                 | Check if Passkey is enabled                |
| `isSignUpEnabled()`                  | Check if sign-up is enabled                |
| `getEnabledSocialProviders()`        | Get list of enabled social providers       |
| `getBasePath()`                      | Get the base path for endpoints            |
| `getBaseUrl()`                       | Get the base URL                           |
| `getCookieDomain()`                  | Get resolved cross-subdomain cookie domain |
| `usesSecureCookies()`                | Whether Better-Auth's cookies carry Secure |
| `getSession(req)`                    | Get current session from request           |
| `revokeSession(token)`               | Revoke a session (logout)                  |
| `isSessionExpiringSoon(session, t?)` | Check if session is expiring soon          |
| `getSessionTimeRemaining(session)`   | Get remaining session time in seconds      |

## Security Integration

Better-Auth users are automatically integrated with the existing security system:

### Role-Based Access Control

Better-Auth users work seamlessly with `@Roles()` decorators:

```typescript
@Roles(RoleEnum.ADMIN)
@Query(() => [User])
async findAllUsers() {
  // Only accessible by users with ADMIN role
}
```

### Special Roles

| Role         | Description                           |
| ------------ | ------------------------------------- |
| `S_EVERYONE` | Accessible by everyone (no auth req.) |
| `S_USER`     | Any authenticated user                |
| `S_VERIFIED` | Users with verified email             |
| `S_NO_ONE`   | Never accessible                      |

### How It Works

1. `CoreBetterAuthMiddleware` validates the session on each request
2. `CoreBetterAuthUserMapper` maps the session user to a user with `hasRole()` capability
3. The mapped user is set to `req.user` for use with guards and decorators
4. `RolesGuard` and `@Restricted()` work as expected

## User Mapping

The `CoreBetterAuthUserMapper` handles the conversion between Better-Auth sessions and application users:

```typescript
import { CoreBetterAuthUserMapper } from '@lenne.tech/nest-server';

@Injectable()
export class MyService {
  constructor(private readonly userMapper: CoreBetterAuthUserMapper) {}

  async mapUser(sessionUser: BetterAuthSessionUser) {
    // Maps session user to application user with roles
    const user = await this.userMapper.mapSessionUser(sessionUser);

    if (user) {
      // Check roles
      user.hasRole(RoleEnum.ADMIN); // true/false
      user.hasRole([RoleEnum.ADMIN, 'editor']); // true if any match
    }
  }

  async linkUser(sessionUser: BetterAuthSessionUser) {
    // Links Better-Auth user with application database
    const dbUser = await this.userMapper.linkOrCreateUser(sessionUser);
    // Creates new user or links existing one via iamId
  }
}
```

### Mapped User Properties

| Property                      | Type     | Description                                           |
| ----------------------------- | -------- | ----------------------------------------------------- |
| `id`                          | string   | User ID (from database or Better-Auth ID as fallback) |
| `iamId`                       | string   | IAM provider user ID (e.g., Better-Auth)              |
| `email`                       | string   | User email                                            |
| `name`                        | string   | User display name                                     |
| `roles`                       | string[] | User roles from database                              |
| `verified`                    | boolean  | Whether user is verified                              |
| `emailVerified`               | boolean  | Better-Auth email verification status                 |
| `hasRole(roles)`              | function | Check if user has any of the specified roles          |
| `_authenticatedViaBetterAuth` | true     | Marker for Better-Auth authenticated users            |

## CoreModule.forRoot() Signatures

Two signatures are available for different use cases:

### IAM-Only Signature (Recommended for New Projects)

```typescript
// server.module.ts
@Module({
  imports: [
    CoreModule.forRoot(envConfig),
    BetterAuthModule.forRoot({
      config: envConfig.betterAuth,
      fallbackSecrets: [envConfig.jwt?.secret],
    }),
  ],
})
export class ServerModule {}
```

**Features:**

- Simplified setup - no Legacy Auth overhead
- GraphQL Subscription authentication via BetterAuth sessions
- BetterAuthModule is auto-registered when using this signature

**Requirements:**

- Create BetterAuthModule, Resolver, and Controller in your project
- Inject BetterAuthUserMapper in UserService
- Set `auth.legacyEndpoints.enabled: false` in config

### Legacy + IAM Signature (For Existing Projects)

```typescript
// server.module.ts
@Module({
  imports: [
    CoreModule.forRoot(AuthService, AuthModule.forRoot(envConfig.jwt), envConfig),
    BetterAuthModule.forRoot({
      config: envConfig.betterAuth,
      fallbackSecrets: [envConfig.jwt?.secret],
    }),
  ],
})
export class ServerModule {}
```

> **@deprecated** This 3-parameter signature is deprecated for new projects.
> Use the single-parameter signature for new projects.

**Features:**

- Both Legacy Auth and BetterAuth run in parallel
- Bidirectional password synchronization
- Gradual user migration to IAM

---

## Customization

BetterAuth supports extensive customization through inheritance and configuration.

**See [CUSTOMIZATION.md](./CUSTOMIZATION.md) for the complete customization guide, including:**

- **Module Registration Patterns** - Three ways to register BetterAuth (Zero-Config, Config-based, Separate Module)
- **Customizing Controller** - Override REST endpoints, add new endpoints
- **Customizing Resolver** - Override GraphQL mutations/queries (with critical decorator requirements)
- **Customizing Services** - Extend `CoreBetterAuthService`, `CoreBetterAuthEmailVerificationService`
- **Email Template Customization** - Override templates, use Brevo, localization

### Quick Reference: Registration Patterns

| Pattern             | Use When                           | Configuration                          |
| ------------------- | ---------------------------------- | -------------------------------------- |
| **Zero-Config**     | No customization                   | `CoreModule.forRoot(envConfig)`        |
| **Config-based**    | Custom Controller/Resolver         | `betterAuth: { controller, resolver }` |
| **Separate Module** | Full control, additional providers | `betterAuth: { autoRegister: false }`  |

---

## Migration Roadmap (Legacy Auth → BetterAuth)

Better-Auth is designed as the successor to Legacy Auth. This section describes the migration path.

### Scenario Overview

| Scenario           | Signature   | Description                           |
| ------------------ | ----------- | ------------------------------------- |
| **1. Legacy Only** | 3-parameter | Existing projects, no IAM integration |
| **2. Migration**   | 3-parameter | Legacy + IAM parallel operation       |
| **3. IAM Only**    | 1-parameter | New projects, BetterAuth only         |

### Migration Steps (Scenario 2)

1. **Enable BetterAuth**
   - Follow the [Project Integration Guide](#project-integration-guide-required-steps)
   - Both systems run in parallel

2. **Monitor Migration Progress**

   ```graphql
   query {
     betterAuthMigrationStatus {
       totalUsers
       fullyMigratedUsers
       pendingMigrationUsers
       migrationPercentage
       canDisableLegacyAuth
     }
   }
   ```

   Users migrate automatically when signing in via BetterAuth (IAM).

3. **Disable Legacy Endpoints** (when `canDisableLegacyAuth: true`)

   ```typescript
   // config.env.ts
   auth: {
     legacyEndpoints: {
       enabled: false; // Disables signIn, signUp, logout, refreshToken
     }
   }
   ```

4. **Switch to IAM-Only Signature** (optional)

   ```typescript
   // Before (deprecated)
   CoreModule.forRoot(AuthService, AuthModule.forRoot(envConfig.jwt), envConfig);

   // After (recommended)
   CoreModule.forRoot(envConfig);
   ```

### Why No Automatic Migration Script?

| System      | Password Hash Algorithm    |
| ----------- | -------------------------- |
| Legacy Auth | `bcrypt(sha256(password))` |
| BetterAuth  | `scrypt(sha256(password))` |

These are **one-way hashes** - there's no way to convert between them without the plain password.
Users must sign in at least once via BetterAuth to create a compatible hash.

### Detailed Documentation

See `.claude/rules/module-deprecation.md` for complete migration documentation.

---

## Parallel Operation with Legacy Auth

Better-Auth runs **parallel to Legacy JWT authentication** without conflicts. Both systems are fully compatible because they share the same users collection.

### How It Works

```typescript
// Legacy Auth - continues to work as before
const legacyToken = await authService.signIn({ email, password });

// Better-Auth - works with the same users
// POST /iam/sign-in { email, password }

// Both share the same users collection and bcrypt passwords
```

### Key Points

1. **Shared Users Collection**: Both systems use the same `users` MongoDB collection
2. **bcrypt Compatibility**: Both systems use bcrypt - passwords work with either system
3. **User Linking**: When a user logs in via Better-Auth, `iamId` is set to link them
4. **Role Preservation**: User roles work with both systems

### Compatibility Matrix

| Scenario                        | Result                           |
| ------------------------------- | -------------------------------- |
| Legacy user → Legacy login      | Works                            |
| Legacy user → Better-Auth login | Works (bcrypt compatible)        |
| Better-Auth user → Better-Auth  | Works                            |
| Better-Auth user → Legacy login | Works (password field preserved) |
| Social-only user → Legacy login | Fails (no password field)        |

### User Database Fields

| Field      | Purpose                                               |
| ---------- | ----------------------------------------------------- |
| `password` | Password hash (bcrypt) - used by both systems         |
| `iamId`    | IAM provider user ID (set on first Better-Auth login) |

**No migration is required** - users can authenticate with either system immediately.

## Bidirectional Password Synchronization

### Overview

When both Legacy Auth and BetterAuth (IAM) are active, passwords are automatically synchronized between the systems. This ensures users can sign in via either system after any password change or reset.

### How Password Sync Works

| Scenario                        | Source | Target | Auto-Synced?            |
| ------------------------------- | ------ | ------ | ----------------------- |
| Sign up via BetterAuth          | IAM    | Legacy | ✅ Yes                  |
| Sign up via Legacy Auth         | Legacy | IAM    | ⚠️ On first IAM sign-in |
| Password reset via Legacy       | Legacy | IAM    | ✅ Yes                  |
| Password reset via BetterAuth   | IAM    | Legacy | ✅ Yes (since 11.38.0)  |
| Password change via user update | Legacy | IAM    | ✅ Yes                  |

#### IAM Password Reset → Legacy Sync

**Automatic since 11.38.0. No configuration, and nothing to implement.**

This used to be the one direction the framework could not cover, on the reasoning that the
plain password is gone once BetterAuth has hashed it with scrypt. That is true of the hash,
but the password is still in the request — and the two halves needed to mirror it are simply
known in two different places:

| half                     | known by                                                                 |
| ------------------------ | ------------------------------------------------------------------------ |
| the new password         | `CoreBetterAuthApiMiddleware`, which sees the request body               |
| which user it belongs to | `emailAndPassword.onPasswordReset`, which BetterAuth calls with the user |

The middleware normalizes the password on the native reset routes and puts it on an
`AsyncLocalStorage` context scoped to exactly that handler call
(`core-better-auth-password-reset.registry.ts`); the `onPasswordReset` hook reads it there and
calls `syncPasswordToLegacy()`. The mirror therefore covers **every** native reset route —
token, email-OTP and phone-number — and writes the same value BetterAuth just hashed, so the
two stores cannot drift.

Failure is non-fatal by design: the hook is wrapped, and a failed mirror is logged rather than
turned into a failed reset. The IAM credential is already written at that point, and telling a
user their reset did not work when it half did is the worse outcome.

> **Why this matters beyond convenience.** Before 11.38.0 a reset performed _because a password
> leaked_ left that password valid on the legacy path. Two stores that disagree about a
> credential is not an inconvenience — it is the old password still working somewhere.

### Automatic Sync (No Configuration Required)

The following sync operations happen automatically when `CoreBetterAuthUserMapper` is injected in `UserService`:

#### 1. IAM Sign-Up → Legacy

When a user signs up via BetterAuth (`/iam/sign-up/email`), the password is hashed with bcrypt and stored in `users.password`, enabling Legacy Auth sign-in.

#### 2. Legacy Password Reset → IAM

When a user resets their password via `CoreUserService.resetPassword()`, the new password is synced to the BetterAuth `account` collection (if the user has a credential account).

#### 3. Legacy Password Update → IAM

When a user changes their password via `UserService.update()`, the new password is synced to BetterAuth (if the user has a credential account).

#### 4. Legacy → IAM Migration (On First Sign-In)

When a legacy user signs in via BetterAuth for the first time, their account is migrated:

- Their `iamId` is set
- A credential account is created in the `account` collection with the scrypt hash

### BetterAuth Password Reset Configuration

BetterAuth provides native password reset via `/iam/request-password-reset` and
`/iam/reset-password`. It is **enabled automatically** — `CoreBetterAuthModule`
injects a `sendResetPassword` hook that delegates to
`CoreBetterAuthEmailVerificationService.sendPasswordResetEmail()`. Nothing needs
to be configured for the flow to work; without that hook Better-Auth answers
`RESET_PASSWORD_DISABLED`.

> **This is a live, unauthenticated endpoint on every deployment.** Anyone can
> POST any address to it and cause a mail to be sent and a token to be minted.
> Before you ship, check the two bounds below (rate limit + cooldown), or turn
> the flow off if your reset policy is support-mediated or SSO-primary:
>
> ```typescript
> betterAuth: {
>   emailAndPassword: { passwordReset: false },  // route answers RESET_PASSWORD_DISABLED again
> },
> ```

#### Rate limiting (check this)

Two independent bounds, on different axes:

| Bound                                                       | Axis              | Default                   |
| ----------------------------------------------------------- | ----------------- | ------------------------- |
| `betterAuth.rateLimit` (route middleware)                   | IP                | **off unless configured** |
| Mailer cooldown (`emailVerification.resendCooldownSeconds`) | recipient address | 60 s                      |

The recipient-axis cooldown is what stops an attacker rotating IPs to mail-bomb
one victim; the IP-axis limiter is what stops one caller hammering the route.
`/request-password-reset` is listed in `strictEndpoints`, so it receives the
halved limit when the limiter is on. Providing a `rateLimit` object at all —
even `{}` — enables it:

```typescript
betterAuth: {
  rateLimit: { max: 10, windowSeconds: 60 },
},
```

#### Branding the mail

Drop your own template into the project template directory — it wins over the
nest-server default via the usual project-first, locale-aware lookup:

```
src/assets/templates/password-reset-de.ejs   # or -en, or plain password-reset.ejs
```

| Variable  | Always passed | Notes                                                                                                                                                                                                                                                      |
| --------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | yes           | `user.name`, falling back to the local part of the address                                                                                                                                                                                                 |
| `link`    | yes           | the ready-made reset URL                                                                                                                                                                                                                                   |
| `appName` | yes           | derived from `package.json` `name`                                                                                                                                                                                                                         |
| `logoSrc` | **no**        | optional. The shipped templates render an `<img>` when it is present and the app name as text otherwise. Nothing in the framework supplies it — pass it from a subclass that overrides `sendPasswordResetEmail()`, or reference it from your own template. |

> **Keep the un-suffixed `password-reset.ejs` renderable from `{ link, name }` alone.**
> The legacy `POST /users/password/reset-request` flow (`UserService.sendPasswordResetMail()`)
> resolves that exact name and passes nothing else, so a template that
> references `appName` unguarded turns legacy password recovery into an HTTP 500.
> The framework's own shipped templates guard it; `tests/unit/email-templates.spec.ts`
> pins the contract.

For Brevo, set a **reset-specific** template id (never reuse `brevoTemplateId` —
that is the verification mail, and the user would be told to confirm their
address instead of resetting their password):

```typescript
// config.env.ts
betterAuth: {
  emailVerification: {
    passwordResetBrevoTemplateId: 42,
  },
},
```

A Brevo send that reports failure by resolving to `null` falls through to SMTP
rather than returning, so an outage does not leave a locked-out user with no
mail at all.

To replace the sending logic entirely, override `sendPasswordResetEmail()` in a
subclass of `CoreBetterAuthEmailVerificationService`, exactly as with
`sendVerificationEmail()`.

#### Why not `betterAuth.options.emailAndPassword`

You _can_ set `sendResetPassword` there, and it will win — `options` is merged
last. That is precisely why it is the wrong place:

- **Your callback replaces the framework hook entirely.** The mail no longer
  goes through `sendPasswordResetEmail()` or the templates above, and it loses
  the fire-and-forget wrapper that keeps the response time from revealing
  whether the address exists.
- **The block you are writing into carries the password hashing.** It holds
  `password: { hash: nativeScryptHash, verify: nativeScryptVerify }` — the
  hashing every stored credential was created with. Since 11.36.1 the merge
  protects `password` key-by-key, so an unrelated key can no longer drop it, but
  staying out of that block is still the safer habit.

Use the hook, the template, and `passwordReset: false` to opt out.

#### Password Reset Flow (BetterAuth)

1. User requests reset: `POST /iam/request-password-reset` with `{ email }` and
   an optional `redirectTo`. `redirectTo` is validated against
   `trustedOrigins` — a value outside it is rejected. Do not put a wildcard in
   `trustedOrigins`: the reset redirect carries the token, so any origin the
   wildcard admits can collect a live one.
2. BetterAuth generates a token (valid 1 h by default,
   `resetPasswordTokenExpiresIn`) and calls the built-in `sendResetPassword`
   hook, which delegates to `sendPasswordResetEmail()`
3. User clicks link in email → navigates to reset page
4. Frontend submits: `POST /iam/reset-password` with `{ token, newPassword }`
5. BetterAuth updates password in `account` collection
6. Password is automatically synced to Legacy Auth (`users.password`)

### Password Hashing Algorithms

| System           | Algorithm                | Format                    |
| ---------------- | ------------------------ | ------------------------- |
| Legacy Auth      | bcrypt(sha256(password)) | `$2b$10$...` (60 chars)   |
| BetterAuth (IAM) | scrypt                   | `salt:hash` (hex encoded) |

**Important:** These hashes are NOT interchangeable. Password sync requires re-hashing the plain password with the target algorithm.

### Email Change Synchronization

Email changes are also synchronized bidirectionally:

| Scenario                                          | Effect                                    |
| ------------------------------------------------- | ----------------------------------------- |
| Email changed via Legacy (`UserService.update()`) | IAM sessions invalidated (forces re-auth) |
| Email changed via IAM                             | Legacy refresh tokens cleared             |

### User Deletion Cleanup

When a user is deleted:

| Via                             | Effect                                   |
| ------------------------------- | ---------------------------------------- |
| Legacy (`UserService.delete()`) | IAM accounts and sessions are cleaned up |
| IAM                             | Legacy user record is removed            |

### Troubleshooting Password Sync

#### Password not syncing to IAM

1. Verify `CoreBetterAuthUserMapper` is injected in `UserService`:

   ```typescript
   constructor(
     @Optional() private readonly betterAuthUserMapper?: CoreBetterAuthUserMapper,
   ) {
     super(..., { betterAuthUserMapper });
   }
   ```

2. Check if user has an IAM credential account:

   ```javascript
   // MongoDB query
   db.account.findOne({ userId: ObjectId('...'), providerId: 'credential' });
   ```

   On better-auth 1.7.3 and later (nest-server requires 1.7.16 or later) that query is the whole
   check: rows carry no `issuer`, and an `issuer` filter finds nothing for every user — that is
   expected, not the cause of a 401. Do not write `issuer` fields by hand.

   Only on better-auth 1.7.0–1.7.2 (see [Boot-Time Behaviour](#boot-time-behaviour)) must the row ALSO
   carry `issuer: 'local:credential'`. There a row matching only `providerId` is not usable — those
   versions key accounts by `(issuer, accountId)` and will not find it, so sign-in answers 401 while
   the query above reports that the account exists:

   ```javascript
   // better-auth 1.7.0–1.7.2 only
   db.account.findOne({ issuer: 'local:credential', providerId: 'credential', userId: ObjectId('...') });
   ```

3. Check server logs for sync warnings:
   ```
   [CoreUserService] Failed to sync password to IAM...
   ```

#### Password reset email not sending

1. Configure `sendResetPassword` callback in `betterAuth.options`
2. Check that your email service is working
3. Verify the callback receives `user`, `url`, and `token` parameters

#### Legacy user can't sign in via IAM

The user needs to sign in via Legacy Auth first with their password. This triggers the automatic migration on first IAM sign-in attempt.

Alternatively, use `CoreBetterAuthUserMapper.migrateAccountToIam()` to migrate the user programmatically:

```typescript
await betterAuthUserMapper.migrateAccountToIam(email, plainPassword);
```

### Custom Password Reset with Sync

**Retired in 11.38.0 — do not build this.** This section used to carry a custom
`reset-password-sync` controller endpoint, because the framework could not mirror an IAM reset
into the legacy store. It now does, automatically, for every native reset route (see
[IAM Password Reset → Legacy Sync](#iam-password-reset--legacy-sync)).

Re-implementing it is now actively harmful: the middleware has already normalized the body, so
a hand-rolled endpoint that calls `normalizePasswordForIam()` again would hash an
already-hashed value and store a credential nothing can verify. If you carry such an override
from an earlier version, remove it — the framework mirror runs either way, and the second write
is what breaks.

**Alternative: Use Legacy Password Reset**

The simpler approach is to use the Legacy Auth password reset flow, which automatically syncs to IAM:

```typescript
// Frontend points to Legacy Auth password reset
const passwordResetUrl = config.email.passwordResetLink;
// e.g., 'http://localhost:4200/user/password-reset'

// User submits new password via Legacy Auth
// → CoreUserService.resetPassword() is called
// → Automatically syncs to IAM via syncPasswordChangeToIam()
```

This is the recommended approach for projects in migration phase where both auth systems are active.

## Testing

The module provides a `reset()` method for testing:

```typescript
import { CoreBetterAuthModule } from '@lenne.tech/nest-server';

describe('My Tests', () => {
  beforeEach(() => {
    // Reset static state between tests
    CoreBetterAuthModule.reset();
  });

  afterAll(() => {
    CoreBetterAuthModule.reset();
  });
});
```

## Architecture: Why Custom Controllers?

See **[ARCHITECTURE.md](./ARCHITECTURE.md)** for detailed documentation on why custom controllers are necessary for the hybrid auth system.

---

## Troubleshooting

### Better-Auth endpoints return 404

- Ensure `betterAuth.enabled` is NOT explicitly set to `false`
- Check that a valid secret is available
- Verify MongoDB connection is established
- Check logs for initialization errors during startup

### Session not being set on requests

- Check that `BetterAuthMiddleware` is being applied (automatic with module)
- Verify cookies are being sent with requests
- Check browser developer tools for session cookies

### Social login not working

- Verify `clientId` and `clientSecret` are correct
- Check that redirect URLs are configured in provider settings
- Ensure `trustedOrigins` includes your application URL

### 2FA/Passkey not working

- Ensure the respective plugin is enabled in configuration
- For Passkey, verify `rpId` matches your domain
- Check browser console for WebAuthn errors

## Rate Limiting

The Better-Auth module includes built-in rate limiting to protect against brute-force attacks.

### Configuration

```typescript
const config = {
  betterAuth: {
    rateLimit: {
      enabled: true,
      max: 10,
      windowSeconds: 60,
      message: 'Too many requests, please try again later.',
      strictEndpoints: ['/sign-in', '/sign-up', '/forgot-password', '/reset-password'],
      skipEndpoints: ['/session', '/callback', '/features'],
    },
  },
};
```

### Configuration Options

| Option            | Type     | Default                  | Description                          |
| ----------------- | -------- | ------------------------ | ------------------------------------ |
| `enabled`         | boolean  | `false`                  | Enable/disable rate limiting         |
| `max`             | number   | `10`                     | Maximum requests per time window     |
| `windowSeconds`   | number   | `60`                     | Time window in seconds               |
| `message`         | string   | `'Too many requests...'` | Error message when limit exceeded    |
| `strictEndpoints` | string[] | See below                | Endpoints with half the normal limit |
| `skipEndpoints`   | string[] | See below                | Endpoints that skip rate limiting    |

### Default Strict Endpoints

Strict endpoints receive half the configured `max` limit to provide extra protection:

- `/sign-in` - Login attempts
- `/sign-up` - Registration attempts
- `/forgot-password` - Password reset requests
- `/reset-password` - Password reset submissions

### Default Skip Endpoints

These endpoints bypass rate limiting entirely:

- `/session` - Session checks (frequent client-side calls)
- `/callback` - OAuth callbacks
- `/features` - Feature flags (anonymous and read-only; a frontend that renders on the server asks it once per page,
  always from the same address; since 11.46.14)

A `skipEndpoints` list in the configuration replaces these defaults, so keep the ones you need in it.

Entries match whole path segments of the path the request is served under (dot segments resolved, case-insensitive, as Express routes): `/sign-in` covers
`/sign-in/email`, `/session` does not cover `/sessions-export`. A request whose path under the base path carries a
`.` or `..` segment (also `%2e`-encoded), a backslash, an encoded `/` or `\`, or a `#` is refused with 400
(`#LTNS_0305: Invalid request path`) before the limiter runs — no route needs such a path, and the limiter and
Better-Auth would otherwise read it as two different routes.

### Response Headers

When rate limiting is enabled, the following headers are added to responses:

| Header                  | Description                             |
| ----------------------- | --------------------------------------- |
| `X-RateLimit-Limit`     | Maximum requests allowed in the window  |
| `X-RateLimit-Remaining` | Remaining requests in current window    |
| `X-RateLimit-Reset`     | Seconds until the rate limit resets     |
| `Retry-After`           | (429 only) Seconds to wait before retry |

### Rate Limit Exceeded Response

When the rate limit is exceeded, a `429 Too Many Requests` response is returned:

```json
{
  "statusCode": 429,
  "error": "Too Many Requests",
  "message": "Too many requests, please try again later.",
  "retryAfter": 45
}
```

### Better-Auth's own rate limit and the client IP

Independently of `betterAuth.rateLimit`, Better-Auth runs its own rate limit on every request its handler serves (in
nest-server: everything the API middleware forwards, such as `get-session`, two-factor, passkey, password reset and
social sign-in, plus the second-factor branch of `POST /iam/sign-in/email`). It is on by default when
`NODE_ENV=production`: 3 requests per 10 s on sign-in, two-factor, change-password and change-email routes, 3 per 60 s
on password-reset and verification mails, 100 per 10 s elsewhere, per client IP and path.

Better-Auth takes that client IP from `X-Forwarded-For`, and only when the header holds exactly one address. Behind a
proxy that appends to the header, and for requests that reach the API without one (server-side rendering over an
internal URL), every client shares ONE counter per path (`no-trusted-ip|<path>`), and Better-Auth logs "Rate limiting
could not determine a client IP". Since 11.46.14:

- With `trustProxy` configured (any value, `false` included), or `trust proxy` set in `main.ts`, every request
  nest-server hands to Better-Auth's handler carries `X-Forwarded-For: <request.ip>`. Better-Auth then counts the same
  client as the framework's own limiters, and a header the client wrote itself no longer picks its counter. The value
  has to match the deployment: `false` or a subnet list that misses the reverse proxy makes `request.ip` the proxy's
  address, and every user shares its counter, where the proxy's own one-address header counted them apart before
  11.46.14. A value that does not fit is reported once in the log (context `TrustProxy`): a request from a public
  address without `X-Forwarded-For` although the connecting address is trusted (reachable without a proxy, so a client
  picks its own counter: set `false`), and a private `request.ip` with untrusted entries before it (a proxy or load
  balancer nobody trusts, so every client shares one counter).
- With neither, a deployment refuses to start while Better-Auth's limit is on (11.53.0). In `local`, `ci` and `e2e` the
  header passes as it arrived, and the boot logs a warning.
- A project's own `betterAuth.options.advanced.ipAddress.ipAddressHeaders` naming another header, and
  `disableIpTracking`, still decide. Its `trustedProxies` apply only while neither `trustProxy` nor `trust proxy` is set.
- A project controller that calls Better-Auth's handler with a request it builds itself uses
  `applyBetterAuthClientIp(headers, req)` for the same result.

### Using CoreBetterAuthRateLimiter Programmatically

```typescript
import { CoreBetterAuthRateLimiter } from '@lenne.tech/nest-server';

@Injectable()
export class MyService {
  constructor(private readonly rateLimiter: CoreBetterAuthRateLimiter) {}

  checkCustomLimit(ip: string) {
    // Check rate limit for custom endpoint
    const result = this.rateLimiter.check(ip, '/custom-endpoint');

    if (!result.allowed) {
      console.log(`Rate limit exceeded. Retry in ${result.resetIn} seconds`);
    }
  }

  resetUserLimit(ip: string) {
    // Reset rate limit for specific IP (e.g., after successful captcha)
    this.rateLimiter.reset(ip);
  }

  getStats() {
    // Get rate limiter statistics
    return this.rateLimiter.getStats();
  }
}
```

### Production Recommendations

For production environments, consider:

1. **Enable rate limiting** - Always enable in production
2. **Lower limits** - Use stricter limits (e.g., `max: 5`) for production
3. **Environment variables** - Configure via environment:

```typescript
const config = {
  rateLimit: {
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    max: parseInt(process.env.RATE_LIMIT_MAX || '10', 10),
    windowSeconds: parseInt(process.env.RATE_LIMIT_WINDOW_SECONDS || '60', 10),
  },
};
```

4. **Monitor rate limit events** - The service logs warnings when limits are exceeded
5. **Consider Redis** - For multi-instance deployments, implement Redis-based rate limiting

## Extending Better-Auth (Custom Resolver)

See the [Project Integration Guide](#project-integration-guide-required-steps) for complete setup instructions. This section covers additional customization options.

### Adding Custom Logic

Override any method to add custom behavior (e.g., sending welcome emails, analytics):

```typescript
// In your BetterAuthResolver (see Step 2 in Integration Guide)

@Mutation(() => CoreBetterAuthAuthModel, { description: 'Sign up via Better-Auth (email/password)' })
@Roles(RoleEnum.S_EVERYONE)
override async betterAuthSignUp(
  @Args('email') email: string,
  @Args('password') password: string,
  @Args('name', { nullable: true }) name?: string,
): Promise<CoreBetterAuthAuthModel> {
  // Call original implementation
  const result = await super.betterAuthSignUp(email, password, name);

  // Add custom logic after successful sign-up
  if (result.success && result.user) {
    await this.emailService.sendWelcomeEmail(result.user.email, result.user.name);
    await this.analyticsService.trackSignUp(result.user.id);
  }

  return result;
}
```

### Available Override Methods

All methods in `CoreBetterAuthResolver` can be overridden:

| Method                                     | Description                     |
| ------------------------------------------ | ------------------------------- |
| `betterAuthSignIn(email, password, ctx)`   | Sign in with email/password     |
| `betterAuthSignUp(email, password, name?)` | Register new user               |
| `betterAuthSignOut(ctx)`                   | Sign out current session        |
| `betterAuthVerify2FA(code, ctx)`           | Verify 2FA code                 |
| `betterAuthEnable2FA(password, ctx)`       | Enable 2FA for user             |
| `betterAuthDisable2FA(password, ctx)`      | Disable 2FA for user            |
| `betterAuthGenerateBackupCodes(ctx)`       | Generate new backup codes       |
| `betterAuthGetPasskeyChallenge(ctx)`       | Get WebAuthn challenge          |
| `betterAuthListPasskeys(ctx)`              | List user's passkeys            |
| `betterAuthDeletePasskey(passkeyId, ctx)`  | Delete a passkey                |
| `betterAuthSession(ctx)`                   | Get current session             |
| `betterAuthEnabled()`                      | Check if Better-Auth is enabled |
| `betterAuthFeatures()`                     | Get enabled features            |

### Helper Methods (Protected)

These protected methods are available for use in your custom resolver:

```typescript
// Check if Better-Auth is enabled (throws if not)
this.ensureEnabled();

// Check if sign-up is enabled (throws if not) - delegated to service
this.betterAuthService.ensureSignUpEnabled();

// Convert Express headers to Web API Headers
const headers = this.convertHeaders(ctx.req.headers);

// Map session info
const sessionInfo = this.mapSessionInfo(response.session);

// Map user to model
const userModel = this.mapToUserModel(mappedUser);
```

---

## Client-Side Integration

For frontend integration with Better-Auth, see the **[Integration Checklist](./INTEGRATION-CHECKLIST.md#client-side-configuration)** which includes:

- Complete auth-client configuration with password hashing
- 2FA login flow handling (`twoFactorRedirect`)
- Passkey authentication with `validateSession()` fallback
- Passkey registration and management

### Quick Reference

| Feature            | Client Method                       | Server Endpoint                           |
| ------------------ | ----------------------------------- | ----------------------------------------- |
| Email Sign-In      | `authClient.signIn.email()`         | `POST /iam/sign-in/email`                 |
| Passkey Sign-In    | `authClient.signIn.passkey()`       | `POST /iam/passkey/verify-authentication` |
| 2FA Verify         | `authClient.twoFactor.verifyTotp()` | `POST /iam/two-factor/verify-totp`        |
| Session Validation | `authClient.$fetch('/session')`     | `GET /iam/session`                        |

### Key Points

1. **Password Hashing**: Always hash passwords with SHA256 client-side before sending
2. **2FA Redirect**: Check for `twoFactorRedirect: true` in sign-in response
3. **Passkey Session**: Passkey auth returns session without user - call `validateSession()` to fetch user data
4. **Credentials**: Use `credentials: 'include'` for cross-origin cookie handling

---

## Multi-Tenancy Integration

When both BetterAuth and Multi-Tenancy (`multiTenancy: {}`) are active, IAM endpoints
automatically skip tenant validation by default (`skipTenantCheck: true`). This is the
correct default — authentication happens before tenant context is established.

For tenant-aware authentication scenarios (subdomain-based tenancy, invite links, etc.),
set `skipTenantCheck: false`:

```typescript
betterAuth: {
  skipTenantCheck: false, // IAM endpoints require valid X-Tenant-Id header
}
```

See the [CoreTenantModule README](../tenant/README.md#betterauth-iam-integration) for details.