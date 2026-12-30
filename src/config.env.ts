import { CronExpression } from '@nestjs/schedule';
import * as dotenv from 'dotenv';
import { join } from 'path';

import { RoleEnum } from './core/common/enums/role.enum.js';
import { getEnvironmentConfig, resolveSmtpSecure } from './core/common/helpers/config.helper.js';
import { IServerOptions } from './core/common/interfaces/server-options.interface.js';

/**
 * Configuration for the different environments
 *
 * IMPORTANT: All secrets (passwords, API keys, signing secrets) MUST come from
 * environment variables. Test environments use fallback values so tests work
 * without a .env file. Production has no fallbacks — missing secrets will cause
 * startup errors.
 *
 * @see IServerOptions for documentation of all options
 * @see .env.example for all available environment variables
 */
// `quiet: true` silences dotenv's startup banner ("◇ injected env (N) from .env // tip: …"),
// which is purely cosmetic and carries promotional content. Warnings (`⚠`) for genuine
// misconfiguration still surface.
dotenv.config({ quiet: true });

/**
 * Resolved once so the TLS flag can be derived from the very port that will be used.
 *
 * `secure` means implicit TLS, which only port 465 speaks; 587 upgrades via STARTTLS and needs
 * `secure: false`. This profile used to hard-default `secure` to true alongside port 587 — a pair
 * that cannot connect, and which killed every outgoing mail in a default production deployment
 * while the API still answered 200. See `resolveSmtpSecure()` for the full account.
 */
const productionSmtpPort = parseInt(process.env.SMTP_PORT || '587', 10);

const config: { [env: string]: IServerOptions } = {
  // ===========================================================================
  // CI environment
  // ===========================================================================
  ci: {
    auth: {
      legacyEndpoints: { enabled: true },
    },
    ai: {
      // AI module enabled for tests; no defaultConnection seed (tests create their own).
      audit: true,
      maxIterations: 3,
      mcp: true,
    },
    automaticObjectIdFiltering: true,
    betterAuth: {
      // Email verification disabled for test environment (no real mailbox available)
      emailVerification: false,
      // JWT switched on explicitly (since 12.16.0 an unset jwt is on only while cookies are off)
      jwt: { enabled: true, expiresIn: '15m' },
      // Passkey auto-activated when URLs can be resolved (env: 'local' → localhost defaults)
      passkey: {
        enabled: true,
        origin: process.env.APP_URL || 'http://localhost:3001',
        rpId: 'localhost',
        rpName: 'Nest Server Local',
      },
      // 200: sign-in and sign-up get the strict half (100), the headroom the suites had while the limiter
      // counted every IAM request of a client on one shared counter of 100
      rateLimit: { enabled: true, max: 200, windowSeconds: 60 },
      secret: process.env.BETTER_AUTH_SECRET || 'BETTER_AUTH_SECRET_LOCAL_32_CHARS_M',
      // Social providers disabled in local environment (no credentials)
      socialProviders: {
        apple: { clientId: '', clientSecret: '', enabled: false },
        github: { clientId: '', clientSecret: '', enabled: false },
        google: { clientId: '', clientSecret: '', enabled: false },
      },
      // Trusted origins for Passkey (localhost defaults)
      // Filter BASE_URL against '/' because Vite/Vitest auto-inject process.env.BASE_URL='/' (asset base path default).
      trustedOrigins: [
        process.env.BASE_URL && process.env.BASE_URL !== '/' ? process.env.BASE_URL : 'http://localhost:3000',
        process.env.APP_URL || 'http://localhost:3001',
      ],
      // 2FA enabled for local testing
      twoFactor: { appName: 'Nest Server Local', enabled: true },
    },
    compression: true,
    cookies: { exposeTokenInBody: true },
    cors: { allowAll: true },
    cronJobs: {
      // Sample job (src/server/common/services/cron-jobs.service.ts). Off like in the starter: enabled it
      // fires every 10 s, and a test app or a nodemon restart then waits for a running tick on shutdown.
      sayHello: {
        cronTime: CronExpression.EVERY_10_SECONDS,
        disabled: true,
        runOnInit: false,
        runParallel: 1,
        throwException: false,
        timeZone: 'Europe/Berlin',
      },
    },
    email: {
      defaultSender: {
        email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
        name: 'Nest Server CI',
      },
      smtp: {
        auth: {
          pass: process.env.SMTP_PASS || '',
          user: process.env.SMTP_USER || '',
        },
        host: process.env.SMTP_HOST || 'localhost',
        jsonTransport: !process.env.SMTP_HOST || undefined,
        port: parseInt(process.env.SMTP_PORT || '1025', 10),
        secure: false,
      },
    },
    env: 'ci',
    execAfterInit: 'pnpm run docs:bootstrap',
    // File access — the COARSE gate on the two inherited download routes
    // (`GET /files/id/:id`, `GET /files/:filename`), which `FileController` inherits
    // from `CoreFileController` unchanged so this config can reach them.
    //
    // Since 11.33.0 those routes are role-gated and default to `[ADMIN]`. That default
    // is the safe one for a project that has not thought about file access yet, but it
    // is the WRONG one for this reference server: it ships an avatar upload every
    // signed-in user may use, so an admin-only download would make `user.avatar`
    // unreadable by the very user it belongs to.
    //
    // So the gate is widened to "signed in" and the real decision is made per file in
    // `FileService.checkRights()` (own file, or ADMIN). Roles can only answer "may this
    // caller reach the route"; they can never answer "may this caller have THIS file".
    // Widening here is therefore not a relaxation — it MOVES the decision to the layer
    // that can actually make it. It is also what makes the pairing testable at all: under
    // `[ADMIN]` the guard answers first and an ownership rule could never fire, which is
    // how the two halves drifted apart and shipped a bug. See
    // `migration-guides/11.32.x-to-11.33.x.md` § A.3.
    //
    // `uploadRoles` / `deleteRoles` stay at their `[ADMIN]` default. They govern
    // `CoreFileResolver` members only, and this server registers its own `FileResolver`
    // and `FileController` write endpoints, each carrying `@Roles(RoleEnum.ADMIN)`
    // explicitly — so the two knobs are inert here, and leaving them unset keeps the
    // framework default visible rather than restating it.
    //
    // NOTE for markup-driven downloads: anything stricter than `S_EVERYONE` only works
    // from an `<img>` / `<a download>` when the session travels as a COOKIE on a
    // same-site request. A Bearer-only frontend has to fetch such URLs programmatically
    // and build an object URL.
    file: { downloadRoles: [RoleEnum.S_USER], imageVariants: true },
    filter: {
      maxLimit: null,
    },
    graphQl: {
      driver: {
        introspection: true,
      },
      maxComplexity: 1000,
    },
    healthCheck: {
      configs: {
        database: {
          enabled: true,
        },
      },
      enabled: true,
    },
    hostname: '127.0.0.1',
    ignoreSelectionsForPopulate: true,
    jwt: {
      refresh: {
        renewal: true,
        secret: process.env.JWT_REFRESH_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL_REFRESH',
        signInOptions: {
          expiresIn: '7d',
        },
      },
      sameTokenIdPeriod: 2000,
      secret: process.env.JWT_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL',
      signInOptions: {
        expiresIn: '15m',
      },
    },
    // Off for test runs: a developer's local config.json must not change what the suite tests.
    loadLocalConfig: false,
    logExceptions: true,
    mongoose: {
      collation: {
        locale: 'de',
      },
      modelDocumentation: false,
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1/nest-server-ci',
    },
    hub: {
      collectors: { queries: { warnMs: 1 } },
      mailbox: { mode: 'capture' },
    },
    permissions: true,
    port: Number(process.env.PORT) || 3000,
    security: {
      checkResponseInterceptor: {
        checkObjectItself: false,
        debug: false,
        ignoreUndefined: true,
        mergeRoles: true,
        removeUndefinedFromResultArray: true,
        throwError: false,
      },
      checkSecurityInterceptor: true,
      mapAndValidatePipe: true,
    },
    sha256: true,
    staticAssets: {
      options: { prefix: '' },
      path: join(import.meta.dirname, '..', 'public'),
    },
    templates: {
      engine: 'ejs',
      path: join(import.meta.dirname, 'templates'),
    },
  },

  // ===========================================================================
  // Development environment
  // ===========================================================================
  development: {
    // `development` is not one of the localhost-default environments (local/ci/e2e), so appUrl
    // must be set explicitly: deriving it from baseUrl would yield the API's own :3000 origin
    // and leave the frontend on :3001 outside the CORS allowlist.
    appUrl: process.env.APP_URL || 'http://localhost:3001',
    auth: {
      legacyEndpoints: { enabled: true },
    },
    automaticObjectIdFiltering: true,
    baseUrl: process.env.BASE_URL || 'http://localhost:3000',
    betterAuth: {
      emailVerification: false,
      jwt: { enabled: true, expiresIn: '15m' },
      rateLimit: { enabled: true, max: 100, windowSeconds: 60 },
      secret: process.env.BETTER_AUTH_SECRET || 'BETTER_AUTH_SECRET_LOCAL_32_CHARS_M',
      twoFactor: { appName: 'Nest Server Dev', enabled: true },
    },
    // Brevo transactional API — optional overlay for template-based emails.
    // Activated only when BREVO_API_KEY is set; otherwise SMTP handles everything.
    ...(process.env.BREVO_API_KEY
      ? {
          brevo: {
            apiKey: process.env.BREVO_API_KEY,
            sender: {
              email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
              name: process.env.EMAIL_DEFAULT_SENDER_NAME || 'Nest Server Development',
            },
          },
        }
      : {}),
    compression: true,
    // Only the configured frontend (appUrl, baseUrl) and the listed origins: a deployed development stage must not
    // answer every website with credentials.
    cors: {
      allowedOrigins: process.env.CORS_ALLOWED_ORIGINS?.split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    },
    email: {
      defaultSender: {
        email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
        name: 'Nest Server Development',
      },
      smtp: {
        auth: {
          pass: process.env.SMTP_PASS || '',
          user: process.env.SMTP_USER || '',
        },
        host: process.env.SMTP_HOST || 'localhost',
        jsonTransport: !process.env.SMTP_HOST || undefined,
        port: parseInt(process.env.SMTP_PORT || '1025', 10),
        secure: false,
      },
    },
    env: 'development',
    execAfterInit: 'pnpm run docs:bootstrap',
    // Coarse download gate widened to any signed-in user; the per-file rule lives in
    // `FileService.checkRights()`. Full rationale in the `ci` block above.
    file: { downloadRoles: [RoleEnum.S_USER], imageVariants: true },
    filter: {
      maxLimit: null,
    },
    graphQl: {
      driver: {
        introspection: true,
      },
      maxComplexity: 1000,
    },
    healthCheck: {
      configs: {
        database: {
          enabled: true,
        },
      },
      enabled: true,
    },
    ignoreSelectionsForPopulate: true,
    jwt: {
      refresh: {
        renewal: true,
        secret: process.env.JWT_REFRESH_SECRET || 'SECRET_OR_PRIVATE_KEY_DEV_REFRESH',
        signInOptions: {
          expiresIn: '7d',
        },
      },
      sameTokenIdPeriod: 2000,
      secret: process.env.JWT_SECRET || 'SECRET_OR_PRIVATE_KEY_DEV',
      signInOptions: {
        expiresIn: '15m',
      },
    },
    loadLocalConfig: false,
    logExceptions: true,
    mongoose: {
      collation: {
        locale: 'de',
      },
      modelDocumentation: false,
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1/nest-server-dev',
    },
    // Hub (operator cockpit) — OPTIONAL and enabled PER ENVIRONMENT (it is never on implicitly).
    // `queries` (query profiler) and `mailbox` are opt-in; the whole thing stays ADMIN-gated.
    // See src/core/modules/hub/README.md. In production it is off by default (see that block for how
    // to enable it safely). Also toggleable via `NSC__HUB__*` env vars (see .env.example).
    hub: {
      collectors: { queries: true },
      mailbox: { mode: 'capture' },
    },
    permissions: true,
    port: Number(process.env.PORT) || 3000,
    security: {
      checkResponseInterceptor: {
        checkObjectItself: false,
        debug: false,
        ignoreUndefined: true,
        mergeRoles: true,
        removeUndefinedFromResultArray: true,
        throwError: false,
      },
      checkSecurityInterceptor: true,
      mapAndValidatePipe: true,
    },
    sha256: true,
    staticAssets: {
      options: { prefix: '' },
      path: join(import.meta.dirname, '..', 'public'),
    },
    templates: {
      engine: 'ejs',
      path: join(import.meta.dirname, 'templates'),
    },
    // One reverse proxy in front; the IP-keyed rate limits need it to tell clients apart
    trustProxy: 1,
  },

  // ===========================================================================
  // E2E environment
  // ===========================================================================
  e2e: {
    auth: {
      legacyEndpoints: { enabled: true },
    },
    ai: {
      // AI module enabled for tests; no defaultConnection seed (tests create their own).
      audit: true,
      maxIterations: 3,
      mcp: true,
    },
    automaticObjectIdFiltering: true,
    betterAuth: {
      // Email verification disabled for test environment (no real mailbox available)
      emailVerification: false,
      // JWT switched on explicitly (since 12.16.0 an unset jwt is on only while cookies are off)
      jwt: { enabled: true, expiresIn: '15m' },
      // Passkey auto-activated when URLs can be resolved (env: 'local' → localhost defaults)
      passkey: {
        enabled: true,
        origin: process.env.APP_URL || 'http://localhost:3001',
        rpId: 'localhost',
        rpName: 'Nest Server Local',
      },
      // 200: sign-in and sign-up get the strict half (100), the headroom the suites had while the limiter
      // counted every IAM request of a client on one shared counter of 100
      rateLimit: { enabled: true, max: 200, windowSeconds: 60 },
      secret: process.env.BETTER_AUTH_SECRET || 'BETTER_AUTH_SECRET_LOCAL_32_CHARS_M',
      // Social providers disabled in local environment (no credentials)
      socialProviders: {
        apple: { clientId: '', clientSecret: '', enabled: false },
        github: { clientId: '', clientSecret: '', enabled: false },
        google: { clientId: '', clientSecret: '', enabled: false },
      },
      // Trusted origins for Passkey (localhost defaults)
      // Filter BASE_URL against '/' because Vite/Vitest auto-inject process.env.BASE_URL='/' (asset base path default).
      trustedOrigins: [
        process.env.BASE_URL && process.env.BASE_URL !== '/' ? process.env.BASE_URL : 'http://localhost:3000',
        process.env.APP_URL || 'http://localhost:3001',
      ],
      // 2FA enabled for local testing
      twoFactor: { appName: 'Nest Server Local', enabled: true },
    },
    compression: true,
    cookies: { exposeTokenInBody: true },
    cors: { allowAll: true },
    cronJobs: {
      // Sample job (src/server/common/services/cron-jobs.service.ts). Off like in the starter: enabled it
      // fires every 10 s, and a test app or a nodemon restart then waits for a running tick on shutdown.
      sayHello: {
        cronTime: CronExpression.EVERY_10_SECONDS,
        disabled: true,
        runOnInit: false,
        runParallel: 1,
        throwException: false,
        timeZone: 'Europe/Berlin',
      },
    },
    email: {
      defaultSender: {
        email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
        name: 'Nest Server E2E',
      },
      smtp: {
        auth: {
          pass: process.env.SMTP_PASS || '',
          user: process.env.SMTP_USER || '',
        },
        host: process.env.SMTP_HOST || 'localhost',
        jsonTransport: !process.env.SMTP_HOST || undefined,
        port: parseInt(process.env.SMTP_PORT || '1025', 10),
        secure: false,
      },
    },
    env: 'e2e',
    execAfterInit: 'pnpm run docs:bootstrap',
    // Coarse download gate widened to any signed-in user; the per-file rule lives in
    // `FileService.checkRights()`. Full rationale in the `ci` block above.
    file: { downloadRoles: [RoleEnum.S_USER], imageVariants: true },
    filter: {
      maxLimit: null,
    },
    graphQl: {
      driver: {
        introspection: true,
      },
      maxComplexity: 1000,
    },
    healthCheck: {
      configs: {
        database: {
          enabled: true,
        },
      },
      enabled: true,
    },
    hostname: '127.0.0.1',
    ignoreSelectionsForPopulate: true,
    jwt: {
      refresh: {
        renewal: true,
        secret: process.env.JWT_REFRESH_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL_REFRESH',
        signInOptions: {
          expiresIn: '7d',
        },
      },
      sameTokenIdPeriod: 2000,
      secret: process.env.JWT_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL',
      signInOptions: {
        expiresIn: '15m',
      },
    },
    // Off for test runs: a developer's local config.json must not change what the suite tests.
    loadLocalConfig: false,
    logExceptions: true,
    mongoose: {
      collation: {
        locale: 'de',
      },
      modelDocumentation: false,
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1/nest-server-e2e',
    },
    hub: {
      collectors: { queries: { warnMs: 1 } },
      mailbox: { mode: 'capture' },
    },
    permissions: true,
    port: Number(process.env.PORT) || 3000,
    security: {
      checkResponseInterceptor: {
        checkObjectItself: false,
        debug: false,
        ignoreUndefined: true,
        mergeRoles: true,
        removeUndefinedFromResultArray: true,
        throwError: false,
      },
      checkSecurityInterceptor: true,
      mapAndValidatePipe: true,
    },
    sha256: true,
    staticAssets: {
      options: { prefix: '' },
      path: join(import.meta.dirname, '..', 'public'),
    },
    templates: {
      engine: 'ejs',
      path: join(import.meta.dirname, 'templates'),
    },
  },

  // ===========================================================================
  // Local environment (env: 'local' → auto URLs + Passkey)
  // ===========================================================================
  local: {
    // AI assistant module (presence implies enabled). Vendor-agnostic: configure
    // any OpenAI-compatible endpoint (local runtime or hosted) via env vars.
    // Connections are managed at runtime (admin CRUD); the defaultConnection below
    // is only a one-time seed and reads its key from an env var, so no secret is
    // committed to the repository. Only seeded when AI_BASE_URL is set.
    ai: {
      ...(process.env.AI_BASE_URL
        ? {
            defaultConnection: {
              apiKeyEnv: 'AI_API_KEY',
              baseUrl: process.env.AI_BASE_URL,
              defaultMaxTokens: 4096,
              defaultTemperature: 0.1,
              description: 'Default LLM connection',
              model: process.env.AI_MODEL || 'default',
              name: 'Default LLM',
              providerType: 'openai-compatible',
              // Capability flags — set explicitly only when the env var is provided;
              // otherwise left undefined so the module auto-detects them by probing
              // the endpoint (on create + lazily on first prompt).
              ...(process.env.AI_SUPPORTS_JSON === undefined
                ? {}
                : { supportsJsonResponse: process.env.AI_SUPPORTS_JSON === 'true' }),
              ...(process.env.AI_SUPPORTS_NATIVE_TOOLS === undefined
                ? {}
                : { supportsNativeTools: process.env.AI_SUPPORTS_NATIVE_TOOLS === 'true' }),
            },
          }
        : {}),
      maxIterations: 5,
      rateLimit: { max: 20, windowSeconds: 60 },
    },
    // Legacy auth is OFF by default since 11.38.0 (see isLegacyEndpointEnabled). This
    // repository's own `src/server` registers the legacy module and its suites exercise
    // BOTH auth systems, so every non-production environment here opts in explicitly —
    // which is exactly what a project still running legacy now has to do.
    auth: {
      legacyEndpoints: { enabled: true },
    },
    automaticObjectIdFiltering: true,
    // Explicit, so Better-Auth does not warn about running on a fallback secret at every boot. The default
    // is the value it used as that fallback until now (the local refresh-token secret below — the JWT secret
    // is too short), so `jwks` keys already persisted in a local database stay readable.
    betterAuth: {
      secret: process.env.BETTER_AUTH_SECRET || process.env.JWT_REFRESH_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL_REFRESH',
    },
    // Brevo transactional API — optional overlay for template-based emails.
    // Activated only when BREVO_API_KEY is set; otherwise SMTP handles everything.
    ...(process.env.BREVO_API_KEY
      ? {
          brevo: {
            apiKey: process.env.BREVO_API_KEY,
            sender: {
              email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
              name: process.env.EMAIL_DEFAULT_SENDER_NAME || 'Nest Server Local',
            },
          },
        }
      : {}),
    compression: true,
    cors: { allowAll: true },
    cronJobs: {
      // Sample job (src/server/common/services/cron-jobs.service.ts). Off like in the starter: enabled it
      // fires every 10 s, and a test app or a nodemon restart then waits for a running tick on shutdown.
      sayHello: {
        cronTime: CronExpression.EVERY_10_SECONDS,
        disabled: true,
        runOnInit: false,
        runParallel: 1,
        throwException: false,
        timeZone: 'Europe/Berlin',
      },
    },
    email: {
      defaultSender: {
        email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@test.local',
        name: 'Nest Server Local',
      },
      smtp: {
        auth: {
          pass: process.env.SMTP_PASS || '',
          user: process.env.SMTP_USER || '',
        },
        host: process.env.SMTP_HOST || 'localhost',
        jsonTransport: !process.env.SMTP_HOST || undefined,
        port: parseInt(process.env.SMTP_PORT || '1025', 10),
        secure: false,
      },
    },
    env: 'local',
    execAfterInit: 'pnpm run docs:bootstrap',
    // Coarse download gate widened to any signed-in user; the per-file rule lives in
    // `FileService.checkRights()`. Full rationale in the `ci` block above.
    file: { downloadRoles: [RoleEnum.S_USER], imageVariants: true },
    filter: {
      maxLimit: null,
    },
    graphQl: {
      driver: {
        introspection: true,
      },
      maxComplexity: 1000,
    },
    healthCheck: {
      configs: {
        database: {
          enabled: true,
        },
      },
      enabled: true,
    },
    hostname: '127.0.0.1',
    ignoreSelectionsForPopulate: true,
    jwt: {
      refresh: {
        renewal: true,
        secret: process.env.JWT_REFRESH_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL_REFRESH',
        signInOptions: {
          expiresIn: '7d',
        },
      },
      sameTokenIdPeriod: 2000,
      secret: process.env.JWT_SECRET || 'SECRET_OR_PRIVATE_KEY_LOCAL',
      signInOptions: {
        expiresIn: '15m',
      },
    },
    loadLocalConfig: true,
    logExceptions: true,
    mongoose: {
      collation: {
        locale: 'de',
      },
      modelDocumentation: true,
      uri: process.env.MONGODB_URI || 'mongodb://127.0.0.1/nest-server-local',
    },
    hub: {
      collectors: { queries: true },
      mailbox: { mode: 'capture' },
    },
    // Authored intent: ADMIN-gated (reach it via the Hub's "Routes / Permissions" panel). The
    // permissions-follows-hub invariant is enforced centrally by enforcePermissionsSecurity() below —
    // e.g. if the Hub here is disabled, that pass flips this to a public localhost-only report.
    permissions: true,
    port: Number(process.env.PORT) || 3000,
    security: {
      checkResponseInterceptor: {
        checkObjectItself: false,
        debug: false,
        ignoreUndefined: true,
        mergeRoles: true,
        removeUndefinedFromResultArray: true,
        throwError: false,
      },
      checkSecurityInterceptor: true,
      mapAndValidatePipe: true,
    },
    sha256: true,
    staticAssets: {
      options: { prefix: '' },
      path: join(import.meta.dirname, '..', 'public'),
    },
    templates: {
      engine: 'ejs',
      path: join(import.meta.dirname, 'templates'),
    },
  },

  // ===========================================================================
  // Production environment (set BASE_URL env var for auto Passkey)
  // ===========================================================================
  production: {
    auth: {
      // Opt-IN since 11.38.0: an unset LEGACY_AUTH_ENABLED now means "no legacy auth",
      // not "legacy auth, because nobody said otherwise". Deployments that still need
      // the legacy endpoints set LEGACY_AUTH_ENABLED=true until their users are migrated
      // (`betterAuthMigrationStatus.canDisableLegacyAuth` says when they are).
      legacyEndpoints: { enabled: process.env.LEGACY_AUTH_ENABLED === 'true' },
    },
    automaticObjectIdFiltering: true,
    baseUrl: process.env.BASE_URL,
    betterAuth: {
      rateLimit: {
        enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
        max: parseInt(process.env.RATE_LIMIT_MAX || '10', 10),
      },
      secret: process.env.BETTER_AUTH_SECRET,
      socialProviders: {
        github: {
          clientId: process.env.SOCIAL_GITHUB_CLIENT_ID || '',
          clientSecret: process.env.SOCIAL_GITHUB_CLIENT_SECRET || '',
        },
        google: {
          clientId: process.env.SOCIAL_GOOGLE_CLIENT_ID || '',
          clientSecret: process.env.SOCIAL_GOOGLE_CLIENT_SECRET || '',
        },
      },
      twoFactor: { appName: process.env.TWO_FACTOR_APP_NAME || 'Nest Server' },
    },
    // Brevo transactional API (optional overlay for template-based emails).
    // Activated only when BREVO_API_KEY is set — otherwise remains undefined
    // and all emails flow through the SMTP transport below.
    ...(process.env.BREVO_API_KEY
      ? {
          brevo: {
            apiKey: process.env.BREVO_API_KEY,
            sender: {
              email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@example.com',
              name: process.env.EMAIL_DEFAULT_SENDER_NAME || 'Nest Server',
            },
          },
        }
      : {}),
    compression: true,
    cors: {
      allowedOrigins: process.env.CORS_ALLOWED_ORIGINS?.split(',').filter(Boolean),
    },
    email: {
      defaultSender: {
        email: process.env.EMAIL_DEFAULT_SENDER || 'noreply@example.com',
        name: process.env.EMAIL_DEFAULT_SENDER_NAME || 'Nest Server',
      },
      smtp: {
        auth: {
          pass: process.env.SMTP_PASS,
          user: process.env.SMTP_USER,
        },
        host: process.env.SMTP_HOST,
        port: productionSmtpPort,
        // Refuse to send rather than send in the clear. `secure: false` means STARTTLS, and
        // nodemailer upgrades only when the server ADVERTISES it — an on-path attacker who strips
        // that capability line gets the SMTP credentials and a working password-reset link in
        // plaintext, silently. Repairing the transport without pinning it would have shipped that.
        // Inert on 465, where the connection is already TLS from the first byte.
        requireTLS: process.env.SMTP_REQUIRE_TLS !== 'false',
        secure: resolveSmtpSecure(process.env.SMTP_SECURE, productionSmtpPort),
      },
    },
    env: 'production',
    execAfterInit: 'pnpm run docs:bootstrap',
    // Coarse download gate widened to any signed-in user; the per-file rule lives in
    // `FileService.checkRights()`. Full rationale in the `ci` block above. Deliberately the
    // SAME value as every other environment: a per-file rule that only runs outside
    // production is a rule nobody has actually tested where it matters.
    file: { downloadRoles: [RoleEnum.S_USER], imageVariants: true },
    filter: {
      maxLimit: null,
    },
    graphQl: {
      driver: {
        introspection: true,
      },
      maxComplexity: 1000,
    },
    healthCheck: {
      configs: {
        database: {
          enabled: true,
        },
      },
      enabled: true,
    },
    // Hub (operator cockpit) is OFF in production by default (never enabled implicitly). To turn it
    // on here — it stays ADMIN-gated — uncomment the block below. Note the production guard-rails:
    //   - mailbox: NEVER 'capture' in production/staging (it suppresses real mail; it throws at
    //     startup). Use `false`, or `{ mode: 'copy' }` if you want a redacted audit copy.
    //   - collectors.queries: opt-in (it opts the MongoDB driver into command monitoring).
    // The standalone permissions report follows the Hub (see enforcePermissionsSecurity below), so
    // enabling the Hub also makes the ADMIN-gated "Routes / Permissions" panel available.
    // See src/core/modules/hub/README.md; also configurable via NSC__HUB__* (see .env.example).
    // hub: {
    //   collectors: { queries: false },
    //   mailbox: false,
    // },
    ignoreSelectionsForPopulate: true,
    jwt: {
      refresh: {
        renewal: true,
        secret: process.env.JWT_REFRESH_SECRET,
        signInOptions: {
          expiresIn: '7d',
        },
      },
      sameTokenIdPeriod: 2000,
      secret: process.env.JWT_SECRET,
      signInOptions: {
        expiresIn: '15m',
      },
    },
    loadLocalConfig: false,
    logExceptions: true,
    mongoose: {
      collation: {
        locale: 'de',
      },
      modelDocumentation: false,
      // No fallback in production — missing MONGODB_URI must cause immediate startup failure
      // to prevent accidental connection to localhost (silent data-integrity risk).
      uri: process.env.MONGODB_URI,
    },
    port: Number(process.env.PORT) || 3000,
    security: {
      checkResponseInterceptor: {
        checkObjectItself: false,
        debug: false,
        ignoreUndefined: true,
        mergeRoles: true,
        removeUndefinedFromResultArray: true,
        throwError: false,
      },
      checkSecurityInterceptor: true,
      mapAndValidatePipe: true,
    },
    sha256: true,
    staticAssets: {
      options: { prefix: '' },
      path: join(import.meta.dirname, '..', 'public'),
    },
    templates: {
      engine: 'ejs',
      path: join(import.meta.dirname, 'templates'),
    },
    // One reverse proxy in front; the IP-keyed rate limits need it to tell clients apart
    trustProxy: 1,
  },
};

/**
 * Enforce the permissions-report security invariant across every environment.
 *
 * The report is the full authorization map (every route + its required roles + `@Restricted` field
 * rules) — a reconnaissance goldmine. The Hub does NOT need it (its "Routes / Permissions" panel
 * reuses the scanner but degrades gracefully when the module is absent), so the rule is about the
 * DANGEROUS direction: the report must never become a standalone, reachable surface.
 *
 * Derived per environment from THAT env's Hub state:
 * - Hub OFF, non-`local` → report NOT registered (no in-app consumer → pure attack surface). This
 *   makes the combination "non-local + Hub off + visible permissions" impossible to configure.
 * - Hub OFF, `local`     → public (`role: false`) report allowed — frictionless, safe ONLY because
 *   `local` is a non-reachable localhost env with no admin surface.
 * - Hub ON               → left as authored (ADMIN when enabled, or off — the panel just degrades),
 *   EXCEPT a public (`role: false`) report is forced back to ADMIN in every non-`local` stage.
 *
 * NOTE: runs on the statically-authored config; `NSC__HUB__*` / `NSC__PERMISSIONS__*` env overrides
 * are applied afterwards by getEnvironmentConfig and take precedence.
 */
export function enforcePermissionsSecurity(cfg: { [env: string]: IServerOptions }): void {
  for (const [envName, opts] of Object.entries(cfg)) {
    const hub = opts.hub;
    const hubOn =
      hub === true || (typeof hub === 'object' && hub !== null && (hub as { enabled?: boolean }).enabled !== false);
    const perms = opts.permissions;
    const isPublic = typeof perms === 'object' && perms !== null && (perms as { role?: unknown }).role === false;

    if (!hubOn) {
      // Hub off: only a public localhost report (in `local`) is allowed; never register it elsewhere.
      opts.permissions = envName === 'local' ? { role: false } : false;
    } else if (envName !== 'local' && isPublic) {
      // Reachable stage with the Hub on: the report must never be public — force the ADMIN gate.
      opts.permissions = true;
    }
  }
}

enforcePermissionsSecurity(config);

/**
 * Export config merged with other configs and environment variables as default
 */
export default getEnvironmentConfig({ config });
