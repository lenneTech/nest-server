import { ApolloDriverConfig } from '@nestjs/apollo';
import { Type } from '@nestjs/common';
import { GqlModuleAsyncOptions } from '@nestjs/graphql';
import { JwtModuleOptions } from '@nestjs/jwt';
import type { JwtSignOptions } from '@nestjs/jwt';
import type { MongooseModuleOptions } from '@nestjs/mongoose';
import { ServeStaticOptions } from '@nestjs/platform-express/interfaces/serve-static-options.interface';
import { CronExpression } from '@nestjs/schedule';
import type { DiskHealthIndicatorOptions, MongoosePingCheckSettings } from '@nestjs/terminus';
import compression from 'compression';
import type { CollationOptions } from 'mongodb';
import type { Connection } from 'mongoose';
import type * as JSONTransport from 'nodemailer/lib/json-transport';
import type * as SendmailTransport from 'nodemailer/lib/sendmail-transport';
import type * as SESTransport from 'nodemailer/lib/ses-transport';
import type * as SMTPPool from 'nodemailer/lib/smtp-pool';
import * as SMTPTransport from 'nodemailer/lib/smtp-transport';
import type * as StreamTransport from 'nodemailer/lib/stream-transport';

import type { DataStore } from '../persistence/data-store.interface.js';
import { Falsy } from '../types/falsy.type.js';
import { IHubConfig } from '../../modules/hub/interfaces/hub-config.interface.js';
import { IPermissions } from '../../modules/permissions/interfaces/permissions.interface.js';
import { CronJobConfigWithTimeZone } from './cron-job-config-with-time-zone.interface.js';
import { CronJobConfigWithUtcOffset } from './cron-job-config-with-utc-offset.interface.js';
import { MailjetOptions } from './mailjet-options.interface.js';

/**
 * Better-Auth field type definition
 * Matches the DBFieldType from better-auth
 */
export type BetterAuthFieldType = 'boolean' | 'date' | 'json' | 'number' | 'number[]' | 'string' | 'string[]';

/**
 * All transport configurations accepted by `nodemailer.createTransport()`.
 *
 * Covers every built-in transport nodemailer ships with. `JSONTransport` is
 * particularly useful in CI / e2e tests: `{ jsonTransport: true }` serializes
 * outgoing mail to a JSON string and returns a valid response without any
 * network I/O — no SMTP server, no credentials, no flakiness.
 *
 * The `X.default` members are the transport INSTANCE types. nodemailer >= 10 ships its own
 * declarations, where each `nodemailer/lib/<transport>` module is `export default class` plus a
 * module-level `Options` alias, so `import type * as X` yields a module namespace — the class is
 * `X.default`. (`@types/nodemailer` used `export =` with a merged namespace, where `X` itself
 * was the class.)
 */
export type MailTransportOptions =
  | JSONTransport.default
  | JSONTransport.Options
  | SendmailTransport.default
  | SendmailTransport.Options
  | SESTransport.default
  | SESTransport.Options
  | SMTPPool.default
  | SMTPPool.Options
  | SMTPTransport.default
  | SMTPTransport.Options
  | StreamTransport.default
  | StreamTransport.Options
  | string;

/**
 * Daily check of the SMTP access (`email.smtpCheck`)
 *
 * @since 12.25.1
 */
export interface ISmtpCheck {
  /**
   * `false` keeps the settings but switches the check off.
   * @default true once `email.smtpCheck` is an object
   */
  enabled?: boolean;

  /**
   * Mail servers the check signs in to. The list replaces the default one. As an environment variable
   * (`NSC__EMAIL__SMTP_CHECK__HOSTS`) the names are separated by commas.
   * @default ['smtp-relay.brevo.com']
   */
  hosts?: string | string[];
}

/**
 * Interface for Auth configuration
 *
 * This configuration controls the authentication system behavior.
 * In v11.x, Legacy Auth (CoreAuthService) is the default.
 * In a future version, BetterAuth (IAM) will become the default.
 *
 * @since 11.7.1
 *
 * ## Migration Roadmap
 *
 * ### v11.x (Current)
 * - Legacy Auth is the default and required for GraphQL Subscriptions
 * - BetterAuth can be used alongside Legacy Auth
 * - Use `legacyEndpoints.enabled: false` after all users migrated to IAM
 *
 * ### Future Version (Planned)
 * - BetterAuth becomes the default
 * - Legacy Auth becomes optional (must be explicitly enabled)
 * - CoreModule.forRoot signature simplifies to `CoreModule.forRoot(options)`
 *
 * @see https://github.com/lenneTech/nest-server/blob/develop/.claude/rules/module-deprecation.md
 */
export interface IAuth {
  /**
   * Configuration for legacy auth endpoints
   *
   * Legacy endpoints include:
   * - GraphQL: signIn, signUp, signOut, refreshToken mutations
   * - REST: /auth/* endpoints
   *
   * These can be disabled once all users have migrated to BetterAuth (IAM).
   *
   * @example
   * ```typescript
   * auth: {
   *   legacyEndpoints: {
   *     enabled: false // Disable all legacy endpoints after migration
   *   }
   * }
   * ```
   */
  legacyEndpoints?: IAuthLegacyEndpoints;

  /**
   * Prevent user enumeration via unified error messages
   *
   * When enabled, authentication errors return a generic "Invalid credentials"
   * message instead of specific messages like "Unknown email" or "Wrong password".
   *
   * This prevents attackers from determining whether an email address exists
   * in the system, but reduces UX clarity for legitimate users.
   *
   * @since 11.7.x
   * @default false (backward compatible - specific error messages)
   *
   * @example
   * ```typescript
   * auth: {
   *   preventUserEnumeration: true // Returns "Invalid credentials" for all auth errors
   * }
   * ```
   */
  preventUserEnumeration?: boolean;

  /**
   * Password-reset request behaviour.
   *
   * @since 11.38.0
   */
  passwordReset?: IAuthPasswordReset;

  /**
   * Rate limiting configuration for Legacy Auth endpoints
   *
   * Protects against brute-force attacks on signIn, signUp, and other
   * authentication endpoints.
   *
   * Follows the same pattern as `betterAuth.rateLimit`.
   *
   * @since 11.7.x
   * @default { enabled: false }
   *
   * @example
   * ```typescript
   * auth: {
   *   rateLimit: {
   *     enabled: true,
   *     max: 10,
   *     windowSeconds: 60,
   *     message: 'Too many login attempts, please try again later.',
   *   }
   * }
   * ```
   */
  rateLimit?: IAuthRateLimit;
}

/**
 * Interface for Legacy Auth endpoints configuration
 *
 * These endpoints are part of the Legacy Auth system (CoreAuthService).
 * In a future version, BetterAuth (IAM) will become the default and these endpoints
 * can be disabled once all users have migrated.
 *
 * @since 11.7.1
 * @see https://github.com/lenneTech/nest-server/blob/develop/.claude/rules/module-deprecation.md
 */
/**
 * Interface for the legacy password-reset request endpoint
 *
 * @since 11.38.0
 */
/**
 * Browser security headers set on every response.
 *
 * @since 11.38.0
 */
export interface ISecurityHeaders {
  /**
   * `Content-Security-Policy` value.
   *
   * **Opt-in on purpose — there is no safe default.** A CSP that does not match what the
   * application loads breaks it rather than hardening it, and only the project knows that. This
   * package additionally serves its own HTML from two surfaces (the Hub and the GraphQL
   * playground), so any value shipped here would be wrong for somebody.
   *
   * @default undefined (no header)
   */
  contentSecurityPolicy?: string;

  /**
   * `X-Content-Type-Options: nosniff` — stops a browser from re-interpreting a response as a
   * type the server did not declare, which is what turns an uploaded file into a script.
   *
   * @default true
   */
  contentTypeOptions?: boolean;

  /**
   * Whether the headers are set at all. `false` disables the middleware entirely.
   *
   * @default true
   */
  enabled?: boolean;

  /**
   * `X-Frame-Options` — clickjacking protection. `false` omits the header.
   *
   * @default 'DENY'
   */
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false;

  /**
   * `Strict-Transport-Security`. `false` omits it.
   *
   * **Only ever sent on a request that actually arrived over HTTPS** — decided by
   * `x-forwarded-proto`, falling back to the connection protocol, and never by configuration.
   * A browser REMEMBERS this header: one sent from a dev server over `http://localhost` makes
   * every project on that host unreachable over http for up to a year, with no way to undo it
   * from the server. So it must not be possible to switch it on where it does not belong.
   *
   * Note this makes `trustProxy` load-bearing here too: behind a TLS-terminating proxy the
   * connection reaching Node is plain http, so without a trusted forwarded header no production
   * request looks secure and no HSTS is sent.
   *
   * @default `{ includeSubDomains: true, maxAge: 31536000, preload: false }`
   */
  hsts?: boolean | ISecurityHstsOptions;

  /**
   * `Referrer-Policy` — how much of the current URL travels to a third party. `false` omits it.
   *
   * @default 'strict-origin-when-cross-origin'
   */
  referrerPolicy?: false | string;

  /**
   * Whether to strip Express's `X-Powered-By`, which names the stack to an attacker and buys
   * nothing.
   *
   * @default true
   */
  removePoweredBy?: boolean;
}

/**
 * `Strict-Transport-Security` directives.
 *
 * @since 11.38.0
 */
export interface ISecurityHstsOptions {
  /** Apply to every subdomain. @default true */
  includeSubDomains?: boolean;

  /** Lifetime in seconds. @default 31536000 (one year) */
  maxAge?: number;

  /**
   * Add the `preload` directive.
   *
   * **Off by default.** It is a submission to a browser-vendor list that is slow and awkward to
   * reverse and commits every subdomain — a decision for whoever owns the domain, not a framework
   * default.
   *
   * @default false
   */
  preload?: boolean;
}

export interface IAuthPasswordReset {
  /**
   * Whether `POST /users/password/reset-request` answers identically for a known and an unknown
   * address.
   *
   * **Defaults to `true`** — the safe answer. Set `false` only to restore the previous behaviour,
   * where an unknown address produced HTTP 404 and a known one HTTP 201: a working oracle for
   * "does this person have an account here", which matters most in a multi-tenant product, where
   * it also answers "who works at which customer".
   *
   * Deliberately NOT the same switch as {@link IAuth.preventUserEnumeration}, which governs the
   * SIGN-IN messages and defaults to `false` for backward compatibility. Two settings because the
   * trade-offs differ: at sign-in the distinction is genuine UX ("wrong password" vs "unknown
   * address"), while a reset request carries no password at all — the only thing given up here is
   * the form's ability to say "we do not know this address".
   *
   * **The status code is the smaller half.** The response TIME also distinguishes the two cases:
   * the known path writes a token and sends mail, the unknown path returns immediately. This
   * option equalises what the framework controls, but a project whose `sendPasswordResetMail()`
   * AWAITS the mail send still leaks the difference — the send is a network round trip, orders of
   * magnitude above anything else in the request. See `src/server/modules/user/user.service.ts`
   * for the reference implementation, which does not await it, and the 11.38.x migration guide.
   *
   * @default true
   *
   * @example
   * ```typescript
   * auth: {
   *   // Restore the pre-11.38.0 behaviour — the reset form can then say "unknown address"
   *   passwordReset: { preventUserEnumeration: false },
   * }
   * ```
   */
  preventUserEnumeration?: boolean;

  /**
   * How long a LEGACY password-reset token stays valid, in minutes.
   *
   * **Before 11.38.0 it never expired at all.** `resetPassword()` looked the token up by value and
   * nothing else, while the exception it threw on a miss read "Invalid or expired password reset
   * token" — a message describing a check that did not exist. A reset link is a bearer credential
   * for full account takeover, so an unbounded one means a mail sitting in an archive, a forwarded
   * message or a restored backup opens the account years later.
   *
   * That gap became more reachable in this very release, which is why it is closed here: until now
   * a project relying on the default mailed a link containing the word `undefined`, so the eternal
   * token was unusable by accident. Repairing the link without adding an expiry would have turned a
   * dead credential into a live and permanent one.
   *
   * The IAM flow already expires its token after one hour (Better-Auth's
   * `resetPasswordTokenExpiresIn`), so 60 matches the half of the framework that had it right.
   *
   * **Value semantics — the two ends mean different things, deliberately:**
   *
   * | Value | Meaning |
   * |-------|---------|
   * | unset | 60 minutes |
   * | a positive number | that many minutes |
   * | `0` | **no expiry** — restores the pre-11.38.0 behaviour |
   * | negative, `NaN`, non-numeric | 60 minutes, i.e. the safe default rather than "unbounded" |
   *
   * `0` opting OUT while an invalid value falls back to the DEFAULT is intentional: switching the
   * expiry off is a decision somebody has to state, and a typo in an environment variable must
   * never be the thing that states it.
   *
   * **Upgrade note:** a token minted before this release carries no expiry timestamp and is treated
   * as expired. Anyone holding an unredeemed reset mail must request a new one — which, for every
   * project that relied on the default link, is the first one that will actually work.
   *
   * @default 60
   *
   * @example
   * ```typescript
   * auth: {
   *   passwordReset: { tokenExpiresInMinutes: 15 },
   * }
   * ```
   */
  tokenExpiresInMinutes?: number;
}

export interface IAuthLegacyEndpoints {
  /**
   * Whether legacy auth endpoints are enabled.
   *
   * **Since 11.38.0 this defaults to `false`.** Legacy Auth is superseded by IAM
   * (Better-Auth) and slated for removal. A project that registers the legacy module
   * but never made a decision here used to keep a second, fully functional
   * password-authentication surface open indefinitely; it now has to be asked for.
   * Disabled endpoints answer HTTP 410 Gone.
   *
   * Set `true` while users are still migrating. `betterAuthMigrationStatus` →
   * `canDisableLegacyAuth` says when it can go back off; the boot log reports the same
   * figure on every start.
   *
   * **Environment Variable:** `LEGACY_AUTH_ENABLED`
   *
   * @default false (was `true` before 11.38.0)
   *
   * @example
   * ```typescript
   * // Via environment variable — note `=== 'true'`, not `!== 'false'`
   * enabled: process.env.LEGACY_AUTH_ENABLED === 'true',
   * ```
   */
  enabled?: boolean;

  /**
   * Whether legacy GraphQL auth endpoints are enabled.
   * Affects: signIn, signUp, signOut, refreshToken mutations
   *
   * Overrides `enabled` for this transport — except that an explicit
   * `enabled: false` stays a hard off switch and cannot be reopened here.
   *
   * @default false (inherits from `enabled`, which defaults to false since 11.38.0)
   */
  graphql?: boolean;

  /**
   * Whether legacy REST auth endpoints are enabled.
   * Affects: /auth/signin, /auth/signup, etc.
   *
   * Overrides `enabled` for this transport — except that an explicit
   * `enabled: false` stays a hard off switch and cannot be reopened here.
   *
   * @default false (inherits from `enabled`, which defaults to false since 11.38.0)
   */
  rest?: boolean;
}

/**
 * Interface for Legacy Auth rate limiting configuration
 *
 * Same structure as IBetterAuthRateLimit for consistency.
 *
 * @since 11.7.x
 */
export interface IAuthRateLimit {
  /**
   * Whether rate limiting is enabled
   * @default false
   */
  enabled?: boolean;

  /**
   * Maximum number of requests within the time window
   * @default 10
   */
  max?: number;

  /**
   * Custom message when rate limit is exceeded
   * @default 'Too many requests, please try again later.'
   */
  message?: string;

  /**
   * Time window in seconds
   * @default 60
   */
  windowSeconds?: number;
}

/**
 * Better-Auth configuration type (Discriminated Union).
 *
 * This type enforces at compile-time that `trustedOrigins` is REQUIRED
 * when `passkey` is enabled. This prevents CORS errors at runtime.
 *
 * ## Why this constraint?
 * Passkey (WebAuthn) uses `credentials: 'include'` for API calls.
 * Browsers don't allow CORS wildcard `*` with credentials, so explicit
 * origins must be configured.
 *
 * ## Usage Examples
 *
 * ```typescript
 * // CORRECT: Passkey with trustedOrigins
 * const config: IBetterAuth = {
 *   passkey: true,
 *   trustedOrigins: ['http://localhost:3001'],
 * };
 *
 * // CORRECT: No Passkey, trustedOrigins optional
 * const config: IBetterAuth = {
 *   twoFactor: true,
 * };
 *
 * // TypeScript ERROR: trustedOrigins required when passkey is enabled
 * const config: IBetterAuth = {
 *   passkey: true,
 *   // Error: Property 'trustedOrigins' is missing
 * };
 * ```
 *
 * @see IBetterAuthWithPasskey - When Passkey is enabled
 * @see IBetterAuthWithoutPasskey - When Passkey is disabled
 */
export type IBetterAuth = IBetterAuthWithoutPasskey | IBetterAuthWithPasskey;

/**
 * Email verification configuration for Better-Auth
 *
 * Controls email verification behavior after sign-up.
 * When enabled, users receive a verification email and must verify
 * their email address before certain actions are allowed.
 *
 * **Enabled by Default:** Email verification is enabled by default.
 * Set `emailVerification: false` or `emailVerification: { enabled: false }` to disable.
 *
 * Accepts:
 * - `undefined`: Enabled with defaults (zero-config)
 * - `true` or `{}`: Enable with defaults (same as undefined)
 * - `{ locale: 'de', ... }`: Enable with custom settings
 * - `false` or `{ enabled: false }`: Explicitly disable
 *
 * @since 11.13.0
 *
 * @example
 * ```typescript
 * // Default: Email verification enabled
 * betterAuth: {}
 *
 * // Custom configuration
 * betterAuth: {
 *   emailVerification: {
 *     locale: 'de',
 *     autoSignInAfterVerification: true,
 *     expiresIn: 86400, // 24 hours in seconds
 *   }
 * }
 *
 * // Disable email verification
 * betterAuth: {
 *   emailVerification: false,
 * }
 * ```
 */
export interface IBetterAuthEmailVerificationConfig {
  /**
   * The application name in the verification and password-reset mails: the subject (`<appName> - Verify your email
   * address`), the `appName` variable of the EJS templates and the `appName` parameter of the Brevo templates.
   *
   * Unset (or empty), the name comes from the `name` of the `package.json` in the working directory, formatted
   * (`my-app` → `My App`), as before 12.8.3 — in a monorepo that is the API package (`api`). A value that is not a
   * string is ignored with a warning. `twoFactor.appName` and `passkey.rpName` name the application in authenticator
   * apps and passkey prompts; they are separate settings.
   *
   * With email verification switched off, write `emailVerification: { enabled: false, appName }`
   * (`NSC__BETTER_AUTH__EMAIL_VERIFICATION__ENABLED=false` next to the variable): `false` keeps no settings, and an
   * object without `enabled: false` switches verification on — every sign-in of an unverified user then answers 401.
   *
   * **Environment Variable:** `NSC__BETTER_AUTH__EMAIL_VERIFICATION__APP_NAME`
   *
   * @default undefined (the formatted package.json name, 'Nest Server' without one)
   * @example 'Kundenportal'
   * @since 12.8.3
   */
  appName?: string;

  /**
   * Whether `GET /iam/verify-email` signs in the browser that opens the verification link.
   *
   * Off by default, as in Better-Auth (12.3.0+; before, the framework defaulted to `true`). Switching it on signs in
   * WHOEVER opens the link, to the account the link belongs to: someone who signs up with their own address and
   * forwards the unopened link has the recipient's browser signed in to their account, and what the recipient then
   * enters lands there (login CSRF). Only switch it on where verification links reach nobody but their owner.
   *
   * @default false
   */
  autoSignInAfterVerification?: boolean;

  /**
   * Brevo template ID for verification emails.
   * When set and Brevo is configured (config.brevo), verification emails
   * are sent via Brevo's transactional API instead of SMTP/EJS templates.
   *
   * Template variables passed to Brevo:
   * - `name`: User display name
   * - `link`: Verification URL
   * - `appName`: Application name
   * - `expiresIn`: Formatted expiration time
   *
   * @default undefined (uses SMTP/EJS templates)
   */
  brevoTemplateId?: number;

  /**
   * Frontend callback URL for email verification.
   *
   * When set, the verification link in the email will point to this URL
   * with the token as a query parameter (e.g., `{callbackURL}?token=xxx`).
   * The frontend page should then call the backend verify-email endpoint
   * to complete verification.
   *
   * Supports both absolute URLs and relative paths:
   * - Absolute: `https://example.com/auth/verify-email`
   * - Relative: `/auth/verify-email` (the default), resolved against the app URL the rest of the framework uses:
   *   `appUrl`, the localhost default in `local` / `ci` / `e2e`, else derived from `baseUrl`
   *   (`https://api.example.com` → `https://example.com`) unless `cors.deriveAppUrl` is `false`. When none resolves,
   *   the mail keeps the backend link below and the service warns once. Until DEV-4140 a relative path without
   *   `appUrl` resolved against `http://localhost:3001` on every stage.
   *
   * An empty value keeps the backend link: it points directly to the backend
   * endpoint, which handles verification and redirects.
   *
   * Since 12.6.0 the link carries the token only, and sealed — `{callbackURL}?token=<sealed>`: no `email`
   * parameter, and the token is encrypted, because Better-Auth's own token is a readable JWT with the
   * address in it. Pass the token on unchanged: `GET /iam/verify-email?token=…` opens it, and for an expired
   * link `POST /iam/resend-verification-email` with `{ token }` sends a new mail and answers the address
   * masked (`GET /iam/features` → `resendVerificationByToken`). From 11.38.0 to 12.5.x the link carried
   * `&email=<address>`.
   *
   * @default '/auth/verify-email'
   * @since 11.13.0
   */
  callbackURL?: string;

  /**
   * Whether email verification is enabled.
   * @default true (enabled by default when BetterAuth is active)
   */
  enabled?: boolean;

  /**
   * Time in seconds until the verification link expires.
   * @default 86400 (24 hours)
   */
  expiresIn?: number;

  /**
   * Locale for the verification email template.
   * Used to select the correct language template.
   * @default 'en'
   */
  locale?: string;

  /**
   * Brevo transactional template ID for the PASSWORD-RESET mail.
   *
   * Separate from `brevoTemplateId` on purpose: that one is the verification
   * mail, and reusing it would send "confirm your email address" to someone who
   * asked to reset their password. When this is unset the reset mail goes out
   * over SMTP with the `password-reset[-<locale>].ejs` template instead.
   *
   * Template variables passed to Brevo:
   * - `name`: User display name
   * - `link`: Reset URL
   * - `appName`: Application name
   *
   * @default undefined (uses SMTP/EJS templates)
   */
  passwordResetBrevoTemplateId?: number;

  /**
   * Where the password-reset mail sends the recipient.
   *
   * **Defaults to the APP**, derived as `<appUrl>/auth/reset-password?token=<token>` — the path the
   * starter's reset page lives at.
   *
   * Without this, the link is the one Better-Auth generates, and that points at the **API**
   * (`https://api.example.com/iam/reset-password/<token>?callbackURL=…`), which then redirects to
   * the app. That works, but it puts a domain the recipient does not recognise into a password
   * mail — precisely what people are trained to be suspicious of. In this stack an app and an API
   * host are the norm, so the app is the better default.
   *
   * **What the API hop did, and what you give up.** Better-Auth's redirect route validates the
   * token and its expiry before forwarding, so an expired link produced an error page instead of a
   * form that fails on submit. Linking straight to the app moves that error later, to the moment
   * the new password is submitted. It is NOT a security difference — the token ends up in the app
   * URL either way, and the `callbackURL` origin check only exists because of the hop. If you want
   * the early error back, either leave this unset or have the reset page validate the token before
   * rendering.
   *
   * `{token}` is substituted anywhere in the value. Without the placeholder, `?token=<token>` is
   * appended — so a page that reads a PATH parameter configures
   * `https://example.com/auth/reset-password/{token}`.
   *
   * Set to `false` to keep Better-Auth's own link.
   *
   * **Resolution order**, first hit wins: this option → the caller's `redirectTo` → `<appUrl>/auth/
   * reset-password` → Better-Auth's own URL. `false` is a hard opt-out that a `redirectTo` does not
   * override.
   *
   * Note this is separate from `email.passwordResetLink`, which serves the LEGACY
   * `/users/password/reset-request` flow. Both DEFAULTS point at the same page with `?token=`; what
   * still differs is the fallback for a configured value without a placeholder — `?token=` here, a
   * path segment there. A project using both should point them at the same page, and writing
   * `{token}` in both makes them identical.
   *
   * @default `<appUrl>/auth/reset-password?token={token}`
   * @since 11.38.0
   *
   * @example
   * ```typescript
   * betterAuth: {
   *   emailVerification: {
   *     // A page that reads the token from the path
   *     passwordResetLink: 'https://example.com/auth/reset-password/{token}',
   *   },
   * }
   * ```
   */
  passwordResetLink?: false | string;

  /**
   * Cooldown in seconds between resend requests for the same email address.
   * Prevents abuse by limiting how often verification emails can be resent.
   * Applied per email address in-memory.
   *
   * @default 60
   * @since 11.13.0
   */
  resendCooldownSeconds?: number;

  /**
   * Custom template name for the verification email.
   * The system looks for templates in this order:
   * 1. `<template>-<locale>.ejs` in project templates
   * 2. `<template>.ejs` in project templates
   * 3. `<template>-<locale>.ejs` in nest-server templates (fallback)
   * 4. `<template>.ejs` in nest-server templates (fallback)
   *
   * @default 'email-verification'
   */
  template?: string;
}

/**
 * JWT plugin configuration for Better-Auth
 *
 * **Default (12.16.0):** with `betterAuth.jwt` unset the plugin is on only while cookies are off (`cookies: false`).
 * With cookies (the default) the browser authenticates with the httpOnly session cookie, and `GET /iam/token` would let
 * any script in the page turn it into a portable bearer token. Set `jwt: true` (or an object) for clients that send
 * JWTs next to the cookie (a native app, a frontend on another site); `jwt: false` / `{ enabled: false }` switches it off.
 */
export interface IBetterAuthJwtConfig {
  /**
   * Whether JWT plugin is enabled. An object without `enabled: false` switches the plugin on.
   * @default true when the object is given (an unset betterAuth.jwt is on only while cookies are off)
   */
  enabled?: boolean;

  /**
   * JWT expiration time
   * @default '15m'
   */
  expiresIn?: string;

  /**
   * Rotation of the key the JWTs are signed with (12.20.0). Without it one key signs until somebody replaces it.
   */
  jwks?: {
    /**
     * Seconds a rotated key still verifies the JWTs it signed. Must be longer than the longest lifetime of a JWT
     * (`expiresIn`), or clients are signed out before their JWT expires. With more than 75 stored keys, superseded ones
     * verify for half the `rotationInterval` at most, but at least for a day or this period, whichever is shorter.
     * @default 2592000 (30 days, Better-Auth's default)
     */
    gracePeriod?: number;

    /**
     * Seconds after which the signing key is replaced; the new key is minted up to an hour before the old one expires
     * and signs from then on. The upkeep runs at boot and every 15 minutes: keys without an expiry get one, retired
     * keys are deleted, with more than 75 keys the superseded ones too. Keep the interval at an hour or more. The boot
     * stops when gracePeriod / rotationInterval exceeds 50, because Better-Auth reads at most 100 keys.
     * @default undefined (no rotation)
     */
    rotationInterval?: number;
  };
}

/**
 * Passkey/WebAuthn plugin configuration for Better-Auth
 *
 * **Auto-Detection from baseUrl:** When `passkey: true` is set and `baseUrl` is configured,
 * the following values are auto-detected:
 * - `rpId`: Derived from baseUrl hostname (e.g., 'example.com')
 * - `origin`: Derived from baseUrl (e.g., 'https://api.example.com')
 * - `trustedOrigins`: Derived from baseUrl (e.g., ['https://api.example.com'])
 *
 * **Graceful Degradation:** If auto-detection fails and values are not explicitly set,
 * Passkey is automatically disabled with a warning. Other auth methods continue to work.
 *
 * @see https://www.better-auth.com/docs/plugins/passkey
 *
 * @example
 * ```typescript
 * // RECOMMENDED: Use auto-detection
 * betterAuth: {
 *   baseUrl: process.env.BASE_URL, // e.g., 'https://api.example.com'
 *   passkey: true, // Auto-detects rpId, origin, trustedOrigins
 * }
 *
 * // Explicit configuration (overrides auto-detection)
 * betterAuth: {
 *   passkey: {
 *     rpId: 'example.com',
 *     origin: 'https://app.example.com',
 *     rpName: 'My App',
 *   },
 *   trustedOrigins: ['https://app.example.com'],
 * }
 * ```
 */
export interface IBetterAuthPasskeyConfig {
  /**
   * Authenticator attachment preference.
   * - 'platform': Built-in authenticators (Touch ID, Face ID, Windows Hello)
   * - 'cross-platform': External authenticators (YubiKey, security keys)
   * - undefined: Allow both (default, platform preferred)
   * @default undefined (both allowed)
   */
  authenticatorAttachment?: 'cross-platform' | 'platform';

  /**
   * Where to store WebAuthn challenges.
   * - 'database': Store in MongoDB with TTL (default, works everywhere including cross-origin and JWT mode)
   * - 'cookie': Store in httpOnly cookie (requires session cookies and same-origin setup)
   *
   * Use 'cookie' only when:
   * - You want to avoid database writes for challenges
   * - You have a same-origin setup (frontend and API on same domain/port)
   * - You are NOT using JWT mode
   *
   * @default 'database'
   */
  challengeStorage?: 'cookie' | 'database';

  /**
   * TTL in seconds for database-stored challenges.
   * Only used when challengeStorage is 'database'.
   * @default 300 (5 minutes)
   */
  challengeTtlSeconds?: number;

  /**
   * Whether passkey authentication is enabled.
   * @default true (when config block is present)
   */
  enabled?: boolean;

  /**
   * Origin URL for WebAuthn.
   *
   * **Auto-detected** from `baseUrl` if not set (e.g., 'https://api.example.com').
   *
   * @example 'http://localhost:3000' or 'https://api.example.com'
   */
  origin?: string;

  /**
   * Resident key (discoverable credential) requirement.
   * - 'required': Must create discoverable credential
   * - 'preferred': Prefer discoverable, but allow non-discoverable (default)
   * - 'discouraged': Prefer non-discoverable credentials
   * @default 'preferred'
   */
  residentKey?: 'discouraged' | 'preferred' | 'required';

  /**
   * Relying Party ID (usually the domain without protocol).
   *
   * **Auto-detected** from `baseUrl` hostname if not set (e.g., 'example.com').
   *
   * @example 'localhost' or 'example.com'
   */
  rpId?: string;

  /**
   * Relying Party Name (displayed to users)
   * e.g. 'My Application'
   */
  rpName?: string;

  /**
   * User verification requirement.
   * - 'required': Always require biometric/PIN verification (most secure)
   * - 'preferred': Request verification if available (default)
   * - 'discouraged': Skip verification for faster auth (least secure)
   *
   * With 'required', a passkey response without user verification is refused at registration and sign-in. Takes effect
   * since 12.3.1, as do `authenticatorAttachment` and `residentKey`: before, the three reached the passkey plugin where
   * it never reads them.
   * @default 'preferred'
   */
  userVerification?: 'discouraged' | 'preferred' | 'required';

  /**
   * Key of Better-Auth's WebAuthn challenge cookie. Better-Auth puts its cookie prefix in front of it
   * (`iam.better-auth-passkey` by default); with database challenge storage the server reads the token from that
   * cookie and maps it to the `challengeId` it returns instead.
   * @default 'better-auth-passkey'
   */
  webAuthnChallengeCookie?: string;
}

/**
 * Interface for Better-Auth rate limiting configuration
 *
 * **Environment Variables:**
 * - `RATE_LIMIT_ENABLED` - Set to 'false' to disable
 * - `RATE_LIMIT_MAX` - Maximum requests per window
 * - `RATE_LIMIT_WINDOW_SECONDS` - Window duration
 *
 * @example
 * ```typescript
 * rateLimit: {
 *   enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
 *   max: parseInt(process.env.RATE_LIMIT_MAX || '10', 10),
 * },
 * ```
 */
export interface IBetterAuthRateLimit {
  /**
   * Whether rate limiting is enabled.
   *
   * Follows the "presence implies enabled" pattern: providing a `rateLimit` object at all — even
   * `{}` — turns the limiter ON, and only an explicit `enabled: false` keeps it off while letting
   * you pre-configure the rest. Omitting `rateLimit` entirely leaves it off.
   *
   * @default true when a `rateLimit` object is present, false when it is absent
   */
  enabled?: boolean;

  /**
   * Maximum number of requests within the time window
   * @default 10
   */
  max?: number;

  /**
   * Maximum number of distinct counters this limiter may hold — the bound on the keyspace a
   * caller can create, since both parts of a counter key are caller-influenced.
   *
   * It means slightly different things per store, because the two have different pressures:
   * - **In-memory store**: live entries in the process. Beyond it, expired entries are evicted
   *   first; if everything is still live, new keys fold into shared coarse counters.
   * - **Redis store** (`redis` configured): NEW counters per window, across all replicas. Beyond
   *   it, further new keys fold into the same coarse counters until the window rolls over.
   *
   * Either way, saturation degrades towards a COARSER limit — unrelated clients then share a
   * counter and are throttled earlier than their own traffic warrants — never towards no limit.
   *
   * Only Better-Auth exposes this knob. The Legacy Auth limiter has no equivalent config key and
   * uses the same `10000` default on both stores.
   *
   * @default 10000
   */
  maxEntries?: number;

  /**
   * Custom message when rate limit is exceeded
   * default: 'Too many requests, please try again later.'
   */
  message?: string;

  /**
   * Endpoints to skip rate limiting entirely, matched as whole path segments.
   * default: ['/session', '/callback', '/features'] (`/features` since 12.15.4); a list set here replaces it
   */
  skipEndpoints?: string[];

  /**
   * Endpoints to apply stricter rate limiting (e.g., sign-in, sign-up), matched as whole path segments.
   * These endpoints will have half the max requests.
   * default: ['/sign-in', '/sign-up', '/request-password-reset', '/forget-password', '/forgot-password',
   * '/reset-password', '/change-password', '/two-factor/send-otp', '/two-factor/verify-otp'] (the two-factor code
   * routes since 12.20.1); a list set here replaces it
   */
  strictEndpoints?: string[];

  /**
   * Time window in seconds
   * default: 60 (1 minute)
   */
  windowSeconds?: number;
}

/**
 * Sign-up checks configuration for Better-Auth
 *
 * Controls which fields are required during sign-up.
 * This is useful for enforcing terms acceptance, age verification, etc.
 *
 * **Enabled by Default:** Sign-up checks are enabled by default with
 * `requiredFields: ['termsAndPrivacyAccepted']`.
 *
 * Accepts:
 * - `undefined`: Enabled with defaults (`termsAndPrivacyAccepted` required)
 * - `true` or `{}`: Enable with defaults (same as undefined)
 * - `{ requiredFields: [...] }`: Enable with custom required fields
 * - `false` or `{ enabled: false }`: Disable sign-up checks entirely
 *
 * @since 11.13.0
 *
 * @example
 * ```typescript
 * // Default: termsAndPrivacyAccepted is required
 * betterAuth: {}
 *
 * // Custom required fields
 * betterAuth: {
 *   signUpChecks: {
 *     requiredFields: ['termsAndPrivacyAccepted', 'ageConfirmed'],
 *   }
 * }
 *
 * // Disable sign-up checks (no fields required)
 * betterAuth: {
 *   signUpChecks: false,
 * }
 * ```
 */
export interface IBetterAuthSignUpChecksConfig {
  /**
   * Whether sign-up checks are enabled.
   * @default true (enabled by default when BetterAuth is active)
   */
  enabled?: boolean;

  /**
   * Fields that must be provided and truthy during sign-up.
   * If a required field is missing or falsy, sign-up will fail.
   *
   * @default ['termsAndPrivacyAccepted']
   *
   * @example ['termsAndPrivacyAccepted', 'ageConfirmed', 'newsletterOptIn']
   */
  requiredFields?: string[];
}

/**
 * Interface for better-auth social provider configuration
 *
 * **Enabled by default:** A social provider is automatically enabled when
 * both `clientId` and `clientSecret` are provided. You only need to set
 * `enabled: false` to explicitly disable a configured provider.
 *
 * **Environment Variables (convention):**
 * - `SOCIAL_GOOGLE_CLIENT_ID`, `SOCIAL_GOOGLE_CLIENT_SECRET`
 * - `SOCIAL_GITHUB_CLIENT_ID`, `SOCIAL_GITHUB_CLIENT_SECRET`
 * - `SOCIAL_APPLE_CLIENT_ID`, `SOCIAL_APPLE_CLIENT_SECRET`
 * - `SOCIAL_MICROSOFT_CLIENT_ID`, `SOCIAL_MICROSOFT_CLIENT_SECRET`, `SOCIAL_MICROSOFT_TENANT_ID`
 *
 * **Provider options (since 12.10.0):** every further key reaches the Better-Auth provider unchanged, so each
 * provider's own options are set right here: Microsoft's `tenantId`, Google's `hd` and `accessType`, `scope`,
 * `prompt`, `mapProfileToUser` and so on. Before 12.10.0 they were dropped without a word.
 *
 * @example
 * ```typescript
 * // Via environment variables (recommended)
 * google: {
 *   clientId: process.env.SOCIAL_GOOGLE_CLIENT_ID || '',
 *   clientSecret: process.env.SOCIAL_GOOGLE_CLIENT_SECRET || '',
 * },
 *
 * // Provider is explicitly disabled despite having credentials
 * github: { clientId: '...', clientSecret: '...', enabled: false }
 *
 * // Microsoft Entra ID: the organization's own tenant, identity only (no Graph scope, no refresh token)
 * microsoft: {
 *   clientId: process.env.SOCIAL_MICROSOFT_CLIENT_ID || '',
 *   clientSecret: process.env.SOCIAL_MICROSOFT_CLIENT_SECRET || '',
 *   tenantId: process.env.SOCIAL_MICROSOFT_TENANT_ID,
 *   disableDefaultScope: true,
 *   scope: ['openid', 'profile', 'email'],
 *   disableProfilePhoto: true,
 * },
 * ```
 */
export interface IBetterAuthSocialProvider {
  /**
   * Any further option of the Better-Auth provider, handed on unchanged (since 12.10.0). The keys declared below keep
   * their meaning; `enabled` is the framework's own and is not handed on.
   * @see https://www.better-auth.com/docs/authentication/social-sign-in
   */
  [option: string]: unknown;

  /**
   * OAuth client ID
   */
  clientId: string;

  /**
   * OAuth client secret
   */
  clientSecret: string;

  /**
   * Sends the provider's default scopes only when `false` or unset. `true` asks for exactly what `scope` lists, for
   * example `['openid', 'profile', 'email']` to keep a Microsoft sign-in free of `User.Read` and `offline_access`.
   * @default false
   */
  disableDefaultScope?: boolean;

  /**
   * Whether a client may NOT sign in or link an account with an id token it submits itself (`POST /iam/sign-in/social`
   * or `/iam/link-social` with `idToken`), answered with `ID_TOKEN_NOT_SUPPORTED`.
   *
   * On by default since 12.11.0: Better-Auth verifies such a token's signature, audience and expiry and asks the
   * provider nothing, so an id token kept from an earlier sign-in (`/iam/get-access-token` hands it out) signed its
   * owner in again for its whole lifetime — about an hour at Microsoft — after the provider had withdrawn the
   * assignment or role. The redirect flow (`signIn.social` with a `callbackURL`) never uses it. Native apps and Google
   * One Tap send the provider's id token themselves and need `false`. Only `false` opens it; any other value keeps it
   * closed.
   * @default true
   */
  disableIdTokenSignIn?: boolean;

  /**
   * Whether a first sign-in through this provider may create an account.
   *
   * Unset, the provider follows `betterAuth.emailAndPassword.disableSignUp`: with that set to `true` (since 12.3.0)
   * nobody gets a new account through any provider, while existing users keep signing in. `false` opens sign-up
   * through this provider although `disableSignUp` closes it otherwise; `true` closes it for this provider alone.
   * Only a boolean counts: any other value follows `emailAndPassword.disableSignUp`.
   * @default emailAndPassword.disableSignUp
   */
  disableSignUp?: boolean;

  /**
   * Whether this provider is enabled.
   * Defaults to true when clientId and clientSecret are provided.
   * Set to false to explicitly disable this provider.
   * @default true (when credentials are configured)
   */
  enabled?: boolean;

  /**
   * The `prompt` parameter for every authorization request of this provider (`'select_account'`, `'consent'`,
   * `'login'`, `'none'`). One request can set its own through `additionalParams` on `/sign-in/social`, which is how a
   * silent attempt (`{ prompt: 'none' }`) and an interactive sign-in share one provider.
   */
  prompt?: string;

  /**
   * Scopes to request in addition to the provider's defaults, or instead of them with `disableDefaultScope: true`.
   *
   * A string is split on commas and whitespace (`'openid profile email'`, `'openid,profile,email'`), because
   * `NSC__BETTER_AUTH__SOCIAL_PROVIDERS__<PROVIDER>__SCOPE` arrives as a string: the `NSC__*` reader converts only
   * `true`, `false` and numbers (since 12.10.0). Any other value (the object indexed `…__SCOPE__0` variables build, the
   * `0` an empty `…__SCOPE=` becomes) is dropped with an error at boot, and the provider asks for its default scopes;
   * with `disableDefaultScope: true` it then asks for none, which the provider refuses.
   */
  scope?: string | string[];

  /**
   * Microsoft Entra ID: the tenant to sign in through, by its directory id. Unset, Better-Auth uses `common`, which
   * admits accounts of every organization and personal Microsoft accounts. A verified domain works for the redirect
   * flow only: sign-in with an `idToken` compares the token's issuer with `<authority>/<tenantId>/v2.0`, and Microsoft
   * writes the id there.
   */
  tenantId?: string;
}

/**
 * Session lifetime of Better-Auth (`betterAuth.session`, 12.11.0).
 */
export interface IBetterAuthSessionConfig {
  /**
   * Whether a session is extended while it is used. Better-Auth renews its expiry once per day of use (`updateAge`).
   * `false`: the session ends `expiresInHours` after the sign-in, used or not (Better-Auth's `disableSessionRefresh`).
   * Only `false` switches the extension off.
   * @default true
   */
  extendOnUse?: boolean;

  /**
   * Lifetime of a session in hours, counted from the sign-in (with `extendOnUse`, from the last extension). A value
   * that is not a positive number is ignored with a warning and the default applies — never "unlimited".
   * @default 168 (7 days, Better-Auth's default)
   */
  expiresInHours?: number;
}

/**
 * Two-factor authentication plugin configuration for Better-Auth
 *
 * **Enabled by Default:** 2FA is enabled by default when BetterAuth is active.
 * Users can optionally set up 2FA for their accounts.
 * Set `twoFactor: false` or `twoFactor: { enabled: false }` to disable.
 *
 * **Environment Variables:**
 * - `TWO_FACTOR_APP_NAME` - App name shown in authenticator apps
 * - `TWO_FACTOR_ENABLED` - Set to 'true' to enable (default: true)
 */
export interface IBetterAuthTwoFactorConfig {
  /**
   * Account lockout after failed second factors (12.20.1), Better-Auth's own: consecutive failed verifications during
   * sign-in, across challenges and factors (app code, e-mail code, backup code), lock the account for a while, and a
   * successful one resets the count. **On by default** with Better-Auth's values; `true` / `{}` keeps them. Since
   * 12.20.1 it applies to users with the e-mail code alone too (the framework gives them the two-factor record the
   * lockout is kept on). `false` / `{ enabled: false }` switches it off and is reported at boot; an unreadable value
   * takes its default — never "no lockout".
   *
   * @default { enabled: true, maxFailedAttempts: 10, durationSeconds: 900 }
   */
  accountLockout?: boolean | IBetterAuthTwoFactorAccountLockoutConfig;

  /**
   * App name shown in authenticator apps.
   * This appears in Google Authenticator, Authy, etc.
   *
   * **Environment Variable:** `TWO_FACTOR_APP_NAME`
   *
   * @default 'Nest Server'
   * @example 'My Application'
   */
  appName?: string;

  /**
   * Backup codes (12.20.1): how many a user gets and how long each is, for the authenticator app and the e-mail code
   * alike. A user who enables the e-mail code gets them in the answer of `two-factor/enable`, as with the app;
   * `two-factor/generate-backup-codes` replaces them. Values below the defaults are refused with a boot warning — a
   * shorter code is easier to guess.
   *
   * @default { amount: 10, length: 10 }
   */
  backupCodes?: IBetterAuthTwoFactorBackupCodesConfig;

  /**
   * Whether 2FA is enabled.
   * @default true (enabled by default when BetterAuth is active)
   */
  enabled?: boolean;

  /**
   * Sign-in codes by e-mail as a second factor, off unless configured (12.20.1).
   *
   * Boolean Shorthand, presence implies enabled: `true` / `{}` switches it on with the defaults,
   * `false` / `{ enabled: false }` or absent leaves it off — an existing project sees no change.
   *
   * On, Better-Auth's `two-factor/send-otp` and `two-factor/verify-otp` work: a user enables 2FA with
   * `POST <basePath>/two-factor/enable` `{ password, method: 'otp' }`, and every sign-in then asks for a code the
   * framework mails through the mail path of the e-mail verification (`two-factor-otp[-<locale>].ejs`, project
   * template first, or the Brevo template `brevoTemplateId`; override
   * `CoreBetterAuthEmailVerificationService.sendTwoFactorOtpEmail()`). The code is stored encrypted with the
   * Better-Auth secret, never in plain text (Better-Auth's own default); each code allows `allowedAttempts` (5)
   * attempts, then the user requests a new one. `send-otp` and `verify-otp` are in the default
   * `betterAuth.rateLimit.strictEndpoints`.
   *
   * **Lockout and backup codes for e-mail-only users.** Better-Auth keeps no two-factor record for a user who enables
   * `method: 'otp'`, and its account lockout and backup codes live on that record. The framework creates it when the
   * e-mail code is enabled (an unverified record: no authenticator app is offered) and answers
   * `{ method: 'otp', backupCodes: [...] }`; a user without one (enabled before 12.20.1, or through a project's own
   * plugin) gets it at the next `send-otp`. A locked account gets no code mailed.
   *
   * **Security:** an e-mail code is only as strong as the mailbox. Whoever controls the mailbox can also reset the
   * password, so for such a user the mailbox alone is the account. That is why a user who set up an authenticator
   * app is not offered the e-mail code (`offerToTotpUsers`).
   *
   * Environment: `NSC__BETTER_AUTH__TWO_FACTOR__OTP__ENABLED=true`, `…__OTP__PERIOD`, `…__OTP__DIGITS`.
   *
   * @default undefined (off)
   */
  otp?: boolean | IBetterAuthTwoFactorOtpConfig;

  /**
   * Codes from an authenticator app (TOTP), on unless switched off (12.20.1).
   *
   * `false` / `{ enabled: false }` turns the authenticator app off — `two-factor/enable` with `method: 'totp'`,
   * `get-totp-uri` and `verify-totp` are
   * refused, and the sign-in no longer offers it to users who set one up (backup codes keep working). Only together
   * with `otp`: with neither method the boot stops, because every user with 2FA would be left with backup codes
   * alone. Switch `twoFactor` off instead.
   *
   * @default true
   */
  totp?: boolean | { enabled?: boolean };
}

/**
 * E-mail sign-in codes as a second factor (`betterAuth.twoFactor.otp`, 12.20.1). An unreadable value takes its
 * default with a boot warning — never "unlimited", never a shorter code.
 */
export interface IBetterAuthTwoFactorOtpConfig {
  /**
   * Attempts per code, 1 to 10; then the user requests a new code. Better-Auth's default.
   *
   * @default 5
   */
  allowedAttempts?: number;

  /**
   * Brevo transactional template for the code mail. Without it the mail goes through `EmailService` with the
   * `two-factor-otp[-<locale>].ejs` template. A Brevo send that fails (resolves to `null`) falls back to SMTP.
   * Template variables: `appName`, `code`, `expiresInMinutes`, `name`.
   *
   * @default undefined (SMTP/EJS)
   */
  brevoTemplateId?: number;

  /**
   * Number of digits of a code, 6 to 10.
   *
   * @default 6
   */
  digits?: number;

  /**
   * Whether e-mail codes are on. Only `true` or `false`; any other value leaves them off with a warning.
   *
   * @default true (when the `otp` object is present)
   */
  enabled?: boolean;

  /**
   * Whether a user who set up an authenticator app (a verified TOTP secret) is offered the e-mail code as well.
   * Off by default: for such a user the e-mail code would replace the app by the mailbox, which also receives the
   * password reset. Off, the sign-in response lists only `totp` for them and `two-factor/send-otp` mails no code.
   * While `totp` is switched off, every user with 2FA is offered the e-mail code (they have no other factor).
   *
   * @default false
   */
  offerToTotpUsers?: boolean;

  /**
   * How long a code is valid, in minutes (more than 0, at most 60).
   *
   * @default 3
   */
  period?: number;
}

/**
 * Better-Auth's account lockout after failed second factors (`betterAuth.twoFactor.accountLockout`, 12.20.1).
 */
export interface IBetterAuthTwoFactorAccountLockoutConfig {
  /**
   * How long the account stays locked, in seconds (60 to 86400).
   *
   * @default 900
   */
  durationSeconds?: number;

  /**
   * Whether the lockout is enforced. Only `false` switches it off (reported at boot).
   *
   * @default true
   */
  enabled?: boolean;

  /**
   * Consecutive failed verifications before the account is locked (1 to 100).
   *
   * @default 10
   */
  maxFailedAttempts?: number;
}

/**
 * Backup codes of the two-factor plugin (`betterAuth.twoFactor.backupCodes`, 12.20.1).
 */
export interface IBetterAuthTwoFactorBackupCodesConfig {
  /**
   * How many codes a user gets (10 to 50).
   *
   * @default 10
   */
  amount?: number;

  /**
   * Characters per code (10 to 32), letters and digits, written with a dash in the middle.
   *
   * @default 10
   */
  length?: number;
}

/**
 * Interface for additional user fields in Better-Auth
 * @see https://www.better-auth.com/docs/concepts/users-accounts#additional-fields
 */
export interface IBetterAuthUserField {
  /**
   * Default value for the field
   */
  defaultValue?: unknown;

  /**
   * Database field name (if different from key)
   */
  fieldName?: string;

  /**
   * Whether a client may supply this field's value via Better-Auth's native input parsing
   * (sign-up create / update-user).
   *
   * When `false`, Better-Auth rejects client-supplied values: it throws `FIELD_NOT_ALLOWED`
   * on the update-user route and silently substitutes the server-side default on sign-up.
   * Use this to mark server-managed fields that must never be set from client input.
   *
   * @default true (Better-Auth default when omitted)
   */
  input?: boolean;

  /**
   * Whether this field is required
   */
  required?: boolean;

  /**
   * Field type
   */
  type: BetterAuthFieldType;
}

/**
 * Size limits for the two body parsers NestJS registers globally (`application/json` and
 * `application/x-www-form-urlencoded`).
 *
 * @see IServerOptions.bodyParser
 * @since 11.42.4
 */
export interface IBodyParserConfig {
  /**
   * Limit for `application/json` bodies — REST and GraphQL alike, since Apollo reads the body the
   * global parser produced.
   *
   * A number is bytes; a string is a size such as `'500kb'` or `'2mb'` (1024-based, units
   * `b` / `kb` / `mb` / `gb`, case-insensitive).
   *
   * @default '100kb' (body-parser's own default — unset leaves the parser untouched)
   */
  json?: IBodyParserTypeConfig;

  /**
   * Limit for `application/x-www-form-urlencoded` bodies. Same value format as `json`.
   *
   * Configured separately on purpose: form posts rarely need more, and raising one limit should not
   * silently raise the other.
   *
   * @default '100kb' (body-parser's own default — unset leaves the parser untouched)
   */
  urlencoded?: IBodyParserTypeConfig;
}

/**
 * Settings for one body parser.
 *
 * @see IBodyParserConfig
 * @since 11.42.4
 */
export interface IBodyParserTypeConfig {
  /**
   * Maximum body size: bytes as a number, or a size string such as `'2mb'`.
   *
   * A value that is not a positive size (`0`, negative, `NaN`, `'lots'`) is REJECTED with an error
   * log and the parser keeps its default — it never becomes "no limit". The parser runs before
   * authentication, so an unbounded limit would be an unbounded pre-auth allocation.
   */
  limit?: number | string;
}

/**
 * Interface for Error Code module configuration
 *
 * Controls how the ErrorCodeModule is registered and configured.
 *
 * @since 11.9.0
 */
export interface IErrorCode {
  /**
   * Additional error registry to merge with core LTNS_* errors
   *
   * Use this to add project-specific error codes with a custom prefix.
   *
   * @example
   * ```typescript
   * const ProjectErrors = {
   *   ORDER_NOT_FOUND: {
   *     code: 'PROJ_0001',
   *     message: 'Order not found',
   *     translations: { de: 'Bestellung nicht gefunden.', en: 'Order not found.' }
   *   }
   * } as const satisfies IErrorRegistry;
   *
   * errorCode: {
   *   additionalErrorRegistry: ProjectErrors,
   * }
   * ```
   */
  additionalErrorRegistry?: Record<
    string,
    {
      code: string;
      message: string;
      translations: { [locale: string]: string; de: string; en: string };
    }
  >;

  /**
   * Automatically register the ErrorCodeModule in CoreModule
   *
   * Set to `false` to disable auto-registration and provide your own
   * ErrorCodeModule with custom controller and/or service.
   *
   * @default true
   *
   * @example
   * ```typescript
   * // In config.env.ts - disable auto-registration
   * errorCode: {
   *   autoRegister: false,
   * }
   *
   * // In server.module.ts - import your custom module
   * @Module({
   *   imports: [
   *     CoreModule.forRoot(...),
   *     ErrorCodeModule.forRoot(), // Your custom module
   *   ],
   * })
   * ```
   */
  autoRegister?: boolean;
}

/**
 * Interface for the file module (GridFS)
 *
 * All three knobs take PLAIN ROLE STRINGS, not `RoleEnum` members, because
 * `@Roles()` itself is `(...roles: string[])`. A project may therefore gate the
 * routes with its own role names (`'company-admin'`, `'editor'`) exactly as it
 * would in a hand-written `@Roles()` call — see `RoleEnum` for the system roles
 * (`S_USER`, `S_VERIFIED`, …) that keep their special meaning.
 *
 * The defaults are deliberately restrictive: a single GridFS bucket is shared by
 * every feature of the consuming project, and the ids identifying its blobs are
 * ObjectIds — not secrets. Widening any of these is a decision the project owner
 * has to make explicitly, and it belongs in `config.env.ts` where it is
 * reviewable, rather than in a decorator override where it is not.
 *
 * ROLES ARE THE COARSE FILTER ONLY. They answer "may this caller reach the
 * route at all", never "may this caller have THIS file". For per-file rules —
 * owner, tenant, published-flag — override `CoreFileService.checkRights()`,
 * which receives the `currentUser` and the resolved file metadata.
 *
 * ⚠ With `multiTenancy` active, a non-system role is validated against
 * `membership.role` rather than `user.roles` (see `CoreTenantGuard`). Since
 * GridFS is accessed through the native driver, `mongooseTenantPlugin` never
 * runs on `fs.files` — the bucket is NOT tenant-scoped. A per-tenant rule must
 * therefore be expressed in `checkRights()`, not by a role name alone.
 */
export interface IFileImageVariantsConfig {
  /**
   * `false` switches it off although the block is there.
   * @default true (presence implies enabled)
   */
  enabled?: boolean;

  /**
   * Memory in bytes the finished variants may use together, per process. The least recently used go first.
   * @default 33554432 (32 MB)
   */
  maxCacheBytes?: number;

  /**
   * Longest time in seconds one conversion may take.
   * @default 10
   */
  maxConversionSeconds?: number;

  /**
   * Memory in bytes one image may need while it is decoded, if it cannot be read line by line (progressive JPEG,
   * interlaced PNG, WebP, a photo rotated by its EXIF data). A larger one is delivered as stored.
   * @default 50331648 (48 MB)
   */
  maxDecodeBytes?: number;

  /**
   * Largest image, in pixels, that is converted. Two limits are fixed, because no setting makes them harmless: a row of
   * more than 64 KB (a very wide image) and a variant of more than 5 million pixels (a very tall one, or a width above
   * about 2700 for an ordinary photo) are delivered as stored.
   * @default 50000000
   */
  maxPixels?: number;

  /**
   * Largest stored file, in bytes, that is read for a conversion.
   * @default 10485760 (10 MB)
   */
  maxSourceBytes?: number;

  /**
   * Images that may wait for their turn (one is processed at a time). Further requests get the stored file at once.
   * @default 40
   */
  maxWaiting?: number;

  /**
   * Longest time in milliseconds a request waits for its image, the queue included. Then it gets the stored file; the
   * conversion goes on, and the next request finds the result.
   * @default 5000
   */
  maxWaitMs?: number;

  /**
   * WebP quality from 1 to 100.
   * @default 82
   */
  quality?: number;

  /**
   * Longest time in milliseconds `getImageSizeInTime()` waits for the dimensions of an image.
   * @default 1500
   */
  sizeTimeoutMs?: number;

  /**
   * Widths an image may be requested in: 1 to 20 whole numbers from 1 to 4096. A fixed list on purpose — a free number
   * would let anybody make the server compute thousands of versions of one image.
   * @default [160, 320, 640, 960, 1280, 1920]
   */
  widths?: number[];
}

export interface IFileConfig {
  /**
   * WHICH PROJECT CLASS this deployment is — the per-file rule, as a declaration instead of code.
   *
   * The role knobs below are the coarse audience filter ("may this caller reach the route at all").
   * They cannot express "…but only their own", because that sentence needs data. That is what
   * `CoreFileService.checkRights()` is for — and shipping it only as an `@example` to copy went wrong
   * twice in this framework's own history, both times permissively. So the four shapes are presets:
   *
   * | value             | project class                                                    |
   * |-------------------|------------------------------------------------------------------|
   * | `'custom'`        | you override `checkRights()` yourself — **the default**, the framework abstains |
   * | `'public'`        | open: anyone may read and write; the role gate is the whole policy |
   * | `'authenticated'` | login-restricted: every signed-in user may use every file         |
   * | `'owner'`         | per-user: only the uploader, plus ADMIN                           |
   * | `'tenant'`        | per-tenant: only within one's own validated tenant, plus ADMIN    |
   *
   * `'owner'` and `'tenant'` read `metadata.ownerId` / `metadata.tenantId`, which the service STAMPS
   * as it writes once one of them is active — so an upload through `CoreFileService` is authorizable
   * without any project code. Files written BEFORE the preset was enabled carry no such metadata and
   * are therefore ADMIN-only; that is the fail-closed direction, and a one-off backfill fixes it.
   *
   * Two things this setting never does: it never overrides an explicit `checkRights()` override (the
   * override IS the rule), and it never widens the role gate. `'public'` still requires
   * `downloadRoles: [S_EVERYONE]` — declaring the class and opening the gate are two decisions on
   * purpose.
   *
   * An UNKNOWN value resolves to `'owner'`, not to `'custom'`: a typo means somebody believes they
   * have an ownership rule, and confirming that belief is the one error that cannot be seen from
   * outside.
   *
   * @default 'custom'
   * @since 11.35.0
   */
  access?: 'authenticated' | 'custom' | 'owner' | 'public' | 'tenant';

  /**
   * Roles allowed to DELETE files (`deleteFile` mutation).
   *
   * Kept separate from `uploadRoles` on purpose: "everyone signed in may upload"
   * is a common and reasonable policy, "everyone signed in may delete anyone's
   * file" almost never is.
   *
   * @default ['admin']
   */
  deleteRoles?: string[];

  /**
   * Browser caching of file downloads (`GET /files/id/:id`, `GET /files/:filename`).
   *
   * - `'none'`: `Cache-Control: private, no-store` — nothing is kept, every view reads the store again.
   * - `'revalidate'`: `Cache-Control: private, no-cache` plus `ETag` — the browser keeps the file but asks
   *   again on every use; the request runs the full role and rights check and is answered `304 Not Modified`
   *   without reading the store. Recommended for image-heavy apps: it removes most store reads (S3 sockets)
   *   while every view stays authorized. Shared caches stay excluded (`private`). Note that the browser then
   *   stores authorized file content on the device.
   *
   * Both modes send a weak `ETag` (`W/"<file id>"`) and answer a matching `If-None-Match` with 304.
   * @default 'none'
   * @since 12.8.9
   */
  downloadCaching?: 'none' | 'revalidate';

  /**
   * Time in milliseconds a download stream from `CoreFileService.getFileStream()` / `getFileStreamByName()` may
   * go without ANY read progress before it is destroyed, releasing the file handle (filesystem) or the cursor
   * (GridFS) it holds. Protects against a stream piped with a bare `stream.pipe(res)` to a client that aborts,
   * and a stream obtained and never read. A slow reader that keeps reading is never cut off. S3 streams use
   * `s3.downloadIdleTimeoutMs`. A non-positive or non-numeric value uses the default.
   * @default 30000
   * @since 12.8.9
   */
  downloadIdleTimeoutMs?: number;

  /**
   * Roles allowed to DOWNLOAD files and read file info
   * (`GET /files/id/:id`, `GET /files/:filename`, `getFileInfo` query).
   *
   * Note for browser-rendered files: an `<img src>` or `<a href>` cannot send an
   * `Authorization` header, so anything stricter than `S_EVERYONE` only works
   * for those tags when the session travels as a cookie.
   *
   * @default ['admin']
   */
  downloadRoles?: string[];

  /**
   * Smaller WebP versions of stored images: `GET /files/id/:id?w=640` and `GET /files/:filename?w=640` answer with the
   * image at most that many pixels wide, `getImageSizeInTime()` of the file service with its dimensions.
   *
   * `true` or an object switches it on. Needs the OPTIONAL peer `sharp`; without it, and whenever an image cannot be
   * converted, the stored file is delivered. The role gate and `checkRights()` decide first, exactly as without `w`.
   * While it is off, `w` is ignored.
   *
   * @default undefined (off)
   * @since 12.24.1
   */
  imageVariants?: boolean | IFileImageVariantsConfig;

  /**
   * Storage driver for CoreFileService. Three equivalent options:
   *
   * - `'s3'`         — an S3-compatible bucket (needs `s3`). The only driver that
   *                    survives horizontal scaling.
   * - `'gridfs'`     — MongoDB GridFS. No extra infrastructure; bytes share the database.
   * - `'filesystem'` — the local disk (`storageDir`). Pod-local: not shared between
   *                    replicas and lost on restart unless the path is a mounted volume.
   *
   * **Set explicitly and it is enforced.** If the chosen store is not available,
   * the boot FAILS rather than falling back — a silent fallback would put files
   * in a store the operator does not believe they are in, with no way to tell
   * afterwards which file went where.
   *
   * **Left unset, it is derived**, most capable first:
   * 1. `'s3'` when `s3.bucket` is configured
   * 2. `'filesystem'` when `database` routes the file metadata to a SQL source — GridFS would put bytes and
   *    metadata into MongoDB. Pod-local: mount `storageDir` as a volume, or configure `s3`
   * 3. `'gridfs'` when a database is configured
   * 4. `'filesystem'` when none is
   *
   * A configured-but-unreachable database is an error in its own right (Mongoose
   * fails the boot), never a reason to fall through to the disk.
   *
   * **Metadata always lives in the database**, whichever driver stores the bytes:
   * filename, content type, length and the custom `metadata` a per-file rule
   * reads have to be queryable. Only a project running without a database at all
   * has to keep its own bookkeeping.
   *
   * Orthogonal to the role knobs above: this decides WHERE the bytes live, they
   * decide WHO may reach them. A per-file rule in `checkRights()` works under
   * every driver — `getRawFileInfo()` checks all metadata stores.
   *
   * @default derived — see above
   */
  storage?: 'filesystem' | 'gridfs' | 's3';

  /**
   * Directory for the `'filesystem'` storage driver.
   *
   * Relative paths resolve against the process working directory. The directory
   * is created on first write.
   *
   * @default 'uploads/files'
   */
  storageDir?: string;

  /**
   * Roles allowed to UPLOAD files (`uploadFile` / `uploadFiles` mutations).
   *
   * This does NOT cover TUS resumable uploads, which are served by their own
   * controller — configure those via `tus.roles`.
   *
   * @default ['admin']
   */
  uploadRoles?: string[];
}

/**
 * Interface for JWT configuration (main and refresh)
 */
export interface IJwt {
  /**
   * Private key
   */
  privateKey?: string;

  /**
   * Public key
   */
  publicKey?: string;

  /**
   * Secret to encrypt the JWT
   * Each secret should be unique and not reused in other environments,
   * also the JWT secret should be different from the Refresh secret!
   */
  secret?: string;

  /**
   * JWT Provider
   * See https://github.com/mikenicholson/passport-jwt/blob/master/README.md#configure-strategy
   */
  secretOrKeyProvider?: (
    request: Record<string, any>,
    rawJwtToken: string,
    done: (err: any, secret: string) => any,
  ) => any;

  /**
   * Alias of secret (for backwards compatibility)
   */
  secretOrPrivateKey?: string;

  /**
   * SignIn Options like expiresIn
   */
  signInOptions?: JwtSignOptions;
}

/**
 * Multi-tenancy configuration for automatic tenant-based data isolation.
 *
 * Follows the "presence implies enabled" pattern:
 * - `undefined`: Feature disabled (no overhead)
 * - `{}`: Feature enabled with defaults
 * - `{ enabled: false }`: Pre-configured but disabled
 *
 * @since 11.20.0
 */
export interface IMultiTenancy {
  /**
   * Explicitly disable multi-tenancy even when config is present.
   * When undefined/true and the config object exists, the feature is enabled.
   * @default true (when config object is present)
   */
  enabled?: boolean;

  /**
   * Model names (NOT collection names) to exclude from tenant filtering.
   *
   * **This is an OFF SWITCH for data isolation, per model.** A listed schema gets no tenant filter at
   * all: every query on it sees every tenant's rows. That is correct for a genuinely global
   * collection, and it is a data leak for anything else.
   *
   * A schema is only affected if it HAS a `tenantId` field — the plugin attaches to no other. So
   * listing a model that declares `tenantId` overrides its author's intent, and since 11.35.0 the
   * plugin logs a warning naming the model when that happens. **Do not list a model just because a
   * `populate()` returns null** — that is the isolation working; scope the reference instead, or
   * confirm the referenced collection really is global.
   *
   * `User` is the one to think hardest about. It belongs here only when users are GLOBAL (one account
   * reaches several tenants, memberships carry the scope). If your users are per-tenant — they have a
   * `tenantId` — listing `User` switches isolation off for the account collection, which is usually
   * the last place you want it off. Earlier versions of this doc suggested `['User', 'Session']` as an
   * example; that suggestion is withdrawn, because it is only right for the global-user model.
   *
   * The membership model (`multiTenancy.membershipModel`, default `TenantMember`) is added
   * automatically and needs no entry — membership is tenant-spanning by design.
   *
   * @default []
   * @example [] // start here; add a model only when you can say why it is global
   */
  excludeSchemas?: string[];

  /**
   * Header name for tenant selection.
   * The header value contains the tenant ID for the current request.
   * @default 'x-tenant-id'
   * @since 11.21.0
   */
  headerName?: string;

  /**
   * Mongoose model name for the membership collection.
   * Must be registered via MongooseModule.forFeature().
   * @default 'TenantMember'
   * @since 11.21.0
   */
  membershipModel?: string;

  /**
   * Whether system admins (RoleEnum.ADMIN) bypass the membership check.
   * When true, admins can access any tenant without being a member.
   * @default true
   * @since 11.21.0
   */
  adminBypass?: boolean;

  /**
   * Custom role hierarchy for tenant membership roles.
   * Keys = role names (stored in membership documents), values = numeric levels.
   * Higher value = more privileges. Multiple roles can share the same level.
   *
   * Hierarchy roles use level comparison: a higher level includes all lower levels.
   * Roles NOT in this config are treated as "normal roles" with exact match semantics.
   *
   * Use `createHierarchyRoles(hierarchy)` to generate type-safe constants for decorators.
   *
   * @default { member: 1, manager: 2, owner: 3 }
   * @since 11.21.0
   *
   * SECURITY: never name a tenant role after a GLOBAL role. `RoleEnum.ADMIN` (`'admin'`) and every
   * other member of `GLOBAL_ONLY_ROLES` is rejected here — a tenant role of that name used to
   * satisfy `@Roles(RoleEnum.ADMIN)` in tenant context, i.e. a customer could grant themselves
   * platform authority. Use a tenant-specific name (`tenantAdmin`, `spaceAdmin`) instead, and
   * declare your own platform-wide roles in {@link globalOnlyRoles}. The boot check refuses a
   * hierarchy that violates this.
   *
   * @example
   * ```typescript
   * // config.env.ts
   * multiTenancy: {
   *   roleHierarchy: { viewer: 1, editor: 2, manager: 2, tenantAdmin: 3, owner: 4 }
   * }
   *
   * // roles.ts
   * import { createHierarchyRoles } from '@lenne.tech/nest-server';
   * export const HR = createHierarchyRoles({ viewer: 1, editor: 2, manager: 2, tenantAdmin: 3, owner: 4 });
   *
   * // resolver.ts
   * @Roles(HR.EDITOR) // requires level >= 2 (editor, manager, tenantAdmin, owner)
   * ```
   */
  roleHierarchy?: Record<string, number>;

  /**
   * Project-defined roles that carry GLOBAL (platform-wide) authority.
   *
   * `RoleEnum.ADMIN` is always treated this way; this option extends the set with your own.
   * A role listed here is ALWAYS resolved against `user.roles` and NEVER against a tenant
   * membership role — no matter what the `X-Tenant-Id` header says.
   *
   * **Why this matters.** Membership roles are customer-assigned free text, and in tenant context
   * required roles are otherwise compared against `membership.role`. Without this list, a global
   * endpoint guarded by `@Roles('auditor')` is reachable by any tenant member whose membership role
   * happens to be `'auditor'` — granted by their own tenant owner, not by you.
   *
   * Declaring a role here is therefore a security statement: "only the platform may grant this".
   * A role that appears BOTH here and in {@link roleHierarchy} fails the boot check, because it
   * would have to be resolved against two different sources at once.
   *
   * @default [] (only RoleEnum.ADMIN is global)
   * @since 11.35.0
   *
   * @example
   * ```typescript
   * multiTenancy: {
   *   roleHierarchy:   { member: 1, tenantAdmin: 2, owner: 3 },  // per tenant
   *   globalOnlyRoles: ['auditor', 'support'],                    // platform-wide
   * }
   * ```
   */
  globalOnlyRoles?: string[];

  /**
   * Refuse membership roles that are not declared anywhere (deny by default).
   *
   * When `true`, `addMember()` / `updateMemberRole()` accept only roles present in
   * {@link roleHierarchy} or {@link additionalMembershipRoles}. When `false` (default, backward
   * compatible), any non-reserved string is accepted.
   *
   * An undeclared membership role can never GRANT anything either way — the guards only match
   * declared tenant roles — but with this on, the mistake surfaces as a 400 at assignment time
   * instead of as a membership that silently authorizes nothing.
   *
   * @default false
   * @since 11.35.0
   */
  strictMembershipRoles?: boolean;

  /**
   * Membership roles that are valid but carry no hierarchy level (exact-match roles).
   *
   * Only consulted when {@link strictMembershipRoles} is `true`. Use it for roles like `'auditor'`
   * that are meaningful per tenant but do not sit in the level ordering.
   *
   * @default []
   * @since 11.35.0
   */
  additionalMembershipRoles?: string[];

  /**
   * TTL in milliseconds for the tenant guard's in-memory membership cache.
   * The cache avoids repeated DB lookups when the same user accesses the same tenant.
   * Set to 0 to disable caching (useful for testing or security-critical deployments).
   *
   * **Important:** This cache is process-local. In horizontally scaled deployments
   * (multiple server instances), membership changes on one instance are not reflected
   * on other instances until the TTL expires. For security-sensitive deployments,
   * reduce the TTL or set to 0 to disable.
   *
   * Note: `CoreBetterAuthUserMapper` has an independent 15-second user cache for
   * roles and verified status. Both caches affect revocation latency. To control both,
   * set this to 0 and override `USER_CACHE_TTL_MS` in a custom mapper.
   *
   * @default 30000 (30 seconds)
   * @since 11.21.1
   */
  cacheTtlMs?: number;

  /**
   * Whether a tenant may be used at all — the hook that makes a DEACTIVATED tenant stop working.
   *
   * The tenant guard validates a membership and nothing else, so without this a tenant a project
   * switched off keeps working for every member, every API token and every request without a tenant
   * header. Asked after the membership check, on every path that establishes a tenant:
   *
   * - header paths (tenant roles, `S_USER` / `S_VERIFIED` with a header): **403**
   * - tenant API tokens: **403**
   * - public (`S_EVERYONE`) routes: not blocked, but no tenant context is set
   * - no header: the tenant is dropped from the user's tenant list, so its data stays out of reach
   * - GraphQL over WebSocket: no tenant is resolved for a NEW subscription; one already open is
   *   closed (4403) once `invalidateTenant()` is called, or at its next event after
   *   `graphQl.subscriptionRevalidationMs` without it (since 11.42.3)
   *
   * A platform administrator under `adminBypass` still reaches the tenant — somebody has to be able to
   * look into it and switch it back on.
   *
   * Return `false` for an inactive tenant; any other value (including `undefined`) counts as active.
   * `context.connection` is the main database connection, for a lookup in the project's own tenant
   * collection; `context.store(modelName)` is the database-neutral alternative for a tenant model registered with
   * `CorePersistenceModule.forFeature()`, and the one that works when that model is stored in a SQL database. It
   * throws for a model not registered that way, so a misnamed or missing tenant model refuses the request rather than
   * counting every tenant as active. Answers are cached for {@link cacheTtlMs}; after switching a tenant on or off, call
   * `CoreTenantGuard.invalidateTenant(tenantId)` (broadcast to every replica when Redis is
   * configured). A function cannot arrive through `NSC__*` / `NEST_SERVER_CONFIG` — set it in
   * `config.env.ts`.
   *
   * @example
   * ```typescript
   * multiTenancy: {
   *   // Any database: the tenant model registered with CorePersistenceModule.forFeature()
   *   isTenantActive: async (tenantId, { store }) => (await store('Tenant').findById(tenantId))?.active !== false,
   *   // MongoDB only
   *   // isTenantActive: async (tenantId, { connection }) =>
   *   //   (await connection.collection('tenants').findOne({ _id: new Types.ObjectId(tenantId) }))?.active !== false,
   * }
   * ```
   *
   * @default undefined (every tenant is active)
   * @since 11.42.0
   */
  isTenantActive?: (
    tenantId: string,
    context: {
      connection: Connection;
      /**
       * The data store of a model registered with `CorePersistenceModule.forFeature()` — the database-neutral lookup,
       * also when the tenant model lives in a SQL database (`connection` reaches MongoDB only). Throws a
       * `DataSourceConfigError` for a model that is not registered that way: an `undefined` here would read as
       * "active" in a hook written with `?.`, and open every deactivated tenant.
       */
      store: (modelName: string) => DataStore<any>;
    },
  ) => boolean | Promise<boolean>;

  /**
   * A cookie the API sets to remember the tenant a browser last selected, for requests that cannot
   * carry the tenant header: an `<img src>`, a download link, a form post to a file route.
   *
   * Boolean shorthand, absent = off (no cookie is written or read; nothing changes).
   * - `true` / `{}`: on, cookie `lt-tenant-id` (`__Host-lt-tenant-id` where cookies are `Secure`)
   * - `{ name }`: another base name (letters, digits, `-`, `_`); the `__Host-` prefix is added on its own
   * - `{ enabled: false }`: off
   *
   * Written whenever a request carries a tenant header the tenant guard VALIDATED (an active
   * membership, or an administrator under `adminBypass`); HttpOnly, SameSite=Lax, Path=/, no Domain,
   * a session cookie. `Secure` follows the auth cookies (`https://` `baseUrl`, production/staging).
   *
   * Read only on routes carrying `@ResolveTenantSelection()` — the framework's file routes — and only
   * when the request names no tenant in the header. The cookie is a SELECTION, never a right: the
   * membership is checked on every request, and a cookie naming a tenant the caller no longer belongs
   * to is ignored and cleared. Keep the default name apart from the app's own tenant cookie
   * (nuxt-extensions uses `lt-tenant`): with `apiProxy` both live on one host.
   *
   * @default undefined (off)
   * @since 12.13.0
   */
  selectionCookie?: boolean | IMultiTenancySelectionCookie;
}

/**
 * Options of `multiTenancy.selectionCookie`.
 * @since 12.13.0
 */
export interface IMultiTenancySelectionCookie {
  /** `false` switches the cookie off while keeping the settings. */
  enabled?: boolean;
  /**
   * Base name of the cookie. Letters, digits, `-` and `_` only; an invalid name falls back to the
   * default with a warning. `__Host-` is prepended where cookies are `Secure`.
   * @default 'lt-tenant-id'
   */
  name?: string;
}

/**
 * Configuration of API tokens (`apiTokens`).
 *
 * Two kinds share one model and one policy:
 * - USER tokens act as their user with the user's CURRENT rights (never global roles), optionally
 *   narrowed to scopes, one tenant and a maximum tenant role. Work with and without multi-tenancy.
 * - TENANT tokens belong to a tenant, are managed by its administrators and act with the lowest tenant
 *   role inside that tenant only. Available while multi-tenancy is active.
 *
 * Both are denied on every route that does not declare `@ApiTokenScopes(...)`.
 *
 * @since 11.41.4
 */
export interface IApiTokens {
  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * Pass-phrase for the AES-256-GCM encryption of each token's signing key (used for signed
   * assertions). Falls back to the `SECRETS_ENCRYPTION_KEY` environment variable. REQUIRED in
   * `production` / `staging` — the boot fails without it; elsewhere an insecure development default
   * is used with a warning. Rotating it invalidates the signing keys of all existing tokens.
   */
  encryptionKey?: string;

  /**
   * Tenant role required to create, list, change, revoke and delete TENANT tokens. Hierarchy roles
   * compare by level, so higher roles qualify too. Must be a declared tenant role that the lowest
   * hierarchy role (the role a tenant token acts with) does not reach. Platform admins qualify while
   * `multiTenancy.adminBypass` is on.
   * @default the highest role of `multiTenancy.roleHierarchy`
   */
  manageRole?: string;

  /**
   * Maximum lifetime of a signed assertion, measured from the moment it is presented. A longer-lived
   * assertion is refused (401). An invalid value falls back to the default — never to "unbounded".
   * @default 900 (15 minutes)
   */
  maxAssertionLifetimeSeconds?: number;

  /**
   * Recognisable token prefix: 2-16 characters, lowercase letters and digits, starting with a letter.
   * Tokens read `<prefix>_<publicId>_<secret>`, assertions `<prefix>s_<payload>.<signature>`.
   * @default 'ltt'
   */
  prefix?: string;

  /**
   * Per-token request limit (fixed window, shared across replicas when `redis` is configured).
   * An exceeded limit answers 429 with `Retry-After`. `false` switches it off.
   * @default { max: 600, windowSeconds: 60 }
   */
  rateLimit?: boolean | { enabled?: boolean; max?: number; windowSeconds?: number };

  /**
   * Vocabulary of scopes a token may carry (e.g. `['upload', 'read', 'export']`). Creating or updating
   * a token with any other scope fails with 400; with an empty vocabulary no token can be created.
   * A user token created without scopes receives the whole vocabulary.
   * Scopes: 1-64 characters of letters, digits, `:`, `.`, `_`, `-`.
   * @default []
   */
  scopes?: string[];

  /**
   * Allow tenant tokens. Only takes effect while multi-tenancy is active.
   * @default true
   */
  tenantTokens?: boolean;

  /**
   * Allow user tokens.
   * @default true
   */
  userTokens?: boolean;
}

/**
 * Cookie configuration for authentication handling.
 *
 * Follows the Boolean Shorthand Pattern:
 * - `undefined` / `true`: Cookies enabled with default settings
 * - `false`: Cookies disabled (JWT-only mode)
 * - `{ exposeTokenInBody: true }`: Cookies enabled AND token returned in response body
 *
 * When cookies are enabled, the server:
 * - Loads `cookie-parser` middleware
 * - Sets signed httpOnly session cookies on authentication responses
 *
 * CORS answers the resolved origins with `credentials: true` in BOTH modes since 12.7.0 (`buildCorsConfig()`);
 * until then JWT mode got `*` without credentials.
 *
 * JWT authentication via `Authorization: Bearer` header works independently
 * of the cookie configuration — it is always available regardless of this setting.
 *
 * @default true (cookies enabled, exposeTokenInBody disabled)
 * @since 11.25.0
 */
export interface ICookiesConfig {
  /**
   * Whether cookies are enabled.
   * @default true
   */
  enabled?: boolean;

  /**
   * Whether to include the session token in the response body when cookies are enabled.
   *
   * By default, when cookies are active, the token is removed from the response body
   * because the httpOnly cookie protects against XSS — exposing the token in the body
   * would negate this security benefit.
   *
   * Enable this only when clients need both JWT (via response body) AND cookies
   * in parallel (e.g., hybrid mobile/web apps).
   *
   * @default false
   */
  exposeTokenInBody?: boolean;
}

/**
 * CORS (Cross-Origin Resource Sharing) configuration.
 *
 * Controls which origins can access the API. This configuration propagates to
 * all three CORS layers: GraphQL (Apollo), REST (Express), and BetterAuth (trustedOrigins).
 *
 * Follows the Boolean Shorthand Pattern:
 * - `undefined` / `true` / `{}`: CORS enabled with auto-derived origins from `appUrl`/`baseUrl`
 * - `false`: CORS disabled on all layers (including BetterAuth)
 * - `{ allowedOrigins: [...] }`: Additional origins beyond `appUrl`/`baseUrl`
 * - `{ allowAll: true }`: Allow all origins (mirrors request origin — NOT recommended for production)
 *
 * CORS includes `credentials: true` for the resolved origins — with cookies and, since 12.7.0, in JWT mode
 * (`cookies: false`) too. Browsers reject `Access-Control-Allow-Origin: *` with credentials, so origins must
 * be explicitly listed or `allowAll` must be set (which mirrors the request origin).
 *
 * @default undefined (enabled, origins auto-derived from appUrl/baseUrl)
 * @since 11.25.0
 */
export interface ICorsConfig {
  /**
   * Allow all origins by mirroring the request Origin header back.
   *
   * This effectively allows any website to make credentialed requests to the API.
   * Convenient for development but NOT recommended for production as it enables
   * CSRF-like attacks from any domain.
   *
   * When true, overrides `allowedOrigins`.
   *
   * **This does NOT disable BetterAuth's origin check.** BetterAuth keeps
   * verifying the `Origin` header against its `trustedOrigins`, which are derived
   * from `appUrl` (and the passkey config). Leaving `trustedOrigins` empty would
   * not "allow everything" — BetterAuth then trusts only its own `baseURL`, and
   * origin-checked endpoints such as `two-factor/enable` or passkey registration
   * answer `403 INVALID_ORIGIN` for a separately hosted frontend.
   *
   * To accept arbitrary origins for auth as well, set `betterAuth.trustedOrigins`
   * explicitly — an origin check has no meaningful "allow everything" mode.
   *
   * @default false
   */
  allowAll?: boolean;

  /**
   * Additional allowed origins beyond `appUrl` and `baseUrl`.
   *
   * These origins are merged with the auto-derived origins from `appUrl` and `baseUrl`
   * (duplicates are removed). The combined list is used for both Express/Apollo CORS
   * and BetterAuth's `trustedOrigins`.
   *
   * Only effective when `allowAll` is not set to `true`.
   *
   * @example ['https://admin.example.com', 'https://partner.example.com']
   */
  allowedOrigins?: string[];

  /**
   * Whether `appUrl` may be auto-derived from `baseUrl` when it is not set explicitly.
   *
   * By default the leading `api.` label is stripped from `baseUrl`'s hostname
   * (`https://api.example.com` → `https://example.com`), and the result is trusted by all
   * three CORS layers (GraphQL, REST, BetterAuth `trustedOrigins`). This is what makes the
   * common `api.<host>` / `<host>` deployment work without extra configuration.
   *
   * Set to `false` when the derived apex domain must NOT receive credentialed cross-origin
   * access — for example when `example.com` is a third-party-hosted marketing site whose
   * XSS surface you do not control. With `false`, configure the frontend origin explicitly
   * via `appUrl` or `allowedOrigins`.
   *
   * Has no effect on the localhost defaults applied for `env: 'local' | 'ci' | 'e2e'`, and
   * no effect when `appUrl` is set explicitly.
   *
   * @default true
   *
   * @since 11.27.5
   */
  deriveAppUrl?: boolean;

  /**
   * Whether CORS is enabled.
   *
   * When set to `false`, disables CORS on all layers:
   * - GraphQL: No CORS headers
   * - REST: `enableCors()` not called
   * - BetterAuth: `trustedOrigins` set to empty array (no origins allowed)
   *
   * @default true
   */
  enabled?: boolean;
}

/**
 * Bootstrap configuration for a default AI connection.
 *
 * When set and no connection exists yet, the AI module seeds this as the default
 * connection on first start. The database remains the source of truth afterwards;
 * connections are managed at runtime (admin CRUD / frontend settings). Prefer
 * `apiKeyEnv` over an inline `apiKey` so no secret is committed to config.
 */
export interface IAiDefaultConnection {
  /** Inline plaintext API key (encrypted on seed). Prefer `apiKeyEnv` instead. */
  apiKey?: string;

  /** Name of an environment variable holding the API key (e.g. 'AI_API_KEY'). */
  apiKeyEnv?: string;

  /** Base URL of the OpenAI-compatible endpoint. */
  baseUrl: string;

  /** Capability tags (free-form, e.g. 'analysis', 'vision'). */
  capabilities?: string[];

  /**
   * Total context window (input + output tokens) the model supports. Drives the
   * orchestrator's context budget (system prompt + history + tool results). Omit to
   * auto-detect by probing the endpoint / `knownContextWindow()`; set it explicitly
   * when the endpoint exposes no limit and the model id is unknown to the heuristic
   * (otherwise the orchestrator assumes the conservative `ai.contextWindow` default
   * of 8192 and trims the prompt + tool results on every turn).
   */
  contextWindow?: number;

  /** Default maximum number of tokens for completions. */
  defaultMaxTokens?: number;

  /** Default sampling temperature. */
  defaultTemperature?: number;

  /** Human-readable description. */
  description?: string;

  /** Model id sent to the backend (e.g. 'gpt-oss-120b'). */
  model: string;

  /** Human-readable connection name. */
  name: string;

  /** Provider type (default 'openai-compatible'). */
  providerType?: string;

  /**
   * Native JSON / structured-output support. Omit to auto-detect by probing the
   * endpoint (explicit `true`/`false` is authoritative and never probed).
   */
  supportsJsonResponse?: boolean;

  /**
   * Native function/tool-calling support. Omit to auto-detect by probing the
   * endpoint (explicit `true`/`false` is authoritative and never probed).
   */
  supportsNativeTools?: boolean;

  /** Whether the model supports image input. */
  supportsVision?: boolean;
}

/**
 * Rate-limit configuration for AI prompts (presence implies enabled).
 */
export interface IAiRateLimit {
  /** Explicitly disable while keeping the config (default: enabled when present). */
  enabled?: boolean;

  /** Maximum number of prompts per window per user. @default 20 */
  max?: number;

  /** Window length in seconds. @default 60 */
  windowSeconds?: number;
}

/**
 * Configuration for the AI assistant module (presence implies enabled).
 *
 * The AI module adds a prompt orchestrator with emulated/native tool calling and
 * database-backed LLM connections (managed at runtime by admins). Omit the block
 * to disable the module entirely; set `enabled: false` to keep config but disable.
 *
 * @example
 * ```typescript
 * ai: {
 *   maxIterations: 5,
 *   rateLimit: { max: 20, windowSeconds: 60 },
 *   defaultConnection: {
 *     name: 'Default LLM',
 *     baseUrl: 'https://llm.example.com/v1',
 *     model: 'gpt-oss-120b',
 *     apiKeyEnv: 'AI_API_KEY',
 *   },
 * }
 * ```
 */
export interface IAi {
  /**
   * Offer the application's `@nestjs/ai` agent functions (`@AgentFunction()` methods) as tools of the AI assistant and
   * its MCP server (12.10.0). Boolean shorthand, presence implies enabled: `true` / `{}` offers every agent function,
   * `include` only the named ones, `exclude` all but the named ones; `false` / `{ enabled: false }` / unset — off, and
   * `@nestjs/ai` is never loaded.
   *
   * Every gate of the AI module runs first (role filter, tool policies and grants, `authorize()`, confirmation, plan
   * mode, budgets); then the call runs through `@nestjs/ai`'s own pipeline (input validation, scopes, the application's
   * guards with the context type `'ai'`) with the run's HTTP request as the caller. Roles, `mutating`, `destructive`
   * and `authorize` come from `@AiAgentFunction()` on the method; roles default to the method's `@Roles()`, else
   * `S_USER`. An agent function that requires `scopes` is not offered; one named like a registered tool stops the boot.
   * Requires `@nestjs/ai` (optional peer, tested range `>=0.0.2 <0.0.3`) with `AiModule.forRoot()` imported — the boot
   * fails with the tested range named otherwise.
   *
   * @default undefined (off)
   */
  agentFunctions?: boolean | { enabled?: boolean; exclude?: string[]; include?: string[] };

  /**
   * Optional SSRF allowlist for connection base URLs. When set (non-empty), the
   * provider only sends requests to these hosts (matched by `host` incl. port, or
   * bare `hostname`); unset → permissive (so local providers like Ollama on localhost
   * work out of the box). `baseUrl` is admin-only, so this guards a compromised or
   * misconfigured admin, not end-user input.
   *
   * Accepts an array OR a comma-separated string. The string form is not a convenience:
   * it is the shape the framework's own env mapping produces. `NSC__AI__ALLOWED_BASE_URL_HOSTS`
   * becomes `{ ai: { allowedBaseUrlHosts: '<string>' } }`, and lodash `merge` assigns that
   * scalar straight over a configured array — so the canonical `NSC__` spelling MUST be
   * understood here or the control silently switches itself off.
   *
   * Entries are trimmed, lowercased and stripped of a fully-qualifying trailing dot, and the
   * same normalisation is applied to the URL being checked, so neither side can win by
   * spelling the same DNS name differently. A bare hostname entry matches any port on that
   * host; an entry naming the scheme's default port (`example.com:443` for https) also matches
   * the portless URL. A value that is neither an array nor a string carries no hostnames, so
   * the allowlist is inactive — that case is LOGGED as an error rather than passed over, since
   * it looks identical to "correctly unset" from the outside.
   *
   * @example ['llm.example.com', 'localhost:11434']
   * @example 'llm.example.com,localhost:11434'   // NSC__AI__ALLOWED_BASE_URL_HOSTS
   */
  allowedBaseUrlHosts?: string | string[];

  /**
   * Persist an audit record (`aiInteractions`) for every prompt run (admin-readable).
   * @default false
   */
  audit?: boolean;

  /**
   * Token/prompt budgets for AI prompts, enforced before a run (HTTP 429 + translated
   * message). Requires `audit` (usage is read from `aiInteractions`). All limits are
   * optional — a missing or `0` limit means unlimited (only the LLM's own limit then
   * applies). These are the DEFAULTS; admins can override per user/tenant at runtime
   * (`aiBudgetLimits`, `CoreAiBudgetService`).
   */
  budget?: {
    /** Reset window. @default 'day' */
    period?: 'day' | 'month' | 'none';
    /** Default limit applied to a whole tenant (sum of all its users). */
    tenant?: { maxPrompts?: number; maxTokens?: number };
    /** Default limit applied per user. */
    user?: { maxPrompts?: number; maxTokens?: number };
  };

  /**
   * Opt-in boot self-check: after startup, probe each enabled connection that declares
   * an EXPLICIT `supportsNativeTools` / `supportsJsonResponse` and warn (log only) when
   * the declared value contradicts what the endpoint actually reports — a wrong explicit
   * flag otherwise silently degrades the assistant (e.g. forcing fragile emulated
   * tool-calling on a backend that supports native function calling). OFF by default
   * because it makes outbound calls to the LLM endpoints on every boot; the declared
   * value is never changed (clear it in the admin UI to re-enable auto-detection). Also
   * skipped in the ci/e2e runners.
   * @default false
   */
  capabilityDriftCheck?: boolean;

  /**
   * Confirmation policy for mutating tool actions (create/update/delete).
   * `destructive` tools always require confirmation regardless of this policy.
   */
  confirmation?: {
    mutating?: {
      /** Admin default: require confirmation for mutating actions. @default false */
      default?: boolean;
      /** When true, the client cannot override the default (always require). @default false */
      enforced?: boolean;
    };
  };

  /**
   * System documentation injected into the system prompt to inform the LLM
   * (official docs, domain rules, API description). For dynamic/RAG docs, override
   * `CoreAiPromptBuilderService.getDocumentation()` instead.
   */
  documentation?: string;

  /** Optional one-time seed for a default connection (see {@link IAiDefaultConnection}). */
  defaultConnection?: IAiDefaultConnection;

  /**
   * Default execution mode when the client does not specify one.
   * `auto` (reactive loop) or `plan` (validate all permissions, then execute atomically).
   * @default 'auto'
   */
  defaultMode?: 'auto' | 'plan';

  /** Explicitly disable while keeping the config (default: enabled when present). */
  enabled?: boolean;

  /**
   * Pass-phrase used to derive the AES-256-GCM key for encrypting connection API
   * keys. Falls back to `NSC__AI__ENCRYPTION_SECRET` / `SECRETS_ENCRYPTION_KEY`.
   * MUST be set to a random 32+ char value in production.
   */
  encryptionSecret?: string;

  /**
   * Fallback total context window (input + output tokens) used to budget the
   * assembled session messages when a connection has no `contextWindow` set. When the
   * conversation (per user/session) would overflow, the oldest history turns are
   * dropped and oversized payloads truncated before the LLM call. Native tool
   * definitions count against that budget too (12.3.0+), and when the system prompt and
   * tools take more than half of it, a warning names the connection once per process.
   *
   * A test that guards the prompt size against this value guards the connections WITHOUT
   * a window of their own — the worst case — not the window a pinned or detected
   * connection actually has. Name it that way; raising its limit removes that guard.
   * @default 8192
   */
  contextWindow?: number;

  /**
   * Optional config for the `ClaudeCliProvider` (LLM backend that invokes a local
   * `claude` CLI binary). Only consumed when a connection's `providerType` is
   * `claude-cli` or the provider is registered explicitly.
   */
  claudeCli?: {
    /** Path/name of the Claude CLI binary. @default 'claude' */
    bin?: string;
    /** Extra CLI flags appended verbatim to every invocation (admin-only). */
    extraArgs?: string[];
    /** Optional `--budget` cap (USD) appended to every invocation. */
    maxBudgetUsd?: number;
  };

  /**
   * LLM-driven context compaction: when a session would overflow the connection's
   * context window, the oldest non-system/non-last turns are summarized by a single
   * LLM call (via the same connection's provider) and REPLACED by a one-paragraph
   * summary system message — instead of being dropped. Falls back to the hard trim
   * path on any error. Disable with `false`.
   * @default true
   */
  compaction?: boolean;

  /**
   * Defer the parameter schemas of tools out of the system prompt. With many tools
   * the JSON-Schema catalog dominates the prompt; with `deferToolSchemas: true`
   * the system prompt only lists tool names + short descriptions and the built-in
   * `search_tools` meta-tool lets the model fetch a single tool's schema on demand.
   * @default false
   */
  deferToolSchemas?: boolean;

  /**
   * Maximum characters per tool description in the DEFERRED catalog
   * (`deferToolSchemas: true`). Whole sentences are kept up to this cap (always
   * at least the first one); when the first sentence alone exceeds the cap the
   * text is cut on a word boundary. A shortened description always ends in `…`,
   * which is appended ON TOP of the cap — a shortened entry is therefore
   * `deferToolSummaryChars + 1` characters, not exactly the cap. The full text
   * stays available through the `search_tools` meta-tool.
   *
   * Without a cap a large tool registry re-inflates the very prompt that
   * `deferToolSchemas` was meant to shrink: with enough tools the descriptions
   * alone can outweigh the schemas they replaced and consume the majority of a
   * small context window. With a cap, mind that the omitted tail is where tool
   * authors typically put preconditions and role restrictions; the catalog
   * banner tells the model to fetch the full text before calling such a tool.
   * Note this is model GUIDANCE only — it never relaxes authorization. Which tools
   * a caller sees and may run is decided server-side by the registry's role filter
   * (`AiToolRegistry.forUser()`), re-checked at execution time, and the
   * confirmation gate reads the `mutating`/`destructive` FLAGS, never the
   * description text. (`AiTool.authorize()` runs before every execution — auto
   * mode, plan mode and MCP — on the call's arguments, never its description.)
   *
   * Applies to the EMULATED tool protocol, not to a provider as such. In auto mode
   * a connection with native tool calling receives every full description and schema
   * through `buildToolSchemas()` regardless, and its catalog lists names only since
   * 12.3.0 (`nativeToolCatalog`), so this cap has no effect there and no `search_tools`
   * banner is emitted.
   *
   * **Plan mode always uses the emulated protocol** (it sends no native schemas), so a
   * native connection IS truncated there. Because plan mode returns a complete plan in
   * one call and executes nothing, the model cannot act on a `search_tools` hint before
   * committing — the catalog therefore carries a different banner there, telling it the
   * descriptions are abbreviated and to plan conservatively. The dropped tail stays
   * unrecoverable for planning, so keep the cap generous if you rely on plan mode.
   *
   * `0` (the default) keeps the untruncated descriptions, so enabling
   * `deferToolSchemas` alone never changes what a tool description says. That
   * backward-compatible default means the prompt saving is opt-in: when you turn
   * on `deferToolSchemas` to reclaim context, set this too — roughly 200–400 is
   * a good starting point, low enough to shrink a large catalog while still
   * carrying a full first sentence per tool.
   *
   * Setting this WITHOUT `deferToolSchemas` does nothing (the cap only applies to
   * the deferred catalog); the framework logs a warning once at runtime rather
   * than ignoring it silently.
   * @default 0
   */
  deferToolSummaryChars?: number;

  /**
   * What the system prompt's tool catalog holds for a connection with NATIVE tool calling in auto mode (12.3.0+).
   * Such a connection receives every description and parameter schema in the tool payload, so by default the catalog
   * lists names only — repeating the descriptions (and, without `deferToolSchemas`, the schemas) paid for every tool
   * twice. `'full'` restores the full catalog, for a model that picks tools better with the descriptions in the prompt.
   *
   * Emulated connections and plan mode always get the full catalog: there it is the model's only source.
   * @default 'names'
   */
  nativeToolCatalog?: 'full' | 'names';

  /** Maximum number of agent-loop iterations (tool round-trips). @default 5 */
  maxIterations?: number;

  /**
   * Wall-clock ceiling for ONE prompt run, in milliseconds. Checked before each
   * agent-loop iteration; once exceeded the run stops and answers with whatever it
   * has (or the translated "no final answer" message).
   *
   * Without it the only bound is `maxIterations` multiplied by the connection's
   * PER-CALL timeout — e.g. 8 iterations at the 120 s default is a request that can
   * legitimately occupy a socket, its message buffer and a request context for 16
   * minutes, and compaction can add a further call per iteration on top. Set this
   * to something a client would actually wait for.
   *
   * `0` or omitted disables the check (previous behaviour).
   *
   * @default 0
   */
  maxRunMs?: number;

  /** Maximum characters of a tool-results payload fed back to the model. @default 12000 */
  maxToolResultChars?: number;

  /**
   * Governed self-improvement loop for the system prompt. The orchestrator records
   * failure signals (tool errors, not-permitted calls); recurring patterns become
   * learned hints. By default hints are `suggested` and only affect the prompt once an
   * admin approves them; `autoApply` auto-approves them. Learning never relaxes
   * permissions — hints only add textual guidance.
   */
  promptLearning?: {
    /** Auto-approve learned hints instead of requiring admin approval. @default false */
    autoApply?: boolean;
    /** Enable the learning loop. @default true (when an `ai` block is present) */
    enabled?: boolean;
    /** Occurrences before a suggested hint is auto-approved (with `autoApply`). @default 1 */
    minOccurrences?: number;
  };

  /**
   * Expose the tool registry as an MCP server at `/ai/mcp` (Streamable HTTP) for
   * external MCP clients. Requires `@modelcontextprotocol/sdk`. Boolean shorthand.
   *
   * `oauth: true` additionally enables the OAuth 2.1 layer (dynamic client
   * registration + PKCE) so generic MCP clients can authenticate. `CoreModule` mounts
   * its endpoints (`/.well-known/oauth-*`, `/authorize`, `/token`, `/register`) during
   * `app.init()` — no `main.ts` code (11.43.0+). The issuer is `oauthBaseUrl`, else
   * the server's `baseUrl`; a deployed environment with neither fails the boot. `/authorize`
   * answers with a built-in consent page: sign-in through Better-Auth (password + 2FA),
   * then Allow / Deny. Replace it via `CoreModule.forRoot(env, { ai: { mcpOAuthService } })`.
   * Without `oauth`, MCP authenticates via the existing Bearer/session token.
   *
   * `tools/call` applies the admin's tool policies and a tool's `authorize()`, and asks the user before a
   * tool that needs confirmation (`destructive`, or `mutating` under `ai.confirmation.mutating`) — see
   * `confirmation`.
   * @default false
   */
  mcp?:
    | boolean
    | {
        /**
         * Whether MCP asks the user — through MCP elicitation, a yes/no form the client shows — before a
         * `destructive` tool, or a `mutating` one under `ai.confirmation.mutating` (12.3.0+). The tool runs only
         * on an explicit yes; a client without the `elicitation` capability gets a refusal. `authorize()` runs
         * either way, and an admin's `ask` tool policy always asks.
         *
         * - `true` / `{}` / unset: MCP asks, unless a user switched it off for themselves
         *   (`PUT /ai/settings`, `updateAiSettings` — like a "bypass permissions" mode).
         * - `false`: MCP asks nobody, unless a user switched it on for themselves.
         * - `{ default, enforced }`: `default` as above; `enforced: true` ignores every user's choice and
         *   refuses a change with 403.
         *
         * Only `false` / `default: false` switch the default off and only `enforced: true` enforces, so a
         * misspelt value never relaxes the gate.
         * @default { default: true, enforced: false }
         */
        confirmation?: boolean | { default?: boolean; enforced?: boolean };
        enabled?: boolean;
        /**
         * OAuth Client ID Metadata Documents (12.18.0, MCP 2025-11-25+, the successor of dynamic client
         * registration): a client may use the HTTPS URL of a JSON document describing it as its `client_id` instead
         * of registering — Claude's connectors do. The authorization server fetches the document and accepts it only
         * when its `client_id` equals the URL, it describes a public client (`token_endpoint_auth_method: none`, no
         * secret) and its `redirect_uris` are https (or loopback http) URLs; the authorization still needs the user's
         * consent, and the consent page names the URL's domain next to the client's name. The fetch goes through the
         * outbound guard (internal targets refused outside local / ci / e2e, see `security.allowPrivateOutboundTargets`),
         * follows no redirect, gives up after 5 s or 5 KiB, and its answer is cached (`Cache-Control: max-age`, held
         * to 60 s – 24 h; a refusal for 60 s). Such clients are never stored. The authorization server metadata
         * advertises `client_id_metadata_document_supported` while on.
         *
         * Only with `oauth`. `false` switches it off: a URL client id is then an unknown client, as before 12.18.0.
         * Dynamic client registration (`/register`) stays available either way.
         * @default true (with `oauth`)
         */
        clientMetadataDocuments?: boolean;
        oauth?: boolean;
        /**
         * Route of the MCP endpoint (12.18.0), below the global prefix like any route. `/ai/mcp`, the route of every
         * earlier version, stays an alias that answers identically — no redirect, and an OAuth token issued for
         * either URL works at both. Set `'ai/mcp'` to serve that route only. An invalid route stops the boot.
         * @default 'mcp'
         */
        path?: string;
        /**
         * The HTTP+SSE transport of MCP revision 2024-11-05 (12.18.0), for clients that speak nothing newer:
         * `GET <endpoint>/sse` opens the stream, `POST <endpoint>/messages?sessionId=` carries the messages — with the
         * endpoint's authentication, `roles` and tenant checks on both. Sessions live in the process: behind several
         * replicas they need sticky sessions. Off unless `true`.
         * @default false
         */
        sse?: boolean;
        /**
         * The MCP Server Card (12.18.0, SEP-2127) at `<endpoint>/server-card`: public metadata for discovery — name
         * (reverse-DNS `namespace/name`, default: the base URL's host reversed plus `/mcp`), version (default: the
         * project's `package.json`), description, title, websiteUrl, repository, the endpoint URL (from
         * `oauthBaseUrl` / `baseUrl`) and the protocol versions. Never tools or capabilities. `false` answers 404.
         * @default true while `ai.mcp` is on
         */
        serverCard?:
          | boolean
          | {
              description?: string;
              enabled?: boolean;
              name?: string;
              repository?: { id?: string; source: string; subfolder?: string; url: string };
              title?: string;
              version?: string;
              websiteUrl?: string;
            };
        /**
         * Public base URL of this server for the OAuth issuer and the MCP resource, when MCP
         * clients reach it under a different URL than `baseUrl`. Blank counts as unset.
         * @default the server's `baseUrl` (`http://localhost:3000` in local / ci / e2e)
         */
        oauthBaseUrl?: string;
        /**
         * The app's login page, linked from the consent page for sign-in methods it does not
         * offer itself (passkey, social login). A `{returnTo}` in it is replaced by the URL of the
         * pending `/authorize` request, for a login page that sends the user back by itself;
         * without it the link opens next to the consent page, which then offers "continue".
         * @default `<appUrl>/auth/login` when an app URL can be resolved
         */
        oauthLoginUrl?: string;
        oauthSecret?: string;
        /**
         * How many days an MCP OAuth refresh token may lie unused before the token endpoint refuses it with
         * `invalid_grant` and the client signs in again (12.19.0). Every refresh issues a new token, so the clock
         * restarts with each use; a connection that keeps refreshing never notices. Before 12.19.0 a refresh token
         * never expired, so one a client stopped using (an uninstalled connector, a lost laptop) kept working for good.
         *
         * `0` or `false`: no limit, the explicit opt-out. Any other value that is not a positive number of days (a
         * negative number, `NaN`, an empty string, a word) is reported once and the default applies — never "no limit".
         * A numeric string (`NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS=14`) is read as a number. Expired tokens are deleted
         * when they are presented and in the background, at most hourly, when a client registers.
         * @default 30
         */
        refreshTokenIdleDays?: number | false;
        /**
         * Which accounts may use MCP at all (12.8.6+): only a user whose own `roles` hold one of these. Checked on
         * every request to `/ai/mcp`, whichever credential authenticated it (the user's session token or JWT as
         * bearer, an MCP OAuth access token), on the consent route (a refused user gets the notice page with 403
         * instead of the consent form) and when an authorization code or a refresh token is exchanged
         * (`invalid_grant`). A revoked role therefore takes effect with the next request, also for open sessions
         * and grants issued earlier.
         *
         * An array of role names, or a comma-separated string (`NSC__AI__MCP__ROLES=admin,support`). Unset: every
         * signed-in user may use MCP, as before 12.8.6. A value that names no role (`[]`, `''`, an empty entry,
         * a non-string) or a system role (`s_…`) fails the boot — a misconfiguration must never read as "everyone".
         * The roles are compared with the user's own (global) roles, never a tenant membership role; list every
         * role that may use MCP, `admin` included if administrators should. For any other rule override
         * `mayUseMcp()` in the `CoreAiMcpOAuthService` subclass registered via
         * `CoreModule.forRoot(env, { ai: { mcpOAuthService } })`.
         * @default undefined (every signed-in user)
         */
        roles?: string | string[];
        /**
         * What a `tools/call` answer may carry beyond the JSON text of the sanitized result (12.17.0). The JSON text
         * is always sent; each further kind is opt-in:
         * - `'image'` / `'resource'`: images and resources (embedded or as links) a tool attached with
         *   `withMcpContent()`; anything of another kind, or not well-formed, is left out
         * - `'structuredContent'`: the sanitized result as `structuredContent` (an object result only)
         * - `'ui'`: MCP Apps — a tool's `ui` (self-contained HTML from the server) is announced on `tools/list`
         *   (`_meta.ui.resourceUri`) and served through `resources/read` to users who may use the tool
         *
         * A list or a comma-separated string (`NSC__AI__MCP__RESULT_TYPES=image,ui`); unknown entries are ignored and
         * named once in a warning.
         * @default [] (JSON text only, as before 12.17.0)
         */
        resultTypes?: string | ('image' | 'resource' | 'structuredContent' | 'ui')[];
        /**
         * Agent Skills over MCP — the Skills extension (`io.modelcontextprotocol/skills`, SEP-2640) on the 2026-07-28
         * path (12.19.4). The server publishes the project's skills (a folder per skill with a `SKILL.md` and optional
         * supporting files, in the Agent Skills format) next to its tools: workflows, checklists, playbooks that tell the
         * model how to use them. Clients list them (`skills/list`), load one when needed (`skills/get`,
         * `resources/read`) and verify every file against its published size and SHA-256 digest. The 2025 path has no
         * skills.
         *
         * Rights: a skill names the roles it needs in its frontmatter, `metadata: { roles: "admin, support" }`
         * (comma-separated — the format allows only strings under `metadata`); a skill without them needs `roles`. The
         * roles are resolved like a tool's roles (global roles against `user.roles`, tenant roles against the
         * membership of the request's tenant, the ADMIN bypass only where `multiTenancy.adminBypass` grants it). A user
         * sees only the skills they may use, in every method; any other skill is answered like an unknown one.
         *
         * The folder is read once at boot and held in memory (at most 64 MiB). A missing folder, an invalid skill
         * (frontmatter, a symlink, over 512 files or 16 MiB), a role list naming no role, or a skill inside another skill's
         * folder with other roles (its files are part of the outer skill's manifest) stops the boot. The folder
         * must be part of the production image: `dist/` alone does not contain it.
         *
         * Absent, `false` or `{ enabled: false }`: off. `true` / `{}`: the folder `skills` in the working directory,
         * every user who may use MCP sees every skill without its own roles.
         * @default undefined (off); when on: `dir` 'skills', `roles` ['s_user']
         */
        skills?:
          | boolean
          | {
              /** The folder of skill folders, relative to the working directory or absolute. @default 'skills' */
              dir?: string;
              enabled?: boolean;
              /** URI prefix: `'acme'` serves `skill://acme/<skill>/SKILL.md`. @default none (`skill://<skill>/…`) */
              prefix?: string;
              /**
               * The roles a skill needs when its `SKILL.md` names none: an array or a comma-separated string. A
               * value that names no role stops the boot.
               * @default ['s_user'] (every user who may use MCP)
               */
              roles?: string | string[];
            };
        /**
         * Serve `/ai/mcp` without sessions: every POST builds its own server and transport for the
         * authenticated user and ends with the response, no `mcp-session-id` is issued, and GET /
         * DELETE answer 405. Any replica can answer any request, so no sticky sessions are needed
         * behind a load balancer. The price is what a session carries: server-initiated messages
         * (notifications, SSE streams) and server-initiated requests — MCP elicitation among them, so a
         * tool that needs confirmation (`confirmation`) is refused unless the user or `confirmation`
         * switched the question off. A server that only offers read tools uses none of it (12.3.0+).
         * @default false
         */
        stateless?: boolean;
        /**
         * The MCP Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663) on the 2026-07-28 path (12.19.0): a
         * `tools/call` that has not finished after `afterMs` is answered with a task handle (`resultType: "task"`)
         * instead of holding the request open, and the client polls `tasks/get` for the result — what keeps a long tool
         * inside clients' tool timeouts (Claude: 240 s). Only for a client that declared the extension on that request;
         * every other client gets the synchronous answer as before. The 2025 path is unchanged.
         *
         * Every task request (`tasks/get`, `tasks/update`, `tasks/cancel`) passes the endpoint's authentication,
         * `ai.mcp.roles` and tenant checks, and a task is visible only to the user AND tenant that created it — any
         * other task id is answered "Task not found". Task ids carry 192 random bits. `tasks/cancel` stops the run
         * (cooperatively: the tool's `context.signal`). A tool that asks for confirmation asks before it runs, so a task
         * never waits for input. Tasks are kept in Redis when it is configured, so every replica answers; without Redis
         * in the process that runs them (at most 1,000), where a poll that reaches another replica gets "Task not
         * found": more than one replica serving `/mcp` needs `redis` (routing by the `Mcp-Name` header does not help,
         * it carries the tool name on `tools/call` and the task id on `tasks/get`).
         *
         * Absent, `false` or `{ enabled: false }`: off. `true` / `{}`: on with the defaults. A number that is not
         * positive takes its default.
         * @default undefined (off); when on: `afterMs` 10000, `pollIntervalMs` 2000, `ttlMs` 3600000
         */
        tasks?:
          | boolean
          | {
              /** How long a `tools/call` may take before it is handed over as a task, in ms. @default 10000 */
              afterMs?: number;
              enabled?: boolean;
              /** Polling interval suggested to the client, in ms. @default 2000 */
              pollIntervalMs?: number;
              /** How long a task (and its result) is kept after its creation, in ms. @default 3600000 */
              ttlMs?: number;
            };
        /**
         * Bind an OAuth connection to the tenant the user chooses at the consent (12.17.0). Remote connectors
         * (claude.ai, Claude Desktop) cannot send a tenant header, so without a binding every tenant-scoped tool
         * answered "Tenant context required" there.
         *
         * - The consent page offers the user's own ACTIVE memberships in active tenants, nothing else; with exactly
         *   one it binds that one without asking. A user with a global role may also choose "no tenant" and then
         *   reaches the tools of the global roles only.
         * - The access and refresh tokens carry the choice. On every request the membership and the tenant's status
         *   are checked again (a removed member or a deactivated tenant loses access with the next request, 403), and
         *   a tenant header naming another tenant is refused (403). A refresh whose tenant is no longer reachable
         *   fails with `invalid_grant`, so the client asks the user to connect again.
         * - A token without a binding (issued before 12.17.0, or with the binding off) keeps the tenant header, exactly
         *   as a Better-Auth JWT does. Its next refresh binds it where the consent page would bind without asking (the
         *   only membership of a user without a global role); every other user binds it by connecting again.
         * - A bound token confines an administrator under `adminBypass` too: switching tenants with the header needs
         *   `false` here, or a Better-Auth session token / JWT as bearer.
         *
         * Only with `multiTenancy`, and only for grants for `/ai/mcp`: a project's own `@nestjs/mcp` endpoint
         * (`createMcpTokenVerifier()`) keeps deciding the tenant by the header. `false` switches it off (tokens unbound,
         * no choice on the consent page, the header alone decides as before 12.17.0).
         * @default true (with `multiTenancy`)
         */
        tenantBinding?: boolean;
      };

  /** Rate limiting for prompts. */
  rateLimit?: IAiRateLimit;

  /** Base system prompt prepended to every conversation. */
  systemPrompt?: string;
}

/**
 * Library that executes the framework's SQL on a SQL data source. The framework compiles every query,
 * policy and schema change itself, so the engine decides only what projects use for native queries —
 * switching it on the same database is a configuration change.
 */
export type DatabaseSqlEngine = 'drizzle' | 'kysely' | 'typeorm';

/**
 * One data source: a connection URL plus, for SQL databases, the engine.
 */
export interface IDatabaseSourceConfig {
  /**
   * Connection URL of the role that OWNS the tables — used only to bring the schema up to date at boot, never for
   * requests. Only valid on SQL URLs. Without it the application role only verifies the schema and the boot stops
   * while changes are pending (plan §3.9: the application role owns nothing, so row-level security binds it).
   */
  ownerUrl?: string;

  /**
   * SQL engine for this source. Only valid on SQL URLs.
   * @default the top-level `sqlEngine`, else 'typeorm'
   */
  sqlEngine?: DatabaseSqlEngine;

  /**
   * Connection URL. The scheme selects the database: `mongodb://`, `mongodb+srv://`, `postgres://`,
   * `postgresql://`, `mysql://`, `mariadb://`.
   */
  url: string;
}

/**
 * Data sources and which model is stored where.
 *
 * One default source serves every model; `sources` adds further ones and `models` lists the exceptions.
 * A model may also name its source in code with `@PersistedModel({ dataSource })`; the configuration
 * wins, so operations can move a model without a code change.
 */
export interface IDatabaseConfig {
  /**
   * Model name → source name, for the models that do not use the default source.
   */
  models?: Record<string, string>;

  /**
   * Owner connection of the default source (see `IDatabaseSourceConfig.ownerUrl`). Needs `url` beside it: an
   * `NSC__DATABASE__OWNER_URL` replaces a `database` given as a URL string, so the boot refuses `ownerUrl` alone.
   */
  ownerUrl?: string;

  /**
   * Further sources by name, each a URL or a source configuration. The name `default` is reserved.
   */
  sources?: Record<string, IDatabaseSourceConfig | string>;

  /**
   * SQL engine for every SQL source that does not set its own.
   * @default 'typeorm'
   */
  sqlEngine?: DatabaseSqlEngine;

  /**
   * URL of the default source. Without it, the `mongoose` configuration stays the default source.
   */
  url?: string;
}

/**
 * What `HttpExceptionLogFilter` writes for one status class: nothing (`false`), one line with status, method, path
 * (without query string and fragment, token-like segments masked) and message (`'line'`), or that line plus the
 * stack (`'stack'`). `true` is the class's on-form: `'line'` for a 404 and any other 4xx, `'stack'` for a 5xx.
 */
export type HttpExceptionLogSetting = boolean | 'line' | 'stack';

/**
 * Per status class, what `HttpExceptionLogFilter` logs (`logExceptions`, 12.15.2, DEV-4512). A key left out keeps its
 * default; an invalid value too, with one warning.
 */
export interface IHttpExceptionLogOptions {
  /**
   * Any other 4xx: a rejected request is an answer, not a failure, so one line is enough to see it.
   * @default 'line'
   */
  clientError?: HttpExceptionLogSetting;

  /**
   * 404 Not Found. Off by default: scanners probe hundreds of paths that do not exist, and the frontends ask optional
   * routes on every page. Switch it on to watch for probes or broken links.
   * @default false
   */
  notFound?: HttpExceptionLogSetting;

  /**
   * 5xx: a failure of the server, with its stack.
   * @default 'stack'
   */
  serverError?: HttpExceptionLogSetting;
}

/**
 * Who may call a route, as `@Roles()` on the handler and on its controller / resolver decide it — one rule for REST,
 * GraphQL, AI agent functions, MCP tools taken from a route (`rolesOfRoute()`), the API-token check and the Swagger
 * document (`resolveRouteRoles()`, 12.17.0). Configured as `security.routeRoles`.
 *
 * @since 12.17.0
 */
export interface IRouteRolesConfig {
  /**
   * How `@Roles()` on a handler combines with `@Roles()` on its class:
   * - `'extend'`: the handler adds to the class, both apply as alternatives (OR) — `@Roles(ADMIN)` on the class
   *   and `@Roles(S_USER)` on a handler admit every signed-in user. A handler cannot narrow a system role of its
   *   class (class `S_USER`, handler `ADMIN`): such a handler is decided by its own roles and reported at boot.
   * - `'override'`: a handler with `@Roles()` replaces the class's roles; the class's roles apply to handlers
   *   without their own.
   *
   * `@Roles(..., { combine })` on a handler, or on a class for its handlers, overrides this value.
   *
   * Unset: as before 12.17.0 — the role guards combine like `'extend'` but let a system role of the class open
   * a narrower handler, while `CoreTenantGuard` (multi-tenancy) and the API-token check let the handler's system
   * roles decide. Such a handler is reported at boot.
   *
   * @default undefined (as before 12.17.0)
   */
  combine?: 'extend' | 'override';

  /**
   * `@Restricted()` on a route handler or its class counts as `@Roles()` while neither of them declares
   * `@Roles()`. The guards read `@Roles()` only, so such a route was public before 12.17.0 — `@Restricted()` is a
   * field-level decorator. Every route this applies to is reported at boot. `false` restores the old behaviour.
   *
   * @default true
   */
  restrictedFallback?: boolean;
}

/**
 * Options for the server
 */
export interface IServerOptions {
  /**
   * Configuration for the AI assistant module.
   *
   * Presence implies enabled (omit to disable, `{ enabled: false }` to keep config
   * but disable). Adds the prompt orchestrator, the tool registry and admin-managed
   * database-backed LLM connections.
   *
   * @see IAi
   */
  ai?: boolean | IAi;

  /**
   * Base URL of the frontend/app application.
   *
   * Used for:
   * - CORS `trustedOrigins` configuration
   * - Passkey/WebAuthn `origin` (where the browser runs)
   * - Frontend redirect URLs
   *
   * **Auto-Detection from `baseUrl`:**
   * If not set, `appUrl` is derived from `baseUrl` (the port is preserved):
   * - `https://api.example.com` → `https://example.com` (removes 'api.' prefix)
   * - `https://example.com` → `https://example.com` (unchanged)
   *
   * **Localhost Environment Defaults:**
   * When `env` is 'local', 'ci', or 'e2e', `appUrl` is not set, and `baseUrl` is unset or points at
   * localhost, `appUrl` defaults to `http://localhost:3001`. These defaults encode a PORT split:
   * one host, API on `:3000`, app on `:3001`.
   *
   * A localhost `baseUrl` whose `api.` label strips to a SIBLING host is a HOST split and is
   * derived instead — `https://api.crm.localhost` → `https://crm.localhost`, as served by
   * `lt dev up` behind Caddy. `https://api.localhost` strips to the bare `localhost` the API
   * already answers on, so it keeps the `http://localhost:3001` default.
   *
   * **Environment Variable:** `APP_URL` (only needed if not auto-derivable from `BASE_URL`)
   *
   * @example 'https://example.com' or 'http://localhost:3001'
   *
   * @example
   * ```typescript
   * // Typical production setup (appUrl auto-derived from baseUrl)
   * baseUrl: process.env.BASE_URL,  // e.g., 'https://api.example.com'
   * // → appUrl auto-derived: 'https://example.com'
   *
   * // Explicit appUrl (when frontend is on different domain)
   * appUrl: process.env.APP_URL,    // e.g., 'https://app.different-domain.com'
   *
   * // Local/CI/E2E (auto-defaults)
   * env: 'local', // or 'ci' or 'e2e'
   * // baseUrl defaults to 'http://localhost:3000'
   * // appUrl defaults to 'http://localhost:3001'
   *
   * // Local/CI/E2E behind `lt dev up` (host split — appUrl auto-derived)
   * env: 'local',
   * baseUrl: 'https://api.crm.localhost',
   * // → appUrl auto-derived: 'https://crm.localhost'
   * ```
   */
  appUrl?: string;

  /**
   * API tokens: bearer credentials for machine clients and embedded pages that cannot carry a session
   * cookie. USER tokens act as their user (without global roles); TENANT tokens belong to a tenant
   * (multi-tenancy only). Both are denied on every route that does not declare `@ApiTokenScopes(...)`,
   * and both respect tenant boundaries whenever multi-tenancy is active.
   *
   * Boolean shorthand: `true` / `{}` enable with defaults, `{ enabled: false }` pre-configures,
   * absent = off (no behaviour change). See `src/core/modules/api-token/README.md`.
   *
   * @default undefined (disabled)
   * @since 11.41.4
   */
  apiTokens?: boolean | IApiTokens;

  /**
   * Audit log (DEV-4432): who created, changed, deleted or restored which record of the models a project names, and
   * which fields a change touched — names only, never values. Presence implies enabled — `true` / `{}` enable it with
   * the defaults, `{ enabled: false }` pre-configures. Absent: no collection or table, no route, no work per request.
   *
   * Logged are the models carrying `@Audited()` and those named in `auditLog.models`, written through `CrudService`
   * (`create()`, `update()`, `delete()` and their `Force` / `Raw` variants); a project logs further actions (restore)
   * with `CoreAuditLogService.record()`. Readable by admins (`GET /audit-log`).
   *
   * @see IAuditLog
   * @since 12.12.0
   */
  auditLog?: boolean | IAuditLog;

  /**
   * Authentication system configuration
   *
   * Controls Legacy Auth endpoints and behavior.
   * In a future version, this will also control BetterAuth as the default system.
   *
   * @since 11.7.1
   * @see IAuth
   */
  auth?: IAuth;

  /**
   * Automatically detect ObjectIds in string values in FilterQueries
   * and expand them as OR query with string and ObjectId.
   * Fields with the name "id" are renamed to "_id" and the value is converted to ObjectId,
   * without changing the filter into an OR combined filter.
   * See generateFilterQuery in Filter helper (src/core/common/helpers/filter.helper.ts)
   */
  automaticObjectIdFiltering?: boolean;

  /**
   * Base URL of the API server.
   *
   * Used for:
   * - Email links (password reset, verification)
   * - OAuth callback URLs
   * - Swagger/OpenAPI documentation
   * - BetterAuth configuration
   *
   * **Localhost Environment Defaults:**
   * When `env` is 'local', 'ci', or 'e2e' and `baseUrl` is not set:
   * - `baseUrl` defaults to `http://localhost:3000`
   *
   * **Relationship with `appUrl`:**
   * If `appUrl` is not set, it is auto-derived from `baseUrl`:
   * - `https://api.example.com` → `appUrl: https://example.com`
   * - `https://example.com` → `appUrl: https://example.com`
   *
   * **Environment Variable:** `BASE_URL`
   *
   * @example 'https://api.example.com' or 'http://localhost:3000'
   *
   * @example
   * ```typescript
   * // Production (via environment variable)
   * baseUrl: process.env.BASE_URL,
   *
   * // Local/CI/E2E (auto-defaults)
   * env: 'local', // or 'ci' or 'e2e'
   * // baseUrl defaults to 'http://localhost:3000'
   * ```
   */
  baseUrl?: string;

  /**
   * Configuration for better-auth authentication framework.
   * See: https://better-auth.com
   *
   * **Zero-Config Philosophy:** BetterAuth is enabled by default.
   * 2FA and Passkey are also enabled by default when BetterAuth is active; JWT only while cookies are off (12.16.0).
   *
   * **Passkey Auto-Activation:**
   * Passkey is automatically enabled when `baseUrl` (or `appUrl`) is configured.
   * If URLs are not set, Passkey is disabled with a warning (Graceful Degradation).
   *
   * Accepts:
   * - `undefined`: Enabled with defaults (zero-config)
   * - `true`: Enable with all defaults (same as undefined)
   * - `false`: Disable BetterAuth completely
   * - `{ ... }`: Enable with custom configuration
   * - `{ enabled: false }`: Disable BetterAuth completely
   *
   * | Configuration | BetterAuth | JWT | 2FA | Passkey |
   * |---------------|:----------:|:---:|:---:|:-------:|
   * | *not set* + no URLs | ✅ | ✅ | ✅ | ⚠️ disabled |
   * | *not set* + `baseUrl` set | ✅ | ✅ | ✅ | ✅ auto |
   * | `env: 'local'/'ci'/'e2e'` (auto URLs) | ✅ | ✅ | ✅ | ✅ auto |
   * | `false` | ❌ | ❌ | ❌ | ❌ |
   * | `{ passkey: false }` | ✅ | ✅ | ✅ | ❌ |
   * | `{ twoFactor: false }` | ✅ | ✅ | ❌ | ✅ auto |
   *
   * @default undefined (enabled with defaults)
   *
   * @example
   * ```typescript
   * // Zero-config for local/ci/e2e:
   * env: 'local', // or 'ci' or 'e2e'
   * // → baseUrl: 'http://localhost:3000' (auto)
   * // → appUrl: 'http://localhost:3001' (auto)
   * // → BetterAuth + JWT + 2FA + Passkey all enabled!
   *
   * // Production with auto-derived appUrl:
   * baseUrl: 'https://api.example.com',
   * // → appUrl: 'https://example.com' (auto-derived)
   * // → Passkey uses appUrl for origin/trustedOrigins
   *
   * // Disable Passkey explicitly (no warning):
   * betterAuth: { passkey: false },
   *
   * // Disable BetterAuth completely:
   * betterAuth: false,
   * ```
   */
  betterAuth?: boolean | IBetterAuth;

  /**
   * Size limits for request bodies.
   *
   * NestJS registers a JSON and a URL-encoded body parser on every application, and neither has a
   * limit anybody chose: body-parser's default of **100 kB** applies. A request over it is answered
   * with 413 in middleware — before authentication, before routing — so the whole request fails,
   * every retry fails identically, and a document that grew past the limit can no longer be saved.
   *
   * Unset, both parsers stay exactly as NestJS registered them. Set a limit only where the data
   * model needs it, and keep it as small as that need allows: the parser runs before
   * authentication, and `JSON.parse` blocks the event loop for the whole body — measured on a
   * realistic document shape, about 0.5 ms for 100 kB, 16 ms for 1 MB and 55 ms for 2 MB per
   * request. That is why the default is not raised for everybody.
   *
   * Applied by `CoreModule` during module init, which replaces the global parsers NestJS registered
   * IN PLACE — same position in the middleware chain, same options otherwise (`extended: true` for
   * URL-encoded bodies, `req.rawBody` when the app was created with `NestFactory.create(…, {
   * rawBody: true })`). Because this happens in `app.init()`, it holds under
   * `Test.createTestingModule(...).createNestApplication()` too, which never runs `main.ts` — a
   * `useBodyParser()` call in `main.ts` does not reach the e2e suite, this does. A configured value
   * also replaces a global parser registered in `main.ts`; a path-scoped one
   * (`server.use('/upload', json({ limit }))`) is left alone, and stays the way to give ONE path a
   * different limit, since the parser runs before routing and GraphQL shares a single path anyway.
   *
   * Keep `server.useBodyParser('json')` in `main.ts` next to such a path-scoped parser. NestJS
   * registers its own global parser only if no layer with the same function name exists yet, so a
   * path-scoped `json()` registered before `app.init()` makes it skip the global one, and requests
   * outside that path arrive with an empty body. The initializer warns at boot when it finds that.
   *
   * One caveat: under the testing module the options passed to `createNestApplication()` are not
   * visible to providers, so a test app created with `{ rawBody: true }` gets no `req.rawBody` from
   * a CONFIGURED parser. Applications created with `NestFactory.create()` are not affected.
   *
   * Independent of this setting, a 413 from either parser is answered with
   * `#LTNS_0304: Request body too large [<size>, limit <limit>]` instead of a bare
   * "request entity too large", and logged as a warning naming the route and the config key.
   *
   * @since 11.42.4
   *
   * @example
   * ```typescript
   * // Documents carry HTML: allow 2 MB of JSON, keep form posts at the default
   * bodyParser: { json: { limit: '2mb' } },
   * ```
   */
  bodyParser?: IBodyParserConfig;

  /**
   * Configuration for Brevo
   * See: https://developers.brevo.com/
   */
  brevo?: {
    /**
     * API key for Brevo
     */
    apiKey: string;

    /**
     * Regular expression for excluding (test) users
     * e.g. /@testuser.com$/i
     */
    exclude?: RegExp;

    /**
     * How often the SDK retries a failed send (408 / 429 / 5xx).
     *
     * The Brevo SDK defaults to 2 retries and honours `Retry-After` with a cap of 60 SECONDS per
     * attempt. `BrevoService.sendMail()` is awaited inside request handlers (e.g. the BetterAuth
     * email-verification hook), so a rate-limited Brevo can otherwise park a user-facing HTTP
     * request for roughly two minutes. The framework default of `0` keeps the request fast and
     * leaves retrying to the caller.
     *
     * @default 0
     */
    maxRetries?: number;

    /**
     * Default sender for Brevo
     */
    sender: {
      email: string;
      name: string;
    };

    /**
     * Whether a failed send should throw instead of resolving to `null`.
     *
     * `false` (default) preserves the historical contract: errors are logged and the method
     * resolves to `null`. Set `true` when the caller must not proceed on a silent failure — the
     * framework's own email-verification path checks the `null` either way.
     *
     * The thrown error is a `MailSendError` with `statusCode` and Brevo's `code`, without the SDK's message and `cause`:
     * both quote the recipient.
     *
     * @default false
     */
    throwOnError?: boolean;

    /**
     * Per-request timeout in seconds. Unset means no timeout — a hung connection is then bounded
     * only by the HTTP agent's own (300 s) limits, multiplied by `maxRetries`.
     *
     * @default 10
     */
    timeoutInSeconds?: number;
  };

  /**
   * Whether to use the compression middleware package to enable gzip compression.
   * See: https://docs.nestjs.com/techniques/compression
   */
  compression?: boolean | compression.CompressionOptions;

  /**
   * Whether a project's `GET /config` may answer (12.5.0+). The route lives in project code (the starter's
   * `ServerController`) and asks `configEndpointResponse()`, which decides with `isConfigEndpointEnabled()`.
   *
   * | Value | `local` / `ci` / `e2e` | every other environment (`develop`, `test`, `production`, …) |
   * |-------|------------------------|---------------------------------------------------------------|
   * | not set | answers | **404** |
   * | `true` | answers | answers |
   * | `false` | 404 | 404 |
   *
   * The answer is ALWAYS the redacted configuration (`ConfigService.getRedactedConfig()`): before 12.5.0 the
   * starter's endpoint returned the database URI, the auth secrets and the mail password to every administrator,
   * and a project created before the starter redacted kept doing so. A value that is not a boolean counts as not
   * set. Environment variable: `NSC__CONFIG_ENDPOINT=true`.
   *
   * @default undefined (answers only in `local`, `ci` and `e2e`)
   * @since 12.5.0
   */
  configEndpoint?: boolean;

  /**
   * Cookie configuration for authentication handling.
   *
   * Controls whether session cookies are set on authentication responses and
   * whether `cookie-parser` middleware is loaded.
   *
   * Accepts (Boolean Shorthand Pattern):
   * - `undefined` / `true`: Cookies enabled (token removed from response body)
   * - `false`: Cookies disabled (JWT-only mode, token stays in response body)
   * - `{ exposeTokenInBody: true }`: Cookies enabled AND token in response body
   *
   * JWT authentication via `Authorization: Bearer` header works independently
   * of this setting — always available regardless of cookie configuration.
   *
   * See: https://docs.nestjs.com/techniques/cookies
   *
   * @default true
   * @since 11.25.0 Changed default from false to true, added ICookiesConfig
   * @see ICookiesConfig
   */
  cookies?: boolean | ICookiesConfig;

  /**
   * CORS (Cross-Origin Resource Sharing) configuration.
   *
   * Controls which origins can access the API. Propagates to all layers:
   * GraphQL (Apollo), REST (Express), and BetterAuth (trustedOrigins).
   *
   * Origins are auto-derived from `appUrl` and `baseUrl` when available.
   * Use `cors.allowedOrigins` to add additional origins, or `cors.allowAll`
   * to allow all origins (development only).
   *
   * Accepts (Boolean Shorthand Pattern):
   * - `undefined` / `true` / `{}`: CORS enabled with auto-derived origins
   * - `false`: CORS disabled on all layers (including BetterAuth)
   * - `{ allowedOrigins: [...] }`: Additional origins beyond appUrl/baseUrl
   * - `{ allowAll: true }`: Allow all origins (not recommended for production)
   *
   * @default undefined (enabled with auto-derived origins)
   * @since 11.25.0
   * @see ICorsConfig
   */
  cors?: boolean | ICorsConfig;

  /**
   * Cron jobs configuration object with the name of the cron job function as key
   * and the cron expression or config as value
   */
  cronJobs?: Record<
    string,
    CronExpression | CronJobConfigWithTimeZone | CronJobConfigWithUtcOffset | Date | Falsy | string
  >;

  /**
   * Data sources: where models are stored.
   *
   * - absent: the `mongoose` configuration is the only data source — exactly as before
   * - a URL (`'postgres://…'`): that database is the default source for every model
   * - an object: a default source plus further `sources` and per-model exceptions (`models`)
   * - `false`: no database at all
   *
   * When this sets a default source and the project ALSO configures `mongoose` explicitly, that
   * MongoDB becomes the additional source named `mongoose`. Connection URLs are never logged with
   * their credentials.
   *
   * Which databases this version can actually wire is checked at boot; anything it cannot is refused
   * with a named error before any connection is attempted.
   *
   * @default undefined (the `mongoose` configuration)
   */
  database?: false | IDatabaseConfig | string;

  /**
   * When true, logs a debug message when prepareInput() changes the input type during process().
   * Enable only for debugging — has performance cost due to JSON.stringify on every process() call.
   *
   * @default false
   */
  debugProcessInput?: boolean;

  /**
   * One-time download links: a signed-in user asks for a link (`CoreDownloadTicketService.issue()`), the link works
   * once, for `ttlMinutes`, without a session — for a browser download, an `<a href>` in an app or a link an AI client
   * shows, where no `Authorization` header goes along. A producer the project registered builds the content when the
   * link is redeemed, as the ticket's user in its tenant (both checked again). Presence implies enabled — `true` / `{}`
   * enable it with the defaults, `{ enabled: false }` pre-configures. Absent: no model, no table, no route.
   *
   * @see IDownloadTickets
   * @since 12.19.2
   */
  downloadTickets?: boolean | IDownloadTickets;

  /**
   * SMTP and template configuration for sending emails
   */
  email?: {
    /**
     * Default Reply-To of every mail `EmailService.sendMail()` sends (12.3.2+): where a recipient's answer goes when it
     * should not reach the sender address, e.g. a shared support mailbox. An address, or `"Name" <address>`.
     *
     * Absent (the default) → no Reply-To header, exactly as before. A call overrides it with `replyTo`, and
     * `replyTo: false` sends that one mail without it. Set it through `NSC__EMAIL__DEFAULT_REPLY_TO`. Applies to the
     * SMTP path (nodemailer, `email.smtp`): Brevo and Mailjet templates carry their own reply-to.
     * @default undefined
     */
    defaultReplyTo?: string;

    /**
     * Data for default sender
     */
    defaultSender?: {
      /**
       * Default email for sending emails
       */
      email?: string;

      /**
       * Default name for sending emails
       */
      name?: string;
    };

    /**
     * Options for Mailjet
     */
    mailjet?: MailjetOptions;

    /**
     * Base of the link in the LEGACY password-reset mail (`/users/password/reset-request`).
     *
     * Three cases, and the difference between them is where the token lands:
     *
     * | Value                                   | Link the recipient gets                  |
     * | --------------------------------------- | ---------------------------------------- |
     * | contains `{token}`                      | placeholder replaced, wherever it sits   |
     * | set, but no `{token}`                   | token appended as a PATH segment         |
     * | not set (the default below)             | `?token=<token>`, per the default's shape |
     *
     * **Copying the default is safe; writing your own base is where it gets sharp.** The default
     * carries `{token}`, so pasting it lands in row one and behaves exactly as leaving the option
     * out. A base WITHOUT the placeholder lands in row two instead — same URL, different link. That
     * is deliberate: it is the convention the legacy flow has always used, and changing it would
     * silently break every project whose page reads a path parameter. It is also easy to walk into
     * by accident, so the framework logs a warning at boot for any configured value without a
     * placeholder. The way to silence it is to write `{token}` where you want the token, which
     * states the convention in the place it applies instead of leaving it implicit.
     *
     * Build the link with `CoreUserService.buildPasswordResetLink(token)` rather than by
     * concatenation. It returns `null` when it can resolve nothing — which is the difference
     * between sending no mail and sending one whose link reads `undefined/<token>`. The latter
     * happened in a downstream project and reached real recipients: the request succeeds, the mail
     * arrives, it looks right, and only the click reveals it, to somebody who by definition has no
     * second way in.
     *
     * Note this is separate from `betterAuth.emailVerification.passwordResetLink`, which serves the
     * IAM flow. Both DEFAULTS now point at the same page with `?token=`; what still differs is the
     * fallback for a configured value without a placeholder — path segment here, `?token=` there.
     * A project using both flows should point them at the same page, and writing `{token}` in both
     * makes them identical.
     *
     * @default `<appUrl>/auth/reset-password?token={token}`
     * @since 11.38.0
     *
     * @example
     * ```typescript
     * email: {
     *   // A page that reads the token from the path. Spelling out `{token}` is what keeps the
     *   // boot warning quiet — `'https://example.com/auth/reset-password'` produces the same
     *   // link, but leaves the reader guessing which convention was meant.
     *   passwordResetLink: 'https://example.com/auth/reset-password/{token}',
     * }
     * ```
     */
    passwordResetLink?: string;

    /**
     * Mail transport configuration for nodemailer.
     *
     * Accepts any transport type supported by `nodemailer.createTransport()`.
     * See {@link MailTransportOptions} for the full list including
     * `JSONTransport` / `{ jsonTransport: true }` for CI and e2e tests.
     */
    smtp?: MailTransportOptions;

    /**
     * Daily check of the SMTP access (12.25.1+), off by default: signs in to the server of `email.smtp` shortly after the start and then
     * every 24 hours, sends nothing, and writes one line for monitoring:
     * `mail-check v1 host=smtp-relay.brevo.com login=ok from=ok code=-`
     *
     * `true` or an object switches it on (`NSC__EMAIL__SMTP_CHECK__ENABLED=true`), for the environment whose
     * configuration carries it; `false`, `{ enabled: false }` or no value leaves it off. Worth it for a service that
     * sends mail rarely, or whose provider expires unused accesses. Each replica checks for itself.
     *
     * Only hosts in `hosts` are contacted; for any other the line says `login=skipped`. The connection must be encrypted:
     * without `secure` the check insists on STARTTLS, whatever `requireTLS` says.
     *
     * @default undefined (off); once on, `hosts: ['smtp-relay.brevo.com']`
     * @since 12.25.1
     */
    smtpCheck?: boolean | ISmtpCheck;

    /**
     * Verification link for email
     */
    verificationLink?: string;
  };

  /**
   * Environment
   * e.g. 'development'
   */
  env?: string;

  /**
   * Semantic version of the running build (e.g. from package.json / meta.json).
   *
   * Surfaced via the build-identity health indicator alongside the commit SHA.
   * Unlike the commit (which uniquely pins the exact build), the version is a
   * rarely-bumped semver and may legitimately differ between API and frontend.
   * When the image carries a build number (`APP_VERSION_BUILD`, since 12.14.0), its
   * Major.Minor are combined with it to `<Major>.<Minor>.<Build>`.
   *
   * @since 11.27.0
   */
  version?: string;

  /**
   * Configuration for the error code module
   *
   * Controls how error codes and translations are handled.
   *
   * @since 11.9.0
   *
   * @example
   * ```typescript
   * // Default: auto-register with core errors only
   * errorCode: undefined
   *
   * // Add project-specific error codes
   * errorCode: {
   *   additionalErrorRegistry: ProjectErrors,
   * }
   *
   * // Disable auto-registration to provide your own module
   * errorCode: {
   *   autoRegister: false,
   * }
   * ```
   */
  errorCode?: IErrorCode;

  /**
   * Exec a command after server is initialized
   * e.g. 'npm run docs:bootstrap'
   */
  execAfterInit?: string;

  /**
   * Configuration of the file module: where the bytes live (`storage`) and who
   * may reach them (`downloadRoles` / `uploadRoles` / `deleteRoles`).
   */
  file?: IFileConfig;

  /**
   * Filter configuration and defaults
   */
  filter?: {
    /**
     * Maximum limit for the number of results
     */
    maxLimit?: number;
  };

  /**
   * Configuration of the GraphQL module
   * see https://docs.nestjs.com/graphql/quick-start
   * and https://www.apollographql.com/docs/apollo-server/api/apollo-server/
   *
   * Set to `false` to completely disable GraphQL (no GraphQLModule, no /graphql endpoint).
   */
  graphQl?:
    | false
    | {
        /**
         * Driver configuration for Apollo
         */
        driver?: ApolloDriverConfig;

        /**
         * Subscription authentication
         */
        enableSubscriptionAuth?: boolean;

        /**
         * Maximum complexity of GraphQL requests
         */
        maxComplexity?: number;

        /**
         * Module options (forRootAsync)
         */
        options?: GqlModuleAsyncOptions;

        /**
         * How long an open GraphQL WebSocket connection may go without re-checking its authorization,
         * in milliseconds.
         *
         * A WebSocket is authorized at the handshake. Before 11.42.3 that was also the last check: a
         * removed membership, a deactivated tenant, a withdrawn role or a revoked session took effect
         * on every new request and on none of the sockets already open. Now a connection is re-checked
         * at once when an invalidation names it (`CoreTenantGuard.invalidateUser()` /
         * `invalidateTenant()` / `invalidateAll()`, a role change through `CoreUserService`, a
         * password reset), and before an event is delivered or an operation runs once its last check
         * is older than this value — the bound for a change nobody invalidated, such as a sign-out or a
         * membership edited directly in the database. A connection whose rights changed is closed with
         * 4403, which the graphql-ws client retries: it reconnects and continues with the current
         * rights, or is refused at the handshake.
         *
         * - `undefined` → 30000
         * - `0` → re-check on every operation and every event (one session lookup each)
         * - `false` → no time-based re-check; invalidations still apply
         * - anything else that is not a non-negative number → 30000, never "off"
         *
         * Applies to connections registered by `CoreModule`'s own `onConnect`. A project that replaces
         * `onConnect` through `graphQl.driver.subscriptions` registers its connections with
         * `registerWsConnection()` to keep this.
         *
         * @default 30000
         * @since 11.42.3
         */
        subscriptionRevalidationMs?: false | number;
      };

  /**
   * Whether to activate health check endpoints
   *
   * Presence implies enabled: the block registers `GET /health-check` (liveness) and the `healthCheck` query. With
   * `readiness` (12.11.0) a readiness endpoint `GET /health-check/ready` sits beside it. A project adds checks of its
   * own by extending `CoreHealthCheckService` and overriding `additionalHealthIndicators(kind)` — registered through
   * `CoreModule.forRoot(env, { healthCheck: { service: HealthCheckService } })`.
   */
  healthCheck?: {
    /**
     * Configuration of single health checks
     */
    configs?: {
      /**
       * Configuration for the build-identity health indicator.
       *
       * Always reports status "up" and surfaces the running build's commit SHA,
       * version and environment under the health check's `info`/`details`, so a
       * drifted / stale container can be detected after a partial rollout. The
       * commit is read from `process.env.APP_VERSION_COMMIT` (baked at build
       * time from the CI commit SHA); `version` comes from {@link IServerOptions.version}.
       * With `process.env.APP_VERSION_BUILD` (the CI pipeline counter, since 12.14.0) the
       * indicator also reports `build`, and `version` becomes `<Major>.<Minor>.<Build>`.
       *
       * @since 11.27.0
       */
      build?: {
        /**
         * Whether to include build identity in the health check (default: true)
         */
        enabled?: boolean;
      };

      /**
       * Configuration for database health check
       */
      database?: {
        /**
         * Whether to enable the database health check
         */
        enabled?: boolean;

        /**
         * Key in result JSON
         */
        key?: string;

        /**
         * Database health check options. `timeout` (ms) applies to the MongoDB ping and to every SQL source;
         * default: 2000 (`DEFAULT_DATABASE_PING_TIMEOUT_MS`)
         */
        options?: MongoosePingCheckSettings;
      };

      /**
       * Configuration for memory heap health check
       */
      memoryHeap?: {
        /**
         * Whether to enable the memory heap health check
         */
        enabled?: boolean;

        /**
         * Memory limit in bytes
         */
        heapUsedThreshold?: number;

        /**
         * Key in result JSON
         */
        key?: string;
      };

      /**
       * Configuration for memory resident set size health check
       */
      memoryRss?: {
        /**
         * Whether to enable the memory resident set size health check
         */
        enabled?: boolean;

        /**
         * Key in result JSON
         */
        key?: string;

        /**
         * Memory limit in bytes
         */
        rssThreshold?: number;
      };

      /**
       * Configuration for disk space health check
       */
      storage?: {
        /**
         * Whether to enable the disk space health check
         */
        enabled?: boolean;

        /**
         * Key in result JSON
         */
        key?: string;

        /**
         * Disk health indicator options
         */
        options?: DiskHealthIndicatorOptions;
      };
    };

    /**
     * Whether the health check endpoints are registered. The block's presence enables them; `false`
     * leaves them out (GET /health-check and the `healthCheck` query answer 404 / are absent) while
     * keeping the configured checks for later. Honoured since 11.42.9 — before, any `healthCheck`
     * object registered the endpoints, `enabled: false` included.
     * @default true (when `healthCheck` is set)
     */
    enabled?: boolean;

    /**
     * Readiness endpoint `GET /health-check/ready` beside the liveness check `GET /health-check` (12.11.0).
     *
     * Boolean shorthand, presence implies enabled: absent, `false` or `{ enabled: false }` registers nothing (the
     * route answers 404) and leaves the health check as it was; `true` or `{}` registers it with the default checks.
     * Public like the liveness check (`@Roles(S_EVERYONE)`), REST only. It answers 200 while every check is up and
     * 503 when one is down — and `shutting_down` from the first SIGTERM / SIGINT on when `installGracefulShutdown(app)`
     * handles the signals with a `shutdownDelayMs`: it marks the shutdown before its `shutdownDelayMs` wait, so a load balancer polling readiness
     * stops routing to the replica while it still serves (without it, only Terminus' own state applies, which comes
     * inside `app.close()`, right before the server closes). Add checks of your own through
     * `CoreHealthCheckService.additionalHealthIndicators('readiness')`.
     *
     * @default undefined (no readiness endpoint)
     * @since 12.11.0
     */
    readiness?:
      | boolean
      | {
          /**
           * The checks of `configs` the readiness check runs, with the key, thresholds and options configured there:
           * any of `database` (MongoDB ping and every SQL source), `memoryHeap`, `memoryRss`, `storage`, `build`. A
           * listed check runs whatever `configs.<check>.enabled` says — that flag decides for `GET /health-check`.
           * A comma-separated string is read as a list (what `NSC__HEALTH_CHECK__READINESS__CHECKS` gives); unknown
           * names are ignored with a warning; `[]` runs only the project's own readiness indicators.
           *
           * @default ['database', 'build']
           */
          checks?: ('build' | 'database' | 'memoryHeap' | 'memoryRss' | 'storage')[] | string;

          /**
           * `false` pre-configures the readiness endpoint without registering it.
           * @default true (when `readiness` is set)
           */
          enabled?: boolean;
        };
  };

  /**
   * Hostname of the server
   * default: localhost
   */
  hostname?: string;

  /**
   * Hub admin area (operator cockpit).
   *
   * A build-free, ADMIN-gated dashboard of runtime information and admin tools (dashboard,
   * diagnostics, logs, request traces, query profiler, migrations, DB stats, models/ERD, files,
   * cron jobs, error codes, masked config, auth-migration progress, email preview, built-in mailbox,
   * AI panel).
   *
   * Follows "presence implies enabled" — but is NEVER enabled implicitly. It must be switched on per
   * environment (here or via `NSC__HUB__*`); no environment inherits it.
   * - `true` / `{}`: enabled at `/hub`, admin-only, default collectors (logs + traces on, queries off)
   * - `{ path: 'admin/hub', collectors: { queries: true } }`: custom path + query profiling
   * - `{ enabled: false }` / `undefined`: disabled — every Hub route answers 404
   *
   * @default undefined (disabled)
   */
  hub?: boolean | IHubConfig;

  /**
   * Ignore selections in fieldSelection
   * [ConfigService must be integrated in ModuleService]
   * If truly (default): select fields will be ignored and only populate fields in fieldSelection will be respected
   * If falsy: select and populate information in fieldSelection will be respected
   *
   * Hint: falsy may cause problems with CheckSecurityInterceptor
   * because the checks may miss fields that were not explicitly requested
   */
  ignoreSelectionsForPopulate?: boolean;

  /**
   * Configuration of JavaScript Web Token (JWT) module
   *
   * Hint: The secrets of the different environments should be different, otherwise a JWT can be used in different
   * environments, which can lead to security vulnerabilities.
   */
  jwt?: IJwt &
    JwtModuleOptions & {
      /**
       * Configuration for refresh Token (JWT)
       * Hint: The secret of the JWT and the Refresh Token should be different, otherwise a new RefreshToken can also be
       * requested with the JWT, which can lead to a security vulnerability.
       */
      refresh?: IJwt & {
        /**
         * Whether renewal of the refresh token is permitted
         * If falsy (default): during refresh only a new token, the refresh token retains its original term
         * If true: during refresh not only a new token but also a new refresh token is created
         */
        renewal?: boolean;
      };

      /**
       * Time period in milliseconds
       * in which the same token ID is used so that all parallel token refresh requests of a device can be generated.
       * default: 0 (every token includes a new token ID, all parallel token refresh requests must be prevented by the client or processed accordingly)
       */
      sameTokenIdPeriod?: number;
    };

  /**
   * Load a local configuration file and merge it over this environment's configuration
   * - `false` / unset: nothing is loaded
   * - `true`: `config.json` in the working directory, else `src/config.json`
   * - string: path to the file, relative to the working directory. `.json` is read as JSON, anything else is loaded
   *   as a module and its default export used
   *
   * Read synchronously, merged before `getEnvironmentConfig()` returns. Until 12.0.0 the file was searched next to
   * nest-server's own config helper and merged asynchronously, so it never reached the configuration.
   * @default false
   */
  loadLocalConfig?: boolean | string;

  /**
   * Log exceptions through `HttpExceptionLogFilter` (registered in `main.ts`, which reads this value itself when
   * constructed without options). `true` / `{}` take the defaults per status class: a 404 is not logged, any other
   * 4xx is one line (status, method, path without query string, message), a 5xx is that line plus the stack. An
   * object sets each class to `false` (nothing), `'line'` or `'stack'`; `true` means the class's own on-form (12.15.2,
   * DEV-4512). `false` registers no filter.
   */
  logExceptions?: boolean | IHttpExceptionLogOptions;

  /**
   * Mail outbox (DEV-4433): every mail of `EmailService` — the framework's auth mails included — is stored first and
   * delivered from the store; a failed delivery is retried with backoff up to `maxAttempts`, and with several replicas
   * exactly one delivers each mail. Presence implies enabled — `true` / `{}` enable it with the defaults,
   * `{ enabled: false }` pre-configures. Absent: mail is sent directly, as before.
   *
   * @see IMailOutbox
   * @since 12.12.0
   */
  mailOutbox?: boolean | IMailOutbox;

  /**
   * Configuration for Mongoose
   */
  mongoose?: {
    /**
     * Collation allows users to specify language-specific rules for string comparison,
     * such as rules for letter-case and accent marks.
     */
    collation?: CollationOptions;

    /**
     * Whether to create SVG-Diagrams of mongoose models
     * @beta
     */
    modelDocumentation?: boolean;

    /**
     * Mongoose module options
     */
    options?: MongooseModuleOptions;

    /**
     * Mongoose supports a separate strictQuery option to avoid strict mode for query filters.
     * This is because empty query filters cause Mongoose to return all documents in the model, which can cause issues.
     * See: https://github.com/Automattic/mongoose/issues/10763
     * and: https://mongoosejs.com/docs/guide.html#strictQuery
     * default: false
     */
    strictQuery?: boolean;

    /**
     * Mongoose connection string
     */
    uri: string;
  };

  /**
   * Multi-tenancy configuration for tenant-based data isolation.
   *
   * When enabled, provides header-based tenant selection with membership validation.
   * The active tenant is determined by the X-Tenant-Id header on each request.
   * A global Mongoose plugin automatically filters all queries by `tenantId`.
   *
   * Follows the "presence implies enabled" pattern:
   * - `undefined`: Disabled (no overhead, backward compatible)
   * - `{}`: Enabled with defaults (X-Tenant-Id header, admin bypass)
   * - `{ enabled: false }`: Pre-configured but disabled
   *
   * The plugin activates automatically on any schema that has a `tenantId` field.
   * Schemas without `tenantId` are not affected.
   *
   * @since 11.21.0
   * @default undefined (disabled)
   *
   * @example
   * ```typescript
   * // Enable with defaults
   * multiTenancy: {},
   *
   * // Enable with excluded schemas and custom header
   * multiTenancy: {
   *   // excludeSchemas turns isolation OFF per model — see IMultiTenancy.excludeSchemas
   *   excludeSchemas: [],
   *   headerName: 'x-tenant-id',
   * },
   * ```
   */
  multiTenancy?: IMultiTenancy;

  /**
   * Permissions report module (development tool).
   *
   * When enabled, provides an interactive HTML report at /permissions
   * showing all @Roles, @Restricted decorators, and security gaps.
   *
   * Follows the "presence implies enabled" pattern:
   * - `true`: Enabled with defaults (admin-only access)
   * - `{ role: 'S_EVERYONE' }`: Enabled with custom role for access
   * - `{ role: false }`: Enabled without auth check
   * - `{ enabled: false }`: Explicitly disabled
   *
   * @default undefined (disabled)
   *
   * @example
   * ```typescript
   * // Enable for local/development (admin-only)
   * permissions: true,
   *
   * // Enable with public access (no auth needed)
   * permissions: { role: false },
   * ```
   */
  permissions?: boolean | IPermissions;

  /**
   * Port number of the server
   * e.g. 8080
   */
  port?: number;

  /**
   * Optional central Redis connection used by all distributed features
   * (rate limiting, cron deduplication, GraphQL subscriptions, caches, Hub collectors).
   *
   * Follows the "presence implies enabled" pattern:
   * - undefined: no Redis — all features fall back to their process-local behavior
   * - true or {}: enabled with defaults (localhost:6379, db 0)
   * - { enabled: false, ... }: pre-configured but disabled
   *
   * Requires the optional peer dependency `ioredis` to be installed.
   *
   * @default undefined (disabled)
   */
  redis?: boolean | IRedisConfig;

  /**
   * Optional central S3-compatible object storage (AWS S3, MinIO, ...).
   *
   * Used by CoreFileService (when `file.storage: 's3'`) and as TUS upload staging.
   * Follows the "presence implies enabled" pattern; without this config,
   * files stay in GridFS and TUS stages on local disk as before.
   *
   * Requires the optional peer dependency `@aws-sdk/client-s3`
   * (and `@aws-sdk/s3-request-presigner` for presigned downloads).
   *
   * @default undefined (disabled)
   */
  s3?: IS3Config;

  /**
   * Configuration for security pipes and interceptors
   */
  security?: {
    /**
     * Whether the outbound URL guard (`outboundFetch`, `assertOutboundUrlAllowed`,
     * `createOutboundDispatcher`) may reach INTERNAL addresses — loopback, private networks,
     * link-local incl. the cloud metadata service.
     *
     * The guard is for URLs a USER entered (webhooks, export targets); configured targets do not use
     * it. Unset, internal targets are allowed in the `local`, `e2e` and `ci` environments and
     * refused everywhere else. `true` / `false` decide it explicitly
     * (`NSC__SECURITY__ALLOW_PRIVATE_OUTBOUND_TARGETS`). To free a single internal host, pass
     * `allowedHosts` to the call instead of opening all of them.
     *
     * @default undefined (allowed only in local, e2e and ci — not in `test`, a deployed stage in starter-based projects)
     * @since 11.42.0
     */
    allowPrivateOutboundTargets?: boolean;

    /**
     * Check restrictions for output (models and output objects)
     * See @lenne.tech/nest-server/src/core/common/interceptors/check-response.interceptor.ts
     */
    checkResponseInterceptor?:
      | boolean
      | {
          /**
           * Check the object itself for restrictions
           * (the class restriction is not only default for properties but object itself)
           * default = false (to act like Roles)
           */
          checkObjectItself?: boolean;

          /**
           * Whether to log if a restricted field is found or process is slow
           * boolean or number (time in ms)
           * default = false
           */
          debug?: boolean | number;

          /**
           * Whether to ignore fields with undefined values
           * default = true
           */
          ignoreUndefined?: boolean;

          /**
           * Merge roles of object and properties
           * default = true (to act like Roles)
           */
          mergeRoles?: boolean;

          /**
           * Whether objects that have already been checked should be ignored
           * Objects with truly property `_objectAlreadyCheckedForRestrictions` will be ignored
           * default = true
           */
          noteCheckedObjects?: boolean;

          /**
           * Remove undefined values from result array
           * default = true
           */
          removeUndefinedFromResultArray?: boolean;

          /**
           * Whether to throw an error if a restricted field is found
           * default = false (for output objects)
           */
          throwError?: boolean;
        };

    /**
     * Process securityCheck() methode of Object before response
     * See @lenne.tech/nest-server/src/core/common/interceptors/check-security.interceptor.ts
     * default = true
     */
    checkSecurityInterceptor?:
      | boolean
      | {
          /**
           * Whether to log if a process is slow
           * boolean or number (time in ms)
           * default = false
           */
          debug?: boolean | number;

          /**
           * Whether objects with truly property `_objectAlreadyCheckedForRestrictions` will be ignored
           * default = true
           */
          noteCheckedObjects?: boolean;

          /**
           * Whether to remove known secret fields as a fallback safety net.
           * Applied after securityCheck() to catch any remaining secrets.
           * default = true
           *
           * @since 11.18.0
           */
          removeSecretFields?: boolean;

          /**
           * List of field names to remove in the fallback secret removal.
           * Only used when removeSecretFields is true.
           * Note: security.secretFields (global) takes precedence over this setting if both are defined.
           * Use this for interceptor-specific overrides, or security.secretFields for a global default.
           * default = ['password', 'verificationToken', 'passwordResetToken', 'refreshTokens', 'tempTokens']
           *
           * @since 11.18.0
           */
          secretFields?: string[];
        };

    /**
     * Map incoming plain objects to meta-type and validate
     * See @lenne.tech/nest-server/src/core/common/pipes/map-and-validate.pipe.ts
     * default = true
     */
    mapAndValidatePipe?:
      | boolean
      | {
          /**
           * How to handle input properties not decorated with @UnifiedField.
           * Applies recursively to nested objects.
           * Only applies to classes with at least one @UnifiedField.
           *
           * - 'strip' (default): Silently remove non-whitelisted properties
           * - 'error': Throw BadRequestException listing the forbidden properties
           * - false: Disable check entirely (allow all properties)
           *
           * @default 'strip'
           */
          nonWhitelistedFields?: 'strip' | 'error' | false;

          /**
           * Answer 400 (`#LTNS_0306`) when a request value arrives as an object where the route declares a
           * string, number or boolean: `@Body('token') token: string`, likewise `@Query(…)` and `@Param(…)`.
           *
           * Such a parameter used to receive the value unchecked — the declared type is erased at runtime — so
           * `{ "token": { "$ne": null } }` reached the service as a MongoDB operator (DEV-4143: a password-reset
           * token that set somebody else's password). Only a plain object is refused; `null` and arrays pass.
           * Not covered: parameters typed as a class (validated by their DTO), as `any`, or as a union the
           * compiler emits as `Object` (`tsc` with `strictNullChecks` does so for `string | undefined`; SWC does
           * not), and a number at a `string` parameter (MySQL / MariaDB compare it numerically). Guard those
           * values at the query with `isQueryableString()`.
           *
           * Only an explicit `false` switches the check off.
           *
           * @default true
           * @since 12.8.0
           */
          rejectObjectsForPrimitiveTypes?: boolean;
        };

    /**
     * Remove every cookie value that is not a string from `req.cookies` (and from `req.signedCookies`
     * everything but strings and `false`, cookie-parser's invalid-signature marker) before any middleware or
     * guard reads it.
     *
     * cookie-parser turns a cookie value starting with `j:` into the parsed JSON, so
     * `iam.session_token=j:{"$ne":null}` arrived as an object and a session lookup read it as an operator
     * (DEV-4138); on MySQL / MariaDB a number (`j:7`) did the same. The framework writes only string cookies.
     * Implemented by `StringCookiesMiddleware`, registered by `CoreModule` for all routes.
     *
     * Only an explicit `false` switches it off (for a project that deliberately writes object cookies with
     * `res.cookie(name, object)` and reads them back).
     *
     * @default true
     * @since 12.8.0
     */
    stringCookiesOnly?: boolean;

    /**
     * Log errors without credentials and personal data: what Nest logs for an error nobody handled (REST and GraphQL),
     * the lines of `HttpExceptionLogFilter`, `DatabaseUnavailableFilter` and `MongooseCastErrorFilter`. Masked are the
     * values a database quotes (`dup key: { … }`), e-mail addresses, tokens, passwords and URL credentials; data attached
     * to the error (`keyValue`, `parameters`, a request) is left out. Message, stack frames, codes and the names of
     * index, table and column stay. The response and the error a filter receives do not change.
     *
     * For log lines of your own: `errorForLog(error)`, `errorTextForLog(text)`.
     *
     * `false` logs errors as they are, and every boot logs a `SECURITY WARNING`.
     *
     * @default true
     * @since 12.25.0
     */
    maskErrorLogs?: boolean;

    /**
     * Answer a Mongoose `CastError` caused by the client as a client error instead of a 500.
     * See @lenne.tech/nest-server/src/core/common/filters/mongoose-cast-error.filter.ts
     *
     * A malformed id in a route parameter (`GET /users/not-an-id`) answers 404
     * (`ErrorCode.RESOURCE_NOT_FOUND`), one in the query string or the body 400
     * (`ErrorCode.INVALID_FIELD_FORMAT`); GraphQL likewise for a top-level argument and a nested input.
     * A failed cast on a value the request does not contain (stored data, server code) stays a 500.
     *
     * Covers casts Mongoose performs while running a query or an update (`findById`, filters,
     * `findByIdAndUpdate`). A malformed id in a document being created (`save()`, `create()`,
     * `insertMany()`) is a Mongoose `ValidationError` instead and stays a 500 — validate such ids in the
     * input (`validator: () => [IsMongoId()]`).
     *
     * Registered by `CoreModule` as `APP_FILTER`. `false` restores the previous behaviour, in which every
     * `CastError` answered 500.
     *
     * @default true
     * @since 11.42.16
     */
    mongooseCastErrorFilter?: boolean;

    /**
     * Answer a request that failed because the database was briefly unreachable (a restarting server, a MongoDB primary
     * stepping down, a reset connection) with 503 and `ErrorCode.DATABASE_UNAVAILABLE` instead of 500, so clients and
     * monitoring tell a passing outage from a defect. `Retry-After` is set only where repeating is safe: GET, HEAD and
     * OPTIONS, and an operation that provably never reached the database. A write whose connection broke while it ran
     * gets no `Retry-After`, because it may have happened. GraphQL answers with `SERVICE_UNAVAILABLE`. Registered by
     * `CoreModule` as `APP_FILTER`; it claims only such errors, so every other error reaches the filters it reached
     * before. `false` restores the 500.
     *
     * @default true
     * @since 12.16.0
     */
    databaseUnavailableFilter?: boolean;

    /**
     * Mongoose password hashing plugin - automatically hashes passwords on save/update
     * (save, findOneAndUpdate, updateOne, updateMany).
     * Prevents plaintext passwords even when CrudService.process() is bypassed.
     * Already-hashed values (BCrypt pattern /^\$2[aby]\$\d+\$/) are detected and skipped
     * to prevent double-hashing.
     *
     * For sentinel/lock values (e.g. '!LOCKED:REQUIRES_PASSWORD_RESET'), configure
     * skipPatterns so they are preserved as-is and not hashed.
     *
     * default = true (opt-out via false)
     *
     * @example
     * ```typescript
     * // Default: hash all passwords
     * mongoosePasswordPlugin: true,
     *
     * // Skip sentinel values used for account locking
     * mongoosePasswordPlugin: { skipPatterns: ['^!LOCKED:'] },
     *
     * // Disable entirely
     * mongoosePasswordPlugin: false,
     * ```
     *
     * @since 11.18.0
     */
    mongoosePasswordPlugin?:
      | boolean
      | {
          /**
           * Regex patterns for password values that should NOT be hashed.
           * Use this for sentinel/lock values like '!LOCKED:REQUIRES_PASSWORD_RESET'
           * that are intentionally invalid hashes to prevent login.
           * Patterns are matched against the raw password value.
           *
           * @example ['^!LOCKED:', '^\\$NOHASH\\$']
           */
          skipPatterns?: (string | RegExp)[];
        };

    /**
     * Mongoose audit fields plugin - automatically sets createdBy/updatedBy fields
     * on save/update operations.
     * Uses RequestContext (AsyncLocalStorage) to access the current user —
     * requires RequestContextMiddleware to be active (registered automatically by CoreModule).
     * Only activates on schemas that have createdBy and/or updatedBy fields defined.
     * default = true (opt-out via false)
     *
     * @since 11.18.0
     */
    mongooseAuditFieldsPlugin?: boolean;

    /**
     * Mongoose role guard plugin - prevents unauthorized users from escalating roles
     * via save/update operations.
     * Uses RequestContext (AsyncLocalStorage) to access the current user —
     * requires RequestContextMiddleware to be active (registered automatically by CoreModule).
     * System operations without a request context (e.g. migrations) are allowed through.
     *
     * By default, only ADMIN users can assign roles. Use allowedRoles to permit
     * additional roles (e.g. ORGA, COMPANY_ADMIN) to assign roles to other users.
     *
     * default = true (opt-out via false)
     *
     * @example
     * ```typescript
     * // Default: only ADMIN can assign roles
     * mongooseRoleGuardPlugin: true,
     *
     * // Allow ADMIN and custom roles to assign roles
     * mongooseRoleGuardPlugin: { allowedRoles: ['ORGA', 'COMPANY_ADMIN'] },
     *
     * // Disable entirely
     * mongooseRoleGuardPlugin: false,
     * ```
     *
     * @since 11.18.0
     */
    mongooseRoleGuardPlugin?:
      | boolean
      | {
          /**
           * Additional roles (beyond ADMIN) that are allowed to assign roles to other users.
           * ADMIN is always implicitly allowed — no need to include it here.
           */
          allowedRoles?: string[];
        };

    /**
     * ResponseModelInterceptor - auto-converts plain objects/Mongoose documents
     * to model instances with securityCheck() and correct constructor metadata.
     * Ensures @Restricted field filtering and securityCheck() work even when
     * CrudService.process() is bypassed.
     *
     * Model class resolution order:
     * 1. Explicit @ResponseModel(ModelClass) decorator
     * 2. GraphQL TypeMetadataStorage (automatic for @Query/@Mutation return types)
     * 3. Swagger @ApiOkResponse / @ApiCreatedResponse type (automatic for REST)
     * 4. No conversion (existing interceptors work as before)
     *
     * Results are cached per route handler for zero-cost subsequent lookups.
     * default = true (opt-out via false)
     *
     * @since 11.18.0
     */
    /**
     * Browser security headers (HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy).
     *
     * Set on EVERY response, including the ones a guard rejects — they are registered as
     * middleware, so a `401` carries them too.
     *
     * `true` / `{}` / omitted → enabled with the safe defaults. `false` → no headers at all.
     * A reverse proxy setting the same headers wins, because it writes last; this layer exists so
     * that a deployment without one, or a local instance, is not bare.
     *
     * @default true
     * @since 11.38.0
     */
    headers?: boolean | ISecurityHeaders;

    responseModelInterceptor?:
      | boolean
      | {
          /**
           * Log a warning when auto-conversion from plain object to model occurs.
           * Useful for identifying services that bypass CrudService.
           * default = false
           */
          debug?: boolean;
        };

    /**
     * TranslateResponseInterceptor - automatically applies _translations
     * to response objects based on the Accept-Language header of the request.
     * Reads @Translatable field values from _translations and overwrites
     * the base-language field with the requested translation.
     * Includes early bailout: skips recursive traversal when no _translations
     * are present in the response.
     * Ensures translations work even when CrudService.process() is bypassed.
     * default = true (opt-out via false)
     *
     * @since 11.18.0
     */
    translateResponseInterceptor?: boolean;

    /**
     * Enforce `@Roles()` in an application without an auth module (Better-Auth switched off, no legacy Auth module).
     * Nobody can sign in there, so every route that asks for more than `S_EVERYONE` answers 401, unless the project
     * sets `request.user` itself (a middleware, or a guard of the root module) — then that user's roles are checked.
     * A roles guard the application provides under `ROLE_GUARD` decides instead; this one calls it. No effect while an
     * auth module is active.
     *
     * SECURITY: `false` leaves `@Roles()` unenforced — every route is PUBLIC unless a guard of the project checks it. The
     * boot then logs a `SECURITY WARNING` naming the routes. Only for a project whose own guard decides access.
     *
     * @default true (before 12.21.0 such routes were public)
     * @since 12.21.0
     */
    rolesGuardWithoutAuth?: boolean;

    /**
     * Who may call a route, as `@Roles()` on the handler and on its controller / resolver decide it — the same rule
     * for REST, GraphQL, AI agent functions, MCP tools taken from a route (`rolesOfRoute()`), the API-token check and
     * the Swagger document (12.17.0).
     *
     * @since 12.17.0
     */
    routeRoles?: IRouteRolesConfig;

    /**
     * Let a client filter and sort only by fields it may read: `CrudService.find()`, `findOne()` and `findAndCount()`
     * check the fields of `FilterArgs` against the `@Restricted()` of the model and refuse others with 403 (401 without
     * a user). A field readable on certain records only (`S_CREATOR`, `S_SELF`, `memberOf`) limits the result to those
     * records. Fields of `security.secretFields` are refused for everybody. Conditions the server builds itself,
     * `force` and work outside a request are not checked.
     *
     * SECURITY: `false` lets clients find out values the response leaves out, by filtering or sorting for them. Every
     * boot then logs a `SECURITY WARNING`.
     *
     * @default true
     * @since 12.25.0
     */
    filterFieldRestrictions?: boolean;

    /**
     * Refuse to start a deployment (every environment except `local`, `ci`, `e2e`) whose secrets protect nothing: a
     * publicly known default, one shorter than 32 characters, or one value for two purposes. Checked are `jwt.secret`,
     * `jwt.refresh.secret`, the secret Better-Auth signs with, `ai.encryptionSecret`, `ai.mcp.oauthSecret`,
     * `apiTokens.encryptionKey`, `sync.cursorSecret` and `SECRETS_ENCRYPTION_KEY`, each only while it is in use. The
     * last five may share one key.
     *
     * `{ allow: ['ai.encryptionSecret'] }` accepts single settings, for a secret that cannot be changed before the data
     * it encrypted is entered again.
     *
     * SECURITY: `false` accepts all of them. Accepted findings are named in a `SECURITY WARNING` at every boot.
     *
     * @default true
     * @since 12.25.0
     */
    secretCheck?: boolean | { allow?: string | string[] };

    /**
     * Global list of field names that should always be removed from responses.
     * This is a fallback safety net applied after all other security checks.
     * Takes precedence over checkSecurityInterceptor.secretFields if both are set.
     * default = ['password', 'verificationToken', 'passwordResetToken', 'refreshTokens', 'tempTokens']
     *
     * @since 11.18.0
     */
    secretFields?: string[];
  };

  /**
   * Whether to enable verification and automatic encryption for received passwords that are not in sha256 format
   * default = false, sha256 format check: /^[a-f0-9]{64}$/i
   */
  sha256?: boolean;

  /**
   * Delay in milliseconds between receiving a shutdown signal and starting the
   * NestJS shutdown sequence. Gives load balancers time to deregister the
   * instance before in-flight connections are drained (zero-downtime deploys).
   *
   * Requires `installGracefulShutdown(app)` in main.ts, which REPLACES
   * `server.enableShutdownHooks()` — keeping both makes Nest close the app in
   * parallel with the wait, so the delay silently never happens.
   *
   * Keep it well below the orchestrator grace period and leave room for the
   * drain that follows (Compose 10s, Kubernetes 30s, diagnostics watchdog 30s);
   * exceeding any of them means SIGKILL mid-wait and no shutdown hook runs.
   * Warns above 10000, capped at 60000.
   *
   * @default 0 (no delay)
   */
  shutdownDelayMs?: number;

  /**
   * Configuration for useStaticAssets
   */
  staticAssets?: {
    /**
     * Additional options for useStaticAssets
     * e.g. {prefix: '/public/'}
     */
    options?: ServeStaticOptions;

    /**
     * Root directory for static assets
     * e.g. join(__dirname, '..', 'public')
     */
    path?: string;
  };

  /**
   * Offline sync (`docs/offline-sync-protocol.md`): `GET/POST /sync/{model}` for the models whose service carries
   * `@SyncService()` and whose model is declared with `@PersistedModel({ sync })`. Presence implies enabled — `true`
   * or `{}` enables it with the defaults, `{ enabled: false }` pre-configures without enabling. Absent: no route, no
   * store, no code path.
   *
   * @since 12.2.0
   */
  sync?: boolean | ISync;

  /**
   * Whether `setupSwagger()` serves the API documentation (12.7.0+), decided by `isSwaggerEnabled()`.
   *
   * | Value | `local` / `ci` / `e2e` | every other environment (`develop`, `test`, `production`, …) |
   * |-------|------------------------|---------------------------------------------------------------|
   * | not set | served | **off** |
   * | `true` | served | served |
   * | `false` | off | off |
   *
   * Off mounts nothing: neither `/swagger` and `/swagger-api-tokens` nor `/api-docs-json` and
   * `/api-docs-api-tokens-json` (or the paths `setupSwagger()` was given) — they answer 404. Before 12.7.0 every
   * project that called `setupSwagger()` published its full API description on every stage. A value that is not a
   * boolean counts as not set. Environment variable: `NSC__SWAGGER=true`.
   *
   * @default undefined (served only in `local`, `ci` and `e2e`)
   * @since 12.7.0
   */
  swagger?: boolean;

  /**
   * System setup configuration for initial admin creation.
   *
   * When enabled, provides REST endpoints for creating the first admin user
   * on a fresh deployment (zero users in the database).
   *
   * Enabled by default when BetterAuth is active. Explicitly disable with:
   * - `{ enabled: false }`: Disabled
   *
   * Auto-creation via config/ENV (no REST call needed):
   * - `{ initialAdmin: { email: '...', password: '...' } }`
   * - `NSC__SYSTEM_SETUP__INITIAL_ADMIN__EMAIL` + `NSC__SYSTEM_SETUP__INITIAL_ADMIN__PASSWORD`
   *
   * The anonymous `POST /system-setup/init` is open only in `local`, `ci` and `e2e` unless `httpInit` opens it
   * (12.4.0+, see {@link ISystemSetup.httpInit}).
   *
   * @since 11.14.0
   *
   * @example
   * ```typescript
   * // Enabled by default (no config needed when BetterAuth is active)
   *
   * // Disable explicitly
   * systemSetup: { enabled: false },
   *
   * // Auto-create admin on server start (useful for Docker/CI)
   * systemSetup: {
   *   initialAdmin: {
   *     email: process.env.INITIAL_ADMIN_EMAIL,
   *     password: process.env.INITIAL_ADMIN_PASSWORD,
   *   },
   * },
   * ```
   */
  systemSetup?: ISystemSetup;

  /**
   * Templates
   */
  templates?: {
    /**
     * View engine
     * e.g. 'ejs'
     */
    engine?: string;

    /**
     * Directory for templates
     *  e.g. join(__dirname, '..', 'templates')
     */
    path?: string;
  };

  /**
   * Rate limit for a project's routes, on top of `@nestjs/throttler` (DEV-4431): `@Throttle()` on a route or a
   * controller limits it per client IP, over the limit it answers 429 with `Retry-After`. Presence implies enabled —
   * `true` / `{}` enable it with the defaults, `{ enabled: false }` pre-configures. Absent: no guard, no storage, no
   * table — nothing changes.
   *
   * Counted per client IP as `request.ip` reports it, so `trustProxy` must name the proxies in front of the app.
   * The counters live in memory (default), in Redis (default when `redis` is configured) or in the project's database
   * (`storage: 'database'`, MongoDB or SQL, exact across replicas without Redis).
   *
   * @see IThrottler
   * @since 12.12.0
   *
   * @example
   * ```typescript
   * throttler: { storage: 'database' },
   *
   * // on the route
   * @Throttle({ default: { limit: 5, ttl: 60_000 } })
   * @Post('contact')
   * ```
   */
  throttler?: boolean | IThrottler;

  /**
   * Express `trust proxy` setting — how far up the `X-Forwarded-For` chain this app believes.
   *
   * **This is what makes `request.ip` correct, and every IP-keyed rate limit depends on it.**
   * Express derives `req.ip` from the forwarded chain only as far as this setting allows and
   * otherwise reports the socket peer. Left unset (Express default `false`), an app behind Caddy,
   * nginx or a Kubernetes ingress sees the PROXY's address on every request — so all clients
   * collapse onto ONE rate-limit bucket and `auth.rateLimit.max` throttles everybody at once
   * instead of throttling one attacker. With `redis` configured that limit is enforced exactly
   * fleet-wide, which makes the collapse total rather than per replica.
   *
   * Setting it wrong in the other direction is a bypass: trusting more hops than actually sit in
   * front of the app lets a client prepend its own `X-Forwarded-For` entry and pick a fresh bucket
   * per request. Count the hops.
   *
   * Accepted values (passed through to `app.set('trust proxy', …)` verbatim):
   * - `false` — trust nothing, use the socket address (Express default). Also the explicit
   *   "no proxy in front of me" answer, which silences the boot warning below.
   * - `1` / `2` / … — trust exactly N hops closest to this app. The usual answer: one reverse
   *   proxy is `1`, proxy behind a CDN is `2`.
   * - `'loopback'` / `'linklocal'` / `'uniquelocal'` — trust those address ranges.
   * - `'10.0.0.0/8'`, `['loopback', '10.0.0.0/8']` — trust specific addresses or subnets.
   * - `true` — trust the LEFTMOST entry, i.e. whatever the client sent. Never use this on a
   *   public deployment; it hands every caller its own rate-limit bucket.
   *
   * A predicate function is deliberately NOT accepted here, although Express supports one: this
   * value must survive `NEST_SERVER_CONFIG` / `NSC__*` (JSON) and the ConfigService deep clone,
   * and hop counts, ranges and subnet lists already cover every real deployment shape. If you do
   * need a predicate, leave `trustProxy` unset and call `app.set('trust proxy', fn)` in your own
   * `main.ts` — an unset value is never applied, so nothing overwrites it.
   *
   * Applied by `CoreModule` during module init, which happens inside `app.init()` / `app.listen()`
   * — i.e. AFTER your `main.ts` runs. A configured value therefore takes precedence over an
   * `app.set('trust proxy', …)` of your own.
   *
   * When this is unset and an IP-keyed rate limiter is on (`auth.rateLimit` / `betterAuth.rateLimit` / `throttler`, or
   * Better-Auth's own, which `NODE_ENV=production` switches on), a deployment refuses to start (12.25.0); `local`, `ci`
   * and `e2e` log a warning. Any value decides it, `false` included.
   *
   * @default false (Express default — the forwarded chain is not trusted)
   * @since 11.33.0
   *
   * @example
   * ```typescript
   * // One reverse proxy (Caddy / nginx / ingress) in front of the app
   * trustProxy: 1,
   *
   * // Nothing in front of the app — explicit, and silences the boot warning
   * trustProxy: false,
   * ```
   */
  trustProxy?: boolean | number | string | string[];

  /**
   * TUS resumable upload configuration.
   *
   * Follows the "Enabled by Default" pattern - tus is automatically enabled
   * without any configuration. Set `tus: false` to explicitly disable.
   *
   * Read by `TusModule.forRoot()` when it gets no `config` of its own; an explicit `config` wins.
   * Before 11.42.9 this key was never read — `tus: false`, `allowedTypes`, `maxSize` and `roles` here
   * did nothing.
   *
   * Accepts:
   * - `true` or `undefined`: Enable with defaults (enabled by default)
   * - `false`: Disable TUS uploads
   * - `{ ... }`: Enable with custom configuration
   *
   * @example
   * ```typescript
   * // Default: TUS enabled with all defaults (no config needed)
   *
   * // Disable TUS
   * tus: false,
   *
   * // Custom configuration
   * tus: {
   *   maxSize: 100 * 1024 * 1024, // 100 MB
   *   path: '/uploads',
   * },
   * ```
   *
   * @since 11.8.0
   */
  tus?: boolean | ITusConfig;
}

/**
 * Central Redis connection configuration (see IServerOptions.redis).
 *
 * All distributed features share this single configuration. Individual features
 * automatically use Redis when this is enabled and fall back to their
 * process-local behavior when it is not.
 */
export interface IRedisConfig {
  /**
   * Redis database index
   * @default 0
   */
  db?: number;

  /**
   * Whether Redis is enabled.
   * Presence of the config object implies true.
   * @default true (when config object is present)
   */
  enabled?: boolean;

  /**
   * Redis host
   * @default 'localhost'
   */
  host?: string;

  /**
   * Prefix prepended to every framework-managed Redis key
   * (rate limits, locks, caches, Hub collectors, BullMQ queue prefix).
   *
   * Defaults to your own `package.json` name, slugified (`@acme/api` → `acme-api`),
   * so two applications sharing one Redis do not collide. Set it explicitly only
   * when sharing IS intended — giving two applications the same prefix makes one
   * application's BullMQ worker consume the other's scheduled jobs.
   *
   * Note: applied by the framework per key — NOT passed as ioredis `keyPrefix`,
   * which would conflict with BullMQ's own prefix handling.
   *
   * @default the slugified `name` from package.json, or 'nest-server' if unreadable
   */
  keyPrefix?: string;

  /**
   * Additional ioredis options passed through to the client constructor
   * (e.g. `tls`, `sentinels`, `retryStrategy`).
   * @default undefined
   */
  options?: Record<string, unknown>;

  /**
   * Redis password
   * @default undefined (no auth)
   */
  password?: string;

  /**
   * Redis port
   * @default 6379
   */
  port?: number;

  /**
   * Full Redis connection URL (e.g. 'redis://user:pass@host:6379/0').
   * Takes precedence over host/port/db/password/username.
   * @default undefined
   */
  url?: string;

  /**
   * Redis username (Redis 6+ ACL)
   * @default undefined
   */
  username?: string;
}

/**
 * S3-compatible object storage configuration (see IServerOptions.s3).
 * Works with AWS S3, MinIO, RustFS and other S3-compatible services.
 */
export interface IS3Config {
  /**
   * Access key ID.
   * Falls back to the AWS SDK default credential chain when omitted
   * (environment variables, instance profiles, ...).
   * @default undefined
   */
  accessKeyId?: string;

  /**
   * Create the configured buckets at startup when they do not exist.
   *
   * Off by default: production buckets normally come from infrastructure code, and their
   * credentials often carry no `CreateBucket` permission. Turn it on for a self-hosted
   * MinIO/RustFS or a local dev stack. Either way the server verifies the buckets at boot and
   * logs an actionable error when one is missing, instead of letting the first upload fail with
   * an opaque 500.
   *
   * @default false
   */
  autoCreateBucket?: boolean;

  /**
   * Bucket for files stored via CoreFileService
   */
  bucket: string;

  /**
   * Upper bound in milliseconds for ONE attempt of a request to get a socket: the time it WAITS for a free socket of
   * the pool (see `maxSockets`) plus the time to connect. The SDK starts this timer when the request is created, not
   * when it gets a socket, so it bounds the queue wait as well — which keeps the queue from growing without end under
   * overload (each waiting request holds memory). The SDK retries a timed-out attempt (3 attempts in all), so a
   * download that cannot get a socket is answered `503` with `Retry-After` after up to about 3 × this value plus a
   * short backoff — with the default about 46 s, below the common 60 s read timeout of reverse proxies. Keep
   * 3 × this value below your proxy's read timeout, and well above normal queue waits: a short value fails healthy
   * downloads under load. A non-positive or non-numeric value uses the default.
   * @default 15000
   * @since 12.8.9
   */
  connectionTimeoutMs?: number;

  /**
   * Time in milliseconds a download stream from S3 (`CoreS3Service.getObject()`, and with it
   * `CoreFileService.getFileStream()` for S3-stored files) may go without ANY read progress before it is
   * destroyed and its socket returns to the pool.
   *
   * A stream that is obtained and never read, or piped with a bare `stream.pipe(res)` to a client that
   * aborts, otherwise holds its socket for the life of the process — and the pool is finite (see
   * `maxSockets`). A slow reader that keeps reading is never cut off: every chunk resets the timer.
   * A non-positive or non-numeric value uses the default; the guard cannot be switched off.
   * @default 30000
   * @since 12.8.9
   */
  downloadIdleTimeoutMs?: number;

  /**
   * Whether S3 is enabled.
   * Presence of the config object implies true.
   * @default true (when config object is present)
   */
  enabled?: boolean;

  /**
   * Custom endpoint URL for S3-compatible services (MinIO, RustFS, ...).
   * Omit for AWS S3.
   * @default undefined
   */
  endpoint?: string;

  /**
   * Use path-style addressing (required by most self-hosted S3 services).
   * @default false
   */
  forcePathStyle?: boolean;

  /**
   * Maximum number of concurrent sockets to the S3 endpoint (per protocol). Requests beyond it wait for a
   * free socket — and are reported as an error in the log while they do (pool saturation).
   *
   * The AWS SDK's own default is 50, which a single process reaches with 50 simultaneous downloads; every
   * stream holds its socket until it is read to the end or destroyed. 200 lets that many transfers run at
   * once — each costs one file descriptor and a few KB — while staying far below what S3 and S3-compatible
   * stores accept per client. A non-positive or non-numeric value uses the default.
   * @default 200
   * @since 12.8.9
   */
  maxSockets?: number;

  /**
   * Serve downloads as presigned URL redirects instead of streaming
   * through the API (offloads traffic from the server).
   * `true` / `{}` enables with defaults.
   *
   * The issued URL is a session-less BEARER CAPABILITY: it is authorized once, at issue time, and
   * afterwards anyone holding the string can download the object until it expires — there is no
   * revocation short of deleting the object or rotating the signing credentials.
   * @default false
   */
  presignedDownloads?:
    | boolean
    | {
        /**
         * Explicitly disable while keeping the settings around — the repo-wide
         * "presence implies enabled, unless `enabled: false`" pattern.
         *
         * It is spelled out in the type because it is REACHABLE WITHOUT THE TYPE: `NEST_SERVER_CONFIG`
         * and the `NSC__*` variables deliver plain JSON, so `{"enabled": false}` could always be set —
         * and `CoreS3Service` used to read any object as "enabled", which meant presigned downloads
         * came on while the boot warning (which does honour the key) stayed silent. Two code paths
         * answering one question differently is how a bearer-capability download gets switched on by
         * accident.
         * @default true (when the config object is present)
         */
        enabled?: boolean;

        /**
         * Presigned URL validity in seconds.
         *
         * Keep it just long enough for a download to START. Values above 900s are accepted but
         * warned about at boot, and anything above 604800s (the AWS SigV4 maximum, 7 days) is
         * capped — a longer signature is rejected by S3 rather than honored.
         * @default 300
         */
        expiresInSeconds?: number;
      };

  /**
   * AWS region
   * @default 'us-east-1'
   */
  region?: string;

  /**
   * Secret access key.
   * Falls back to the AWS SDK default credential chain when omitted.
   * @default undefined
   */
  secretAccessKey?: string;

  /**
   * Time in milliseconds a socket to S3 may stay without any traffic before the SDK destroys it — the
   * backstop under `downloadIdleTimeoutMs` for every request, uploads and copies included. Kept well above
   * the download idle time, because an S3-compatible store may take a while without sending a byte to
   * finish a large copy or multipart upload. A non-positive or non-numeric value uses the default.
   * @default 120000
   * @since 12.8.9
   */
  socketTimeoutMs?: number;

  /**
   * Bucket used as staging area for resumable TUS uploads.
   * Configure a lifecycle rule on this bucket to expire aborted uploads.
   * @default same as `bucket`
   */
  stagingBucket?: string;
}

/**
 * One named throttler of `throttler.throttlers` — `@nestjs/throttler`'s `ThrottlerOptions` in the form a
 * configuration can carry (numbers, no functions).
 */
export interface IThrottlerLimit {
  /**
   * How long a client stays refused once it went over the limit, in milliseconds.
   * @default the throttler's `ttl`
   */
  blockDuration?: number;

  /** Requests a client may make per window */
  limit: number;

  /**
   * Name `@Throttle()` / `@SkipThrottle()` address the throttler by (`@Throttle({ <name>: { limit, ttl } })`).
   * @default 'default'
   */
  name?: string;

  /** Length of the window, in milliseconds (the unit of `@nestjs/throttler`) */
  ttl: number;
}

/**
 * Rate limit for a project's routes (`throttler`, presence implies enabled). See
 * `src/core/modules/throttler/README.md`.
 *
 * @since 12.12.0
 */
export interface IThrottler {
  /**
   * How long a client stays refused once it went over the `default` throttler's limit, in milliseconds.
   * @default the `ttl`
   */
  blockDuration?: number;

  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * Message of the 429 answer.
   * @default ErrorCode.RATE_LIMIT_EXCEEDED ('#LTNS_0020: Too many requests')
   */
  errorMessage?: string;

  /** User agents never limited (`@nestjs/throttler`'s `ignoreUserAgents`) — from `config.env.ts` only */
  ignoreUserAgents?: RegExp[];

  /**
   * Prefix length an IPv6 address is counted by, so a client cannot rotate addresses inside its own network.
   * @default 64
   */
  ipv6SubnetPrefix?: number;

  /**
   * Requests per window of the `default` throttler. An invalid value (not a positive number) falls back to the
   * default with a warning.
   * @default 10
   */
  limit?: number;

  /**
   * Which routes are limited:
   * - `'decorated'` — only routes whose method or controller carries `@Throttle()`; a route is limited by the
   *   throttlers its decorator names. Turning the feature on changes no other route.
   * - `'all'` — every HTTP route and GraphQL operation, by every throttler, unless `@SkipThrottle()` exempts it
   *   (the behaviour of a plain `ThrottlerModule`). Keep in mind that every client behind one NAT shares an address.
   * @default 'decorated'
   */
  routes?: 'all' | 'decorated';

  /**
   * Send `X-RateLimit-Limit` / `-Remaining` / `-Reset` (and `Retry-After` on a refusal).
   * @default true
   */
  setHeaders?: boolean;

  /**
   * Where the counters live:
   * - `'memory'` — in the process (`@nestjs/throttler`'s own storage); each replica counts for itself.
   * - `'redis'` — in Redis (`redis` must be configured); exact across replicas.
   * - `'database'` — in the project's database through the persistence layer (MongoDB or SQL, the table
   *   `throttler_counters`); exact across replicas without Redis.
   *
   * An explicitly chosen storage that is not available stops the boot. While Redis or the database cannot be reached,
   * the counters fall back to memory (logged), never to "no limit".
   * @default 'redis' when `redis` is configured, otherwise 'memory'
   */
  storage?: 'database' | 'memory' | 'redis';

  /**
   * Named throttlers. When given, they replace the `default` throttler built from `limit` / `ttl` / `blockDuration`
   * (name one of them `default` to keep `@Throttle({ default: … })` working).
   */
  throttlers?: IThrottlerLimit[];

  /**
   * Window of the `default` throttler, in milliseconds. An invalid value falls back to the default with a warning.
   * @default 60000
   */
  ttl?: number;
}

/**
 * Audit log (`auditLog`, presence implies enabled): who created, changed, deleted or restored which record, and which
 * fields a change touched — names only, never values. See `src/core/modules/audit-log/README.md`.
 *
 * @since 12.12.0
 */
export interface IAuditLog {
  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * Names of the models logged (as registered, e.g. `'Institution'`), in addition to every model class carrying
   * `@Audited()`. A model in neither is not logged.
   * @default []
   */
  models?: string[];

  /**
   * Route prefix of the read endpoint (`GET /<path>`).
   * @default 'audit-log'
   */
  path?: string;

  /**
   * Days an entry is kept; older entries are removed every hour (on one replica). `false` keeps them for good. An
   * invalid value (not a positive number) falls back to the default, never to "for good".
   * @default 365
   */
  retentionDays?: false | number;

  /**
   * Roles that may read the log. ADMIN always may.
   * @default [RoleEnum.ADMIN]
   */
  roles?: string[];
}

/**
 * Mail outbox (`mailOutbox`, presence implies enabled): every mail of `EmailService` — the framework's auth mails
 * included — is stored first and delivered from the store, retried with backoff on a failure, by exactly one replica.
 * See `src/core/modules/mail-outbox/README.md`.
 *
 * @since 12.12.0
 */
export interface IMailOutbox {
  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * How long one replica holds a mail it is delivering before another may take it over, in seconds. Keep it above the
   * SMTP timeouts: a mail taken over while the first send still runs is sent twice.
   * @default 900
   */
  lockSeconds?: number;

  /**
   * Delivery attempts before a mail counts as failed for good.
   * @default 10
   */
  maxAttempts?: number;

  /**
   * Upper bound of the delay between two attempts, in seconds.
   * @default 3600
   */
  maxRetryDelaySeconds?: number;

  /**
   * Route prefix of the admin endpoints (`GET /<path>`, `POST /<path>/:id/retry`).
   * @default 'mail-outbox'
   */
  path?: string;

  /**
   * How often each replica looks for due mails, in seconds. A new mail is sent at once; this is for retries.
   * @default 10
   */
  pollIntervalSeconds?: number;

  /**
   * How long entries are kept (the purge runs every hour on one replica). A sent mail keeps only its metadata
   * (recipients, subject, times) — its content is removed when it was delivered. `false` keeps entries for good.
   */
  retention?: {
    /** Days a failed mail stays visible @default 30 */
    failedDays?: false | number;
    /** Days a sent mail's metadata stays @default 7 */
    sentDays?: false | number;
  };

  /**
   * Delay before the second attempt, in seconds; doubled for every further attempt up to `maxRetryDelaySeconds`.
   * @default 30
   */
  retryDelaySeconds?: number;

  /**
   * Roles that may list the outbox and retry a failed mail. ADMIN always may.
   * @default [RoleEnum.ADMIN]
   */
  roles?: string[];
}

/**
 * One-time download links (`downloadTickets`, presence implies enabled). See
 * `src/core/modules/download-ticket/README.md`.
 *
 * @since 12.19.2
 */
export interface IDownloadTickets {
  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * The HTML page a browser gets for a link that does not work (any more): unknown, used, expired or no longer
   * authorized. Shown instead of the JSON 404 `#LTNS_0504` when the request prefers `text/html` over JSON (a person who
   * opened the link); `fetch()`, curl and apps send `Accept: *` + `/*` and keep the JSON. Same status (404) and the same
   * page for every refusal, so it tells nobody more than the JSON does.
   *
   * The language follows the request's `Accept-Language`; German and English are built in. `false` keeps the JSON.
   * A value that cannot be read is ignored with a warning at boot, never stops a download. For a page of your own
   * (template, branding, a link back to the app) override `sendInvalidLinkPage()` in a controller extending
   * `CoreDownloadTicketController` and register it with `CoreModule.forRoot(env, { downloadTickets: { controller } })`.
   *
   * @default true
   * @since 12.20.0
   */
  invalidLinkPage?:
    | boolean
    | {
        /**
         * The language for a request whose `Accept-Language` matches none of the languages the page has texts for
         * (`de`, `en` and every key of `texts`).
         * @default 'en'
         */
        defaultLocale?: string;
        /** @default true (when the object is present) */
        enabled?: boolean;
        /**
         * CSS appended after the built-in styles (colours, font). It cannot leave its `<style>` element, and the page's
         * CSP loads nothing from elsewhere. Set it from code or configuration, never from user input.
         */
        styles?: string;
        /**
         * Texts per language tag (`de`, `en`, `fr`, `pt-br`), merged over the built-in German and English ones — a
         * project changes only what it needs (its form of address). A new language takes the texts it leaves out from
         * `defaultLocale`. Escaped on the page.
         *
         * @example { de: { hint: 'Bitte fordern Sie den Download im Portal neu an.' }, fr: { title: 'Lien expiré', message: '…', hint: '…' } }
         */
        texts?: Record<string, { hint?: string; message?: string; title?: string }>;
      };

  /**
   * The longest lifetime a caller may ask for with `issue(…, { ttlMinutes })`, in minutes. An invalid value (0,
   * negative, not a number) falls back to the default — never to "unlimited": a link is a bearer credential.
   * @default 1440
   */
  maxTtlMinutes?: number;

  /**
   * Route prefix of the redeem route (`GET /<path>/<token>`), below the global prefix.
   * @default 'downloads'
   */
  path?: string;

  /**
   * Lifetime of a link in minutes, at most `maxTtlMinutes`. An invalid value falls back to the default, never to
   * "unlimited".
   * @default 15
   */
  ttlMinutes?: number;
}

/**
 * Offline sync (`sync`, presence implies enabled). See `src/core/modules/sync/README.md`.
 *
 * @since 12.2.0
 */
export interface ISync {
  /**
   * Secret the pull cursors are signed with (HMAC; the key is derived from it). Falls back to the
   * `SECRETS_ENCRYPTION_KEY` environment variable. REQUIRED in `production` / `staging` — the boot fails without it;
   * elsewhere an insecure development default is used with a warning. Changing it answers every client's next pull
   * with a full resync (`410 invalid`).
   */
  cursorSecret?: string;

  /**
   * Pre-configure without enabling.
   * @default true (when the object is present)
   */
  enabled?: boolean;

  /**
   * Hints that a synchronized model changed (protocol §9): SSE `GET /sync/hints` and the GraphQL subscription
   * `syncHint`, carrying `{ model, at }` only, to callers with the model's pull roles and — on a tenant-scoped model —
   * for changes in their own tenants. A hint only means "pull now": a client works without them. `false` switches both
   * channels off; with `redis` a hint reaches the subscribers of every replica.
   * @default on (both channels)
   */
  hints?:
    | boolean
    | {
        /**
         * At most one hint per model and tenant within this many milliseconds — a burst of writes is one hint.
         * @default 250
         */
        debounceMs?: number;
        /** @default true (when the object is present) */
        enabled?: boolean;
        /**
         * The GraphQL subscription `syncHint` (only where GraphQL is enabled).
         * @default true
         */
        graphql?: boolean;
        /**
         * The SSE stream `GET /sync/hints`.
         * @default true
         */
        sse?: boolean;
      };

  /**
   * Route prefix of the sync endpoints.
   * @default 'sync'
   */
  path?: string;

  pull?: {
    /**
     * Records per page when the client sends no `limit`.
     * @default 200
     */
    defaultLimit?: number;
    /**
     * Upper bound of the serialized size of one page; a page ends before it would exceed it (it always holds at least
     * one item when one is pending).
     * @default 1048576 (1 MiB)
     */
    maxBytes?: number;
    /**
     * Highest `limit` a client may ask for (at most 1000).
     * @default 1000
     */
    maxLimit?: number;
    /**
     * MongoDB only: the window W a pull run re-reads below its previous start (plan §3.4). Changes stamped within W
     * before a run started may be repeated; a write that takes longer than W from its stamp until it is visible would
     * be missed, so W must cover the longest such write.
     * @default replica set / sharded: the server's `transactionLifetimeLimitSeconds` (60 when unreadable) + 30;
     *   standalone: 30
     */
    windowSeconds?: number;
  };

  push?: {
    /**
     * Items per push request; more answer 400.
     * @default 100
     */
    maxItems?: number;
  };

  /**
   * Per-user rate limits of pull and push (fixed window; exact across replicas when `redis` is configured). `false`
   * switches both off, `{ pull: false }` one of them.
   * @default pull 120 / 60 s, push 60 / 60 s
   */
  rateLimit?:
    | false
    | {
        pull?: false | { max?: number; windowSeconds?: number };
        push?: false | { max?: number; windowSeconds?: number };
      };

  retention?: {
    /**
     * How long the outcome of a pushed mutation is kept, so a repeat is answered with it (protocol §6.5).
     * @default 30
     */
    mutationsDays?: number;
    /**
     * How long a tombstone is kept. Every hour (on one replica, under a lease) the purge first moves the model's
     * horizon to this age, then deletes the older tombstones for good; a client whose cursor is older than the horizon
     * answers its next pull with a full resync (`410 horizon`). `false` keeps tombstones for ever; an invalid value
     * (zero, negative, not a number) falls back to the default — never to "purge everything".
     * @default 90
     */
    tombstonesDays?: false | number;
  };
}

export interface ISystemSetup {
  /**
   * Whether system setup is enabled.
   * @default true (when BetterAuth is enabled)
   */
  enabled?: boolean;

  /**
   * Whether the anonymous `POST /system-setup/init` may create the first administrator.
   *
   * Fail-closed outside the local environments: whoever reaches an API without users through that route becomes its
   * administrator, so a deployment provisions the first admin through {@link initialAdmin} and opens the HTTP route
   * only on purpose.
   *
   * | Value | `local` / `ci` / `e2e` | every other environment (`develop`, `test`, `production`, …) |
   * |-------|------------------------|---------------------------------------------------------------|
   * | not set | open | **closed** (403 `LTNS_0053`) |
   * | `true` | open | open, without a token |
   * | `{ token: '<at least 16 characters>' }` | open, token required | open, token required |
   * | `false` / `{ enabled: false, … }` | closed | closed |
   *
   * The token is sent in the `X-System-Setup-Token` header; a missing or wrong one answers 403 `LTNS_0054`. An object
   * whose token is missing, empty, shorter than 16 characters or not a string keeps the route CLOSED and logs an
   * error at boot — `{ token: process.env.SETUP_TOKEN }` with the variable unset must not open it. A value that is
   * neither a boolean nor an object (the string `'true'` from `NEST_SERVER_CONFIG`) counts as not set.
   *
   * Environment variables: `NSC__SYSTEM_SETUP__HTTP_INIT=true`, or `NSC__SYSTEM_SETUP__HTTP_INIT__TOKEN=<secret>` (a
   * token of digits only is converted to a number by the environment reader and refused; set one of the two, not
   * both).
   *
   * `GET /system-setup/status` reports the result as `httpInitEnabled` / `httpInitTokenRequired`.
   *
   * @default undefined (open only in `local`, `ci` and `e2e`)
   * @since 12.4.0
   */
  httpInit?: boolean | ISystemSetupHttpInit;

  /**
   * Pre-configured initial admin credentials for automatic creation on server start.
   *
   * When set, the service will automatically create the initial admin user
   * during application bootstrap if zero users exist. This is useful for
   * automated deployments (Docker, CI/CD) where no manual REST call is possible.
   * It is not affected by {@link httpInit}.
   *
   * Can be provided via environment variables (SCREAMING_SNAKE segments — a camelCase segment such as
   * `NSC__systemSetup__…` is NOT read, the boot warns about it):
   * - `NSC__SYSTEM_SETUP__INITIAL_ADMIN__EMAIL`
   * - `NSC__SYSTEM_SETUP__INITIAL_ADMIN__PASSWORD`
   * - `NSC__SYSTEM_SETUP__INITIAL_ADMIN__NAME` (optional)
   *
   * Security: Same zero-user guard applies - only works when no users exist.
   */
  initialAdmin?: ISystemSetupInitialAdmin;
}

/**
 * Object form of {@link ISystemSetup.httpInit}: the HTTP init, protected by a setup token
 *
 * @since 12.4.0
 */
export interface ISystemSetupHttpInit {
  /**
   * `false` keeps the HTTP init closed while the token stays configured
   * @default true
   */
  enabled?: boolean;

  /**
   * The secret `POST /system-setup/init` must carry in the `X-System-Setup-Token` header. At least 16 characters;
   * a missing, shorter or non-string value keeps the HTTP init closed.
   */
  token?: string;
}

/**
 * System setup configuration interface
 *
 * Follows the "presence implies enabled" pattern:
 * - `undefined`: Disabled (default, backward compatible)
 * - `{}`: Enabled with defaults
 * - `{ enabled: false }`: Disabled explicitly
 *
 * @since 11.14.0
 */
export interface ISystemSetupInitialAdmin {
  /** Email address for the initial admin user */
  email: string;
  /** Name of the initial admin user (defaults to email prefix) */
  name?: string;
  /** Password for the initial admin user (minimum 8 characters) */
  password: string;
}

/**
 * TUS Upload Configuration Interface
 *
 * Follows the "Enabled by Default" pattern - tus is automatically enabled
 * without any configuration. Set `tus: false` to explicitly disable.
 */
export interface ITusConfig {
  /**
   * Additional allowed HTTP headers for TUS requests (beyond @tus/server defaults).
   *
   * Note: @tus/server already includes all TUS protocol headers:
   * Authorization, Content-Type, Location, Tus-Extension, Tus-Max-Size,
   * Tus-Resumable, Tus-Version, Upload-Concat, Upload-Defer-Length,
   * Upload-Length, Upload-Metadata, Upload-Offset, X-HTTP-Method-Override,
   * X-Requested-With, X-Forwarded-Host, X-Forwarded-Proto, Forwarded
   *
   * Use this only for project-specific custom headers.
   *
   * @default [] (no additional headers needed)
   */
  allowedHeaders?: string[];

  /**
   * Origins the tus handler may answer a cross-origin request with (`Access-Control-Allow-Origin`).
   *
   * Unset, they come from the API's own CORS configuration — `buildCorsConfig()`, the function REST,
   * GraphQL and Better-Auth share (`appUrl`, `baseUrl`, `cors.allowedOrigins`, `cors.allowAll`).
   * Without credentialed CORS configured (no origin resolvable) the tus server keeps its own default,
   * `*`. Since 12.7.0 JWT mode (`cookies: false`) gets the origin list too.
   *
   * The wildcard is what broke browser uploads with cookie authentication and separate app/API
   * origins before 11.42.1: a credentialed response with `Access-Control-Allow-Origin: *` is refused
   * by every browser, although the server answered 201.
   *
   * @default undefined (derived from the API CORS configuration)
   * @since 11.42.1
   */
  allowedOrigins?: string[];

  /**
   * Allowed MIME types for uploads.
   * If undefined, all types are allowed.
   * @default undefined (all types allowed)
   */
  allowedTypes?: string[];

  /**
   * Checksum extension configuration.
   * Has no effect with the built-in stores (file system, S3): neither supports the extension.
   * @default true
   */
  checksum?: boolean;

  /**
   * Concatenation extension configuration.
   * Has no effect with the built-in stores (file system, S3): neither supports the extension.
   * @default true
   */
  concatenation?: boolean;

  /**
   * Creation extension configuration.
   * Allows creating new uploads via POST. `false`: POST answers 501 and OPTIONS no longer advertises it
   * (enforced since 11.42.9 — `@tus/server` itself ignores the flag).
   * @default true
   */
  creation?: boolean | ITusCreationConfig;

  /**
   * Creation With Upload extension configuration.
   * Allows sending data in the initial POST request. `false`: a POST carrying data answers 501 (11.42.9+).
   * @default true
   */
  creationWithUpload?: boolean;

  /**
   * Whether tus uploads are enabled.
   * @default true (enabled by default)
   */
  enabled?: boolean;

  /**
   * Expiration extension configuration.
   * Automatically cleans up incomplete uploads.
   * @default { expiresIn: '24h' }
   */
  expiration?: boolean | ITusExpirationConfig;

  /**
   * Maximum upload size in bytes
   * @default 50 * 1024 * 1024 * 1024 (50 GB)
   */
  maxSize?: number;

  /**
   * Base path for tus endpoints (11.42.9+):
   * - a new route (`'/uploads'`): the controller is mounted there — a project controller too, as with
   *   `roles`. Like any controller route it sits BELOW a global prefix and a URI version.
   * - a path ending with the controller's own route (`'/api/tus'` for `tus`): the URL the route is
   *   publicly reachable under — a global prefix, or a proxy that strips a prefix. The controller stays
   *   and upload URLs use this path. That is how `path` had to be set before 11.42.9, and it still works.
   * - unset: follows the controller's own route.
   *
   * Otherwise the URL handed to a client for a new upload is built from the path the upload was created
   * at, so it is correct below a global prefix or a URI version without any `path`.
   * @default '/tus'
   */
  path?: string;

  /**
   * Hand out upload URLs (`Location`) without scheme and host — `/tus/<id>` instead of
   * `https://api.example.com/tus/<id>`. For a frontend that reaches TUS through a same-origin proxy:
   * an absolute URL names the origin the API saw, which the browser cannot reach. A project passing
   * @tus/server's own `relativeLocation` is honoured too.
   * @default false
   * @since 11.42.9
   */
  relativeLocation?: boolean;

  /**
   * Roles allowed to use the tus endpoints (create, write, read offset, terminate).
   *
   * Takes plain role strings, like `@Roles()` itself, so a project can use its
   * own role names here.
   *
   * A tus upload writes into the SAME file store that `file.downloadRoles`
   * guards — GridFS or S3, whichever `file.storage` selects — so leaving this at
   * `S_EVERYONE` while the download side is restricted means anonymous callers
   * may write into, and with the termination extension delete from, a store
   * only privileged callers may read. That asymmetry is rarely intended;
   * `S_USER` is the safer default for anything reachable from the internet.
   *
   * `OPTIONS` is exempt — it is the CORS preflight, which browsers send without
   * credentials, and it returns only server capabilities.
   *
   * @default ['s_user']
   */
  roles?: string[];

  /**
   * Stage upload chunks in the configured S3 bucket (`IServerOptions.s3`,
   * `stagingBucket`) instead of local disk, so resumable uploads survive
   * replica restarts and work without sticky sessions.
   *
   * **On by default whenever S3 is usable** — a configured `s3` block with a
   * `bucket` is enough, no opt-in needed. Set to `false` to force local disk.
   *
   * "Usable" is the same test `file.storage`'s automatic default uses: a bucket
   * must be named. An `s3` block without one is ignored entirely (with a
   * warning), so staging can never be switched on against a bucket that does
   * not exist.
   *
   * Independent of `file.storage`: chunks may stage in S3 while finished files
   * are written to GridFS, or the other way round.
   *
   * @default true (when S3 is usable)
   */
  s3Staging?: boolean;

  /**
   * Termination extension configuration.
   * Allows deleting uploads via DELETE. `false`: DELETE answers 501 and OPTIONS no longer advertises it
   * (enforced since 11.42.9 — before, the flag was only logged).
   * @default true
   */
  termination?: boolean;

  /**
   * Directory for temporary upload chunks.
   * Only used when uploads are NOT staged in S3 (see `s3Staging`).
   * @default 'uploads/tus'
   */
  uploadDir?: string;
}

/**
 * TUS Creation extension configuration
 */
export interface ITusCreationConfig {
  /**
   * Whether creation is enabled
   * @default true
   */
  enabled?: boolean;
}

/**
 * TUS Expiration extension configuration
 */
export interface ITusExpirationConfig {
  /**
   * Whether expiration is enabled
   * @default true
   */
  enabled?: boolean;

  /**
   * Time until incomplete uploads expire
   * Supports formats: '24h', '1d', '12h', etc.
   * @default '24h'
   */
  expiresIn?: string;
}

/**
 * Configuration for cross-subdomain cookie sharing.
 *
 * When enabled, authentication cookies are set with a `domain` attribute
 * so they are shared across all subdomains (e.g., `api.example.com` ↔ `ws.example.com`).
 *
 * Also configures Better-Auth's native `advanced.crossSubDomainCookies` setting
 * and sets the domain on nest-server's own cookie helper.
 *
 * **Note:** This configures only the cookie `domain` attribute (browser sends cookies).
 * For the server to accept cross-subdomain requests, `trustedOrigins` must also include
 * the origins of all subdomains that make requests.
 *
 * @see IBetterAuthBase.crossSubDomainCookies
 * @since 11.15.1
 */
export interface IBetterAuthCrossSubDomainCookiesConfig {
  /**
   * Cookie domain for cross-subdomain sharing.
   * When omitted, auto-derived from `baseUrl` hostname.
   *
   * @example 'example.com' → cookies shared across *.example.com
   */
  domain?: string;

  /**
   * Whether cross-subdomain cookies are enabled.
   * @default true (when object is provided)
   */
  enabled?: boolean;
}

/**
 * Base interface for better-auth configuration (shared properties)
 * This contains all properties except passkey and trustedOrigins,
 * which are handled by the discriminated union types below.
 */
interface IBetterAuthBase {
  /**
   * Additional user fields beyond the core fields (firstName, lastName, etc.)
   * These fields will be merged with the default user fields.
   * @see https://www.better-auth.com/docs/concepts/users-accounts#additional-fields
   * @example
   * ```typescript
   * additionalUserFields: {
   *   phoneNumber: { type: 'string', defaultValue: null },
   *   department: { type: 'string', required: true },
   *   preferences: { type: 'string', defaultValue: '{}' },
   * }
   * ```
   */
  additionalUserFields?: Record<string, IBetterAuthUserField>;

  /**
   * Whether BetterAuthModule should be auto-registered in CoreModule.
   *
   * When false (default), projects integrate BetterAuth via an extended module
   * in their project (e.g., `src/server/modules/better-auth/better-auth.module.ts`).
   * This follows the same pattern as Legacy Auth and allows for custom resolvers,
   * controllers, and project-specific authentication logic.
   *
   * Set to true only for simple projects that don't need customization.
   *
   * @default false
   *
   * @example
   * ```typescript
   * // Recommended: Extend BetterAuthModule in your project
   * // src/server/modules/better-auth/better-auth.module.ts
   * import { BetterAuthModule as CoreBetterAuthModule } from '@lenne.tech/nest-server';
   *
   * @Module({})
   * export class BetterAuthModule {
   *   static forRoot(options) {
   *     return {
   *       imports: [CoreBetterAuthModule.forRoot(options)],
   *       // Add custom providers, controllers, etc.
   *     };
   *   }
   * }
   *
   * // Then import in ServerModule
   * import { BetterAuthModule } from './modules/better-auth/better-auth.module';
   * ```
   */
  autoRegister?: boolean;

  /**
   * Base path for better-auth endpoints
   * default: '/iam'
   */
  basePath?: string;

  /**
   * Base URL of the application
   * e.g. 'http://localhost:3000'
   */
  baseUrl?: string;

  /**
   * Custom controller class to use instead of the default CoreBetterAuthController.
   * The class should extend CoreBetterAuthController.
   *
   * @deprecated Since 11.22.0 — Use the `overrides` parameter on `CoreModule.forRoot()` instead:
   * ```typescript
   * CoreModule.forRoot(envConfig, { betterAuth: { controller: IamController } })
   * ```
   * This separates class references from environment configuration. The config field
   * still works for backward compatibility but `overrides` takes precedence.
   *
   * @since 11.14.0
   */
  controller?: Type<any>;

  /**
   * Enable cross-subdomain cookie sharing.
   *
   * When your API and frontend (or other services) run on different subdomains
   * (e.g., `api.example.com` and `app.example.com`), cookies are not shared by default.
   * This option configures a cookie domain so authentication cookies work across subdomains.
   *
   * Accepts (Boolean Shorthand Pattern):
   * - `undefined`: Disabled (default, backward compatible)
   * - `true` or `{}`: Enable, domain auto-derived from `appUrl` or `baseUrl`
   * - `{ domain: 'example.com' }`: Enable with explicit domain
   * - `false` or `{ enabled: false }`: Disabled
   *
   * Domain auto-derivation priority:
   * 1. `appUrl` hostname (e.g., `https://dev.example.com` → `dev.example.com`)
   * 2. `baseUrl` hostname with `api.` prefix stripped (e.g., `https://api.dev.example.com` → `dev.example.com`)
   * 3. `baseUrl` hostname as-is (if no `api.` prefix)
   *
   * When enabled, sets:
   * - Better-Auth's native `advanced.crossSubDomainCookies`
   * - Domain attribute on nest-server's own cookie helper
   *
   * **Important:** This only configures cookie sharing (browser sends cookies to subdomains).
   * For cross-subdomain requests to be accepted by the server, `trustedOrigins` must also
   * include the origins of all subdomains that make requests. `trustedOrigins` is auto-derived
   * from `baseUrl` and `appUrl`, but additional subdomains must be added explicitly.
   *
   * @see trustedOrigins
   * @default undefined (disabled)
   * @since 11.15.1
   *
   * @example
   * ```typescript
   * // Recommended: appUrl + baseUrl for auto-derivation
   * betterAuth: {
   *   appUrl: 'https://dev.example.com',
   *   baseUrl: 'https://api.dev.example.com',
   *   crossSubDomainCookies: true,
   *   // → domain = 'dev.example.com' (from appUrl)
   * }
   *
   * // Without appUrl: strips api. prefix from baseUrl
   * betterAuth: {
   *   baseUrl: 'https://api.dev.example.com',
   *   crossSubDomainCookies: true,
   *   // → domain = 'dev.example.com'
   * }
   *
   * // Explicit domain
   * betterAuth: {
   *   crossSubDomainCookies: { domain: 'example.com' },
   * }
   * ```
   */
  crossSubDomainCookies?: boolean | IBetterAuthCrossSubDomainCookiesConfig;

  /**
   * Email/password authentication configuration.
   * Enabled by default.
   * Set `enabled: false` to explicitly disable email/password auth. Since 12.11.0 Passkey and two-factor are then off
   * too unless switched on explicitly (`passkey: true`, `twoFactor: true`) — when no plugin of `plugins` adds a sign-in
   * route of its own (`username()`, `phoneNumber()` keep both on): with sign-in through a provider alone, a passkey
   * registered once would keep signing its owner in after the provider withdrew the assignment.
   */
  emailAndPassword?: {
    /**
     * Disable user registration (sign-up) via BetterAuth.
     * Passed through to better-auth's native emailAndPassword.disableSignUp.
     * Custom endpoints (GraphQL + REST) also check this flag early.
     * Since 12.3.0 it closes social sign-up too: every configured social provider receives it as its own
     * `disableSignUp`, so a first sign-in through Google, GitHub etc. creates no account, while existing users keep
     * signing in. `socialProviders.<name>.disableSignUp: false` opens one provider deliberately. Plugins a project
     * registers itself through `plugins` are not covered; they need their own sign-up option
     * (`magicLink({ disableSignUp: true })`).
     * The Swagger document built by `setupSwagger()` then leaves out `POST /iam/sign-up/email`,
     * which would answer `SIGNUP_DISABLED` to every caller.
     * @default false
     */
    disableSignUp?: boolean;

    /**
     * Whether email/password authentication is enabled.
     * @default true
     */
    enabled?: boolean;

    /**
     * Whether Better-Auth's native password-reset flow is available.
     *
     * `CoreBetterAuthModule` wires the `sendResetPassword` hook automatically, and the presence of
     * that hook is what Better-Auth treats as the on switch — so the flow is ON out of the box and
     * `POST /iam/request-password-reset` mints a token and sends mail.
     *
     * Set `false` to withhold the hook, which makes that route answer `RESET_PASSWORD_DISABLED`
     * again. For deployments whose reset policy is support-mediated or SSO-primary, and which
     * therefore do not want an unauthenticated, token-minting, mail-sending endpoint at all.
     * The Swagger document built by `setupSwagger()` then leaves out `/iam/request-password-reset`,
     * `/iam/reset-password` and `/iam/reset-password/{token}`.
     *
     * @default true
     * @since 11.36.1
     */
    passwordReset?: boolean;

    /**
     * End every existing session when the user completes a password reset.
     *
     * A reset is what somebody reaches for when they suspect their account was
     * taken over, so leaving the older sessions alive defeats the point: the
     * attacker keeps theirs and the new password changes nothing for them.
     *
     * On unless set to `false` (before 12.25.0: off unless `true`): a reset
     * signs the user out everywhere, including on the devices they still hold,
     * and ends their API tokens. Applies to a reset over the legacy route
     * (`/users/password/reset`) as well. `false` logs a `SECURITY WARNING` at
     * every boot.
     *
     * Passed through to better-auth's native
     * `emailAndPassword.revokeSessionsOnPasswordReset`. Prefer this named field
     * over `options.emailAndPassword`: only a boolean `false` switches it off,
     * it is typed and discoverable.
     *
     * Until 11.36.1 the reason was harsher — `options` was spread SHALLOWLY, so
     * an `options.emailAndPassword` replaced the whole block including the
     * scrypt `password.hash` / `password.verify` pair, and every credential in
     * the database stopped verifying. `emailAndPassword` is deep-merged now,
     * with `password` re-applied as the base, so that trap is closed.
     *
     * @default true
     * @since 11.36.0
     */
    revokeSessionsOnPasswordReset?: boolean;
  };

  /**
   * Email verification configuration.
   *
   * **Enabled by Default:** Email verification is enabled by default.
   * Users receive a verification email after sign-up.
   *
   * Accepts:
   * - `undefined`: Enabled with defaults (zero-config)
   * - `true` or `{}`: Enable with defaults (same as undefined)
   * - `{ locale: 'de', ... }`: Enable with custom settings
   * - `false` or `{ enabled: false }`: Explicitly disable
   *
   * @default undefined (enabled by default)
   * @since 11.13.0
   *
   * @example
   * ```typescript
   * // Email verification enabled by default - no config needed
   *
   * // Custom configuration
   * betterAuth: {
   *   emailVerification: {
   *     locale: 'de',
   *     autoSignInAfterVerification: true,
   *   }
   * }
   *
   * // Disable email verification
   * betterAuth: { emailVerification: false }
   * ```
   */
  emailVerification?: boolean | IBetterAuthEmailVerificationConfig;

  /**
   * Whether better-auth is enabled.
   *
   * **Zero-Config Philosophy:** BetterAuth is enabled by default.
   * Set to `false` to explicitly disable it.
   *
   * @default true (enabled by default)
   */
  enabled?: boolean;

  /**
   * Where Better-Auth sends the browser when an OAuth flow fails and no error URL of the flow's own applies (since
   * 12.10.0): the callback could not read its state (expired after ten minutes, missing, tampered), or the flow was
   * started without `errorCallbackURL`. Better-Auth appends `?error=<code>` and, where the provider sent one,
   * `&error_description=…`. Its `GET <basePath>/error` page forwards there too. Handed to Better-Auth as
   * `onAPIError.errorURL`.
   *
   * - unset: `<appUrl>/auth/login`, with the app URL resolved like the other derived links (explicit `appUrl`, the
   *   localhost default in `local` / `ci` / `e2e`, else derived from `baseUrl` unless `cors.deriveAppUrl: false`). No
   *   app URL resolves: Better-Auth's own page on the API host, as before.
   * - an absolute `http(s)` URL: used as it is.
   * - a path starting with one `/`: resolved against the app URL; without one, Better-Auth's own page and a warning.
   * - `false`: Better-Auth's own page.
   * - anything else (another scheme, `//host`, a number from an empty `NSC__BETTER_AUTH__ERROR_URL`): refused with a
   *   warning, Better-Auth's own page.
   *
   * `betterAuth.options.onAPIError.errorURL` wins over this. A login page shows a text of its own per `error` code and
   * never renders `error_description`: anyone can put text there through a link to `<basePath>/error`.
   *
   * @default '/auth/login' (resolved against the app URL)
   */
  errorUrl?: false | string;

  /**
   * JWT plugin configuration for API clients.
   *
   * **Default (12.16.0): on only while cookies are off.** With cookies (the default) the browser authenticates with the
   * httpOnly session cookie and needs no JWT; the plugin would let any script in the page mint a portable bearer token
   * through `GET /iam/token`. With `cookies: false` the lt web clients authenticate with the JWT, so it is on. Before
   * 12.16.0 an unset value was always on.
   *
   * Accepts:
   * - `undefined`: on while `cookies` is off, off while cookies are on
   * - `true` or `{}`: on with defaults
   * - `{ expiresIn: '1h' }`: on with custom settings
   * - `false` or `{ enabled: false }`: off
   *
   * Set `true` when clients send Better-Auth JWTs while cookies are on (a native app, a frontend on another site that
   * falls back to the JWT when the browser blocks the cookie). `cookies: false` with `jwt: false` leaves the lt web
   * clients without a way to sign in; the boot warns about it.
   *
   * @default undefined (on while cookies are off)
   *
   * @example
   * ```typescript
   * // Cookies on (default): no JWT unless asked for
   * betterAuth: { jwt: true },               // native app or cross-site client next to the web app
   *
   * // Customize JWT expiry
   * betterAuth: { jwt: { expiresIn: '1h' } },
   *
   * // Explicitly disable JWT (session-only mode)
   * betterAuth: { jwt: false },
   * ```
   */
  jwt?: boolean | IBetterAuthJwtConfig;

  /**
   * Advanced Better-Auth options passthrough.
   * These options are passed directly to Better-Auth, allowing full customization.
   * Use this for any Better-Auth options not explicitly defined in this interface.
   * @see https://www.better-auth.com/docs/reference/options
   * @example
   * ```typescript
   * options: {
   *   emailAndPassword: {
   *     enabled: true,
   *     requireEmailVerification: true,
   *     sendResetPassword: async ({ user, url }) => { ... },
   *   },
   *   account: {
   *     accountLinking: { enabled: true },
   *   },
   *   session: {
   *     expiresIn: 60 * 60 * 24 * 7, // 7 days
   *     updateAge: 60 * 60 * 24, // 1 day
   *   },
   *   advanced: {
   *     cookiePrefix: 'my-app',
   *     useSecureCookies: true, // re-enables the __Secure- prefix; safe ONLY when Better-Auth
   *                             // fully manages your cookies — see the note below.
   *     crossSubDomainCookies: {
   *       domain: 'example.com', // Cookies shared across *.example.com
   *     },
   *   },
   * }
   * ```
   *
   * **Note on `advanced` options:** The `advanced` object is deep-merged with internal defaults
   * (e.g., `cookiePrefix` derived from `basePath`). You do not need to re-specify `cookiePrefix`
   * when adding other `advanced` options like `crossSubDomainCookies`.
   *
   * **`useSecureCookies` is pinned to `false` by default (since v11.27.6).** The framework keeps
   * Better-Auth's native handlers on the same UNPREFIXED cookie name the nest-server cookie helper
   * writes; the `Secure` attribute is still applied on an `https://` baseURL via
   * `advanced.defaultCookieAttributes`, so transport security is unchanged. Only set
   * `useSecureCookies: true` if Better-Auth manages your session cookies entirely (not the
   * nest-server helper) — otherwise its native handlers look for a `__Secure-`-prefixed cookie the
   * helper never writes and answer `401` on 2FA / passkey / `/token`.
   */
  options?: Record<string, unknown>;

  /**
   * Additional Better-Auth plugins to include.
   * These will be merged with the built-in plugins (jwt, twoFactor, passkey). Their routes appear in the
   * Swagger document built by `setupSwagger()` automatically.
   *
   * Better-Auth's `openAPI()` plugin is registered internally (it feeds `setupSwagger()`), with its routes
   * kept off the router. Add `openAPI()` here only if the project wants those routes public; it then
   * replaces the internal registration.
   * @see https://www.better-auth.com/docs/plugins
   * @example
   * ```typescript
   * import { organization } from 'better-auth/plugins';
   * import { magicLink } from 'better-auth/plugins';
   *
   * plugins: [
   *   organization({ ... }),
   *   magicLink({ ... }),
   * ]
   * ```
   */
  plugins?: unknown[];

  /**
   * Rate limiting configuration for Better-Auth endpoints
   * Protects against brute-force attacks
   */
  rateLimit?: IBetterAuthRateLimit;

  /**
   * Custom resolver class to use instead of the default DefaultBetterAuthResolver.
   * The class should extend CoreBetterAuthResolver.
   *
   * @deprecated Since 11.22.0 — Use the `overrides` parameter on `CoreModule.forRoot()` instead:
   * ```typescript
   * CoreModule.forRoot(envConfig, { betterAuth: { resolver: IamResolver } })
   * ```
   * This separates class references from environment configuration. The config field
   * still works for backward compatibility but `overrides` takes precedence.
   *
   * @since 11.14.0
   */
  resolver?: Type<any>;

  /**
   * Secret for better-auth session cookie signing.
   *
   * **Used for:**
   * - Session cookie integrity (HMAC-SHA256 signature)
   * - Cookie encryption (when using JWE strategy)
   *
   * **NOT used for:**
   * - JWT signing (JWT plugin generates asymmetric keys stored in `jwks` collection)
   * - Refresh tokens (Better-Auth uses DB sessions, not refresh JWTs)
   *
   * **REQUIRED for Production!** Without a persistent secret:
   * - Session cookies become invalid on server restart
   * - Sessions cannot be shared across cluster instances
   *
   * **Note:** Unlike Legacy Auth, Better-Auth sessions are stored in the database.
   * The secret only signs the session cookie, not the session itself.
   *
   * **Minimum:** 32 characters
   *
   * **Fallback Chain (nest-server implementation):**
   * 1. `betterAuth.secret` (if set)
   * 2. `jwt.secret` (if ≥32 chars, for backwards compatibility)
   * 3. `jwt.refresh.secret` (if ≥32 chars, for backwards compatibility)
   * 4. Auto-generated (with warning, not persistent!)
   *
   * **Environment Variable:** `BETTER_AUTH_SECRET`
   *
   * **Generate a secure secret:**
   * ```bash
   * node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   * ```
   *
   * @example
   * ```typescript
   * // Via environment variable (recommended)
   * secret: process.env.BETTER_AUTH_SECRET,
   *
   * // Or direct value (not recommended for production)
   * secret: 'your-32-character-minimum-secret-here',
   * ```
   */
  secret?: string;

  /**
   * Secret rotation (12.15.5): change the secret of a deployment that has data, without losing what Better-Auth
   * encrypted with the old one (the private key of the JWT signing key in `jwks`, two-factor secrets and backup codes).
   *
   * The FIRST entry is the current secret: Better-Auth (and nest-server's own cookies) sign with it, and new data is
   * encrypted with it under its version. Further entries keep older VERSIONED data readable. Data written without
   * rotation carries no version and is read with `secret`, so on the first change `secret` STAYS the old value and the
   * new one goes here.
   *
   * Accepts a list or Better-Auth's string form `"<version>:<secret>,<version>:<secret>"` (newest first), which is what
   * `NSC__BETTER_AUTH__SECRETS` delivers. Without it Better-Auth reads the environment variable `BETTER_AUTH_SECRETS`
   * itself; `betterAuth.options.secrets` wins over both. An entry that cannot be read stops the boot.
   *
   * @default undefined (no rotation: everything is signed and encrypted with `secret`)
   *
   * @example
   * ```typescript
   * // First change: keep the old secret, add the new one as version 1
   * secret: process.env.OLD_SECRET,
   * secrets: [{ version: 1, value: process.env.NEW_SECRET }],
   * // or: NSC__BETTER_AUTH__SECRET=<old>  NSC__BETTER_AUTH__SECRETS="1:<new>"
   * ```
   */
  secrets?: string | { value: string; version: number }[];

  /**
   * Skip tenant validation on IAM endpoints.
   *
   * When true (default), IAM endpoints (sign-up, sign-in, sign-out, session, etc.)
   * skip the CoreTenantGuard tenant membership check. This is the correct default
   * because authentication typically happens BEFORE tenant context is established.
   *
   * Set to false for scenarios where tenant context is known at login time:
   * - Subdomain-based tenancy (tenant-a.crm.example.com)
   * - Invite links with embedded tenant (crm.example.com/invite/abc123)
   * - Tenant-specific login pages (crm.example.com/login?org=tenant-a)
   * - Tenant-specific auth policies (e.g., one tenant requires SSO)
   *
   * @default true
   *
   * @example
   * ```typescript
   * // Default: IAM endpoints skip tenant validation (correct for most cases)
   * betterAuth: { skipTenantCheck: true }
   *
   * // Tenant-aware authentication (subdomain-based tenancy, invite links, etc.)
   * betterAuth: { skipTenantCheck: false }
   * ```
   */
  skipTenantCheck?: boolean;

  /**
   * Sign-up checks configuration.
   *
   * **Enabled by Default:** Sign-up checks are enabled by default with
   * `requiredFields: ['termsAndPrivacyAccepted']`.
   *
   * Accepts:
   * - `undefined`: Enabled with defaults (termsAndPrivacyAccepted required)
   * - `true` or `{}`: Enable with defaults (same as undefined)
   * - `{ requiredFields: [...] }`: Enable with custom required fields
   * - `false` or `{ enabled: false }`: Disable sign-up checks entirely
   *
   * @default undefined (enabled by default)
   * @since 11.13.0
   *
   * @example
   * ```typescript
   * // Default: termsAndPrivacyAccepted is required during sign-up
   *
   * // Custom required fields
   * betterAuth: {
   *   signUpChecks: {
   *     requiredFields: ['termsAndPrivacyAccepted', 'ageConfirmed'],
   *   }
   * }
   *
   * // Disable sign-up checks (no fields required)
   * betterAuth: { signUpChecks: false }
   * ```
   */
  signUpChecks?: boolean | IBetterAuthSignUpChecksConfig;

  /**
   * Social login providers configuration
   * Supports all Better-Auth providers dynamically (google, github, apple, discord, etc.)
   *
   * **Enabled by default:** Providers are automatically enabled when credentials
   * are configured. Set `enabled: false` to explicitly disable a provider.
   *
   * @see https://www.better-auth.com/docs/authentication/social-sign-in
   * @example
   * ```typescript
   * socialProviders: {
   *   // These providers are enabled (no need for enabled: true)
   *   google: { clientId: '...', clientSecret: '...' },
   *   github: { clientId: '...', clientSecret: '...' },
   *   // This provider is explicitly disabled
   *   discord: { clientId: '...', clientSecret: '...', enabled: false },
   *   // Provider options reach Better-Auth unchanged (since 12.10.0)
   *   microsoft: { clientId: '...', clientSecret: '...', tenantId: '...' },
   * }
   * ```
   */
  socialProviders?: Record<string, IBetterAuthSocialProvider>;

  /**
   * How long a session lasts, and whether using it extends it (12.11.0).
   *
   * Without it Better-Auth's defaults apply: 7 days, extended once a day while the session is used — so a session that
   * is used every day never ends, and a withdrawal at a sign-in provider (an Entra assignment) never reaches it. With
   * `extendOnUse: false` a session ends `expiresInHours` after its sign-in, whatever happens in between.
   * `betterAuth.options.session` still wins key by key.
   *
   * @example
   * ```typescript
   * session: { expiresInHours: 8, extendOnUse: false }, // sign in again after 8 hours, every time
   * ```
   */
  session?: IBetterAuthSessionConfig;

  /**
   * Two-factor authentication configuration.
   *
   * **Enabled by Default:** 2FA is enabled by default when BetterAuth is active.
   * Users can optionally set up 2FA for their accounts.
   *
   * Accepts:
   * - `undefined`: Enabled with defaults (zero-config)
   * - `true` or `{}`: Enable with defaults (same as undefined)
   * - `{ appName: 'My App' }`: Enable with custom settings
   * - `false` or `{ enabled: false }`: Explicitly disable
   *
   * @default undefined (enabled by default)
   *
   * @example
   * ```typescript
   * // 2FA enabled by default - no config needed
   *
   * twoFactor: { appName: 'My App' }, // Customize app name in authenticator
   * twoFactor: { otp: true },          // Also offer sign-in codes by e-mail (12.20.1)
   * twoFactor: { otp: true, totp: false }, // E-mail codes only, no authenticator app
   * twoFactor: false,    // Explicitly disable 2FA
   * ```
   */
  twoFactor?: boolean | IBetterAuthTwoFactorConfig;
}

/**
 * Passkey configuration that is considered "disabled".
 * This includes:
 * - `false` (boolean shorthand)
 * - `{ enabled: false, ...otherProps }` (explicit disabled, can include other props)
 * - `undefined` (not configured = disabled by default)
 *
 * ## TypeScript Type Narrowing Note
 *
 * When using `enabled: false` in an object literal, TypeScript may infer the type
 * as `boolean` instead of the literal `false`. To ensure proper type narrowing,
 * use `as const` assertion:
 *
 * ```typescript
 * // MAY NOT TYPE-CHECK CORRECTLY (TypeScript infers boolean)
 * const config: IBetterAuth = {
 *   passkey: { enabled: false },
 * };
 *
 * // CORRECT: Use 'as const' for literal type
 * const config: IBetterAuth = {
 *   passkey: { enabled: false as const },
 * };
 *
 * // ALTERNATIVE: Use boolean shorthand (recommended)
 * const config: IBetterAuth = {
 *   passkey: false,
 * };
 * ```
 */
type IBetterAuthPasskeyDisabled = false | (Omit<IBetterAuthPasskeyConfig, 'enabled'> & { enabled: false }) | undefined;

/**
 * Passkey configuration that is considered "enabled".
 * This includes:
 * - `true` (boolean shorthand)
 * - `{}` (empty object = defaults)
 * - `{ enabled: true, ... }` (explicit enabled)
 * - `{ rpName: 'My App', ... }` (config without explicit enabled = defaults to true)
 */
type IBetterAuthPasskeyEnabled = (Omit<IBetterAuthPasskeyConfig, 'enabled'> & { enabled?: true }) | true;

/**
 * BetterAuth configuration WITHOUT Passkey (or Passkey disabled).
 * When Passkey is disabled, trustedOrigins is optional.
 * If not set, all origins are allowed (CORS `*`).
 *
 * @example
 * ```typescript
 * // Without Passkey: trustedOrigins optional
 * betterAuth: {
 *   twoFactor: true,
 *   // trustedOrigins is optional here
 * }
 *
 * // Explicitly disabled Passkey
 * betterAuth: {
 *   passkey: false,
 *   trustedOrigins: ['https://app.example.com'], // Still optional
 * }
 * ```
 */
interface IBetterAuthWithoutPasskey extends IBetterAuthBase {
  /**
   * Passkey/WebAuthn configuration (DISABLED or not configured).
   */
  passkey?: IBetterAuthPasskeyDisabled;

  /**
   * Trusted origins for CORS configuration.
   *
   * Optional when Passkey is disabled.
   * If not set, it is derived (see below) — never "all origins": an origin check has no such mode.
   *
   * Auto-derived when not set: `appUrl`, `baseUrl` and `cors.allowedOrigins` (plus the passkey
   * origins and, with `ai.mcp.oauth`, the origin of `ai.mcp.oauthBaseUrl`). An explicit list
   * REPLACES the derived one — include `appUrl` and every frontend origin, or their sign-ins answer 403.
   *
   * **Important for cross-subdomain setups:** When using `crossSubDomainCookies`,
   * cookies are shared across subdomains, but the server also needs to accept requests
   * from those subdomains. `baseUrl` and `appUrl` are auto-added, but additional
   * subdomains (e.g., `https://ws.example.com`) must be listed here explicitly.
   *
   * @see crossSubDomainCookies
   *
   * @example
   * ```typescript
   * // Restrict origins even without Passkey
   * trustedOrigins: ['https://app.example.com'],
   *
   * // Cross-subdomain: add extra subdomains beyond baseUrl/appUrl
   * trustedOrigins: ['https://ws.example.com', 'https://admin.example.com'],
   *
   * // Or leave undefined for open CORS
   * ```
   */
  trustedOrigins?: string[];
}

/**
 * BetterAuth configuration WITH Passkey enabled.
 * When Passkey is enabled, trustedOrigins is REQUIRED because:
 * - Passkey uses `credentials: 'include'` for WebAuthn API calls
 * - Browsers don't allow CORS wildcard `*` with credentials
 * - Explicit origins must be configured for CORS to work
 *
 * @example
 * ```typescript
 * // CORRECT: Passkey with trustedOrigins
 * betterAuth: {
 *   passkey: true,
 *   trustedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
 * }
 *
 * // TypeScript ERROR: trustedOrigins missing
 * betterAuth: {
 *   passkey: true,
 *   // Missing trustedOrigins!
 * }
 * ```
 */
interface IBetterAuthWithPasskey extends IBetterAuthBase {
  /**
   * Passkey/WebAuthn configuration (ENABLED).
   * @see IBetterAuthPasskeyConfig
   */
  passkey: IBetterAuthPasskeyEnabled;

  /**
   * Trusted origins for CORS configuration.
   *
   * **REQUIRED when Passkey is enabled!**
   * Passkey uses `credentials: 'include'` which requires explicit CORS origins.
   * Browsers don't allow wildcard `*` with credentials.
   *
   * Auto-derived when not set: `appUrl`, `baseUrl` and `cors.allowedOrigins` (plus the passkey
   * origins and, with `ai.mcp.oauth`, the origin of `ai.mcp.oauthBaseUrl`). An explicit list
   * REPLACES the derived one — include `appUrl` and every frontend origin, or their sign-ins answer 403.
   *
   * **Important for cross-subdomain setups:** When using `crossSubDomainCookies`,
   * cookies are shared across subdomains, but the server also needs to accept requests
   * from those subdomains. `baseUrl` and `appUrl` are auto-added, but additional
   * subdomains (e.g., `https://ws.example.com`) must be listed here explicitly.
   *
   * @see crossSubDomainCookies
   *
   * @example
   * ```typescript
   * // Development
   * trustedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
   *
   * // Production
   * trustedOrigins: process.env.TRUSTED_ORIGINS?.split(',') || [],
   *
   * // Cross-subdomain: add extra subdomains beyond baseUrl/appUrl
   * trustedOrigins: ['https://ws.example.com', 'https://admin.example.com'],
   * ```
   */
  trustedOrigins: string[];
}

/**
 * Override default implementations of core module components.
 *
 * Use this as the second parameter of `CoreModule.forRoot()` to replace
 * default controllers, resolvers, or services with project-specific implementations.
 *
 * This keeps class references (code) separate from environment configuration (strings/numbers)
 * and ensures each module's `forRoot()` is called exactly once — preventing duplicate
 * controller registration.
 *
 * Each core module that supports customization has a typed entry here.
 * Only specified components are overridden — unset fields use defaults.
 *
 * @example
 * ```typescript
 * // IAM-only mode with overrides
 * CoreModule.forRoot(envConfig, {
 *   errorCode: { controller: ErrorCodeController, service: ErrorCodeService },
 *   betterAuth: { resolver: BetterAuthResolver },
 * })
 *
 * // Legacy mode with overrides
 * CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(envConfig.jwt), envConfig, {
 *   errorCode: { controller: ErrorCodeController, service: ErrorCodeService },
 *   betterAuth: { controller: BetterAuthController, resolver: BetterAuthResolver },
 * })
 * ```
 *
 * @since 11.22.0
 */
export interface ICoreModuleOverrides {
  /**
   * Override API token collaborators with project-specific subclasses (`apiTokens` config).
   *
   * - `model` must extend `CoreApiTokenModel` (e.g. to bind a token to project data)
   * - `service` must extend `CoreApiTokenService`
   *
   * @example
   * ```typescript
   * { apiToken: { model: ApiToken, service: ApiTokenService } }
   * ```
   */
  apiToken?: {
    model?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override the audit log's read endpoint and/or service (`auditLog` config).
   *
   * - `controller` must extend `CoreAuditLogController`
   * - `service` must extend `CoreAuditLogService` (e.g. to decide per record whether it is logged)
   *
   * @example
   * ```typescript
   * { auditLog: { service: AuditLogService } }
   * ```
   */
  auditLog?: {
    controller?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override the redeem route and/or the service of the download tickets (`downloadTickets` config).
   *
   * - `controller` must extend `CoreDownloadTicketController`
   * - `service` must extend `CoreDownloadTicketService` (e.g. to add an account lock in `mayRedeem()`)
   *
   * @example
   * ```typescript
   * { downloadTickets: { service: DownloadTicketService } }
   * ```
   */
  downloadTickets?: {
    controller?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Replace the daily check of the SMTP access (`email.smtpCheck` config).
   *
   * - `service` must extend `CoreSmtpCheckService`. Do not provide it in a module of your own as well: two would run
   *
   * @since 12.25.1
   *
   * @example
   * ```typescript
   * { smtpCheck: { service: SmtpCheckService } }
   * ```
   */
  smtpCheck?: {
    service?: Type<any>;
  };

  /**
   * Override the mail outbox's admin endpoints and/or service (`mailOutbox` config).
   *
   * - `controller` must extend `CoreMailOutboxController`
   * - `service` must extend `CoreMailOutboxService` (e.g. to change the backoff)
   *
   * @example
   * ```typescript
   * { mailOutbox: { service: MailOutboxService } }
   * ```
   */
  mailOutbox?: {
    controller?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override the rate limit guard (`throttler` config). `guard` must extend `CoreThrottlerGuard` (e.g. to count a
   * signed-in user by id instead of by IP: override `getTracker()`).
   *
   * @example
   * ```typescript
   * { throttler: { guard: ThrottlerGuard } }
   * ```
   */
  throttler?: {
    guard?: Type<any>;
  };

  /**
   * Override the offline sync endpoints, the hint subscription and their service (`sync` config).
   *
   * - `controller` must extend `CoreSyncController` (e.g. to release a sync scope to API tokens)
   * - `hintsController` must extend `CoreSyncHintsController` (`GET /sync/hints`, e.g. for API tokens there too)
   * - `resolver` must extend `CoreSyncResolver` (the `syncHint` subscription)
   * - `service` must extend `CoreSyncService`
   *
   * @example
   * ```typescript
   * { sync: { controller: SyncController } }
   * ```
   */
  sync?: {
    controller?: Type<any>;
    hintsController?: Type<any>;
    resolver?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override AI module collaborators with project-specific subclasses.
   *
   * - `budgetService` must extend `CoreAiBudgetService`
   * - `connectionResolver` must extend `CoreAiConnectionResolverService`
   * - `connectionService` must extend `CoreAiConnectionService`
   * - `controller` must extend `CoreAiController`
   * - `conversationService` must extend `CoreAiConversationService`
   * - `interactionService` must extend `CoreAiInteractionService`
   * - `mcpClientService` must extend `CoreAiMcpClientService`
   * - `mcpModernService` must extend `CoreAiMcpModernService` (the MCP 2026-07-28 path, 12.18.0)
   * - `mcpOAuthService` must extend `CoreAiMcpOAuthService` (implements `authorizeConsent()`)
   * - `modeService` must extend `CoreAiModeService`
   * - `placeholderRegistry` must extend `CoreAiPlaceholderRegistry`
   * - `preferenceService` must extend `CoreAiConnectionPreferenceService`
   * - `promptBuilder` must extend `CoreAiPromptBuilderService`
   * - `promptHintService` must extend `CoreAiPromptHintService`
   * - `promptService` must extend `CoreAiPromptService`
   * - `resolver` must extend `CoreAiResolver` (re-declare GraphQL decorators)
   * - `service` must extend `CoreAiService`
   * - `slotService` must extend `CoreAiSlotService`
   * - `toolGrantService` must extend `CoreAiToolGrantService`
   * - `toolPolicyService` must extend `CoreAiToolPolicyService`
   * - `userSettingService` must extend `CoreAiUserSettingService`
   *
   * @example
   * ```typescript
   * {
   *   ai: {
   *     service: MyAiService,
   *     resolver: MyAiResolver,
   *     connectionResolver: MyConnectionResolver,
   *     slotService: MySlotService,
   *   },
   * }
   * ```
   */
  ai?: {
    budgetService?: Type<any>;
    connectionResolver?: Type<any>;
    connectionService?: Type<any>;
    controller?: Type<any>;
    conversationService?: Type<any>;
    interactionService?: Type<any>;
    mcpClientService?: Type<any>;
    mcpModernService?: Type<any>;
    mcpOAuthService?: Type<any>;
    modeService?: Type<any>;
    placeholderRegistry?: Type<any>;
    preferenceService?: Type<any>;
    promptBuilder?: Type<any>;
    promptHintService?: Type<any>;
    promptService?: Type<any>;
    resolver?: Type<any>;
    service?: Type<any>;
    slotService?: Type<any>;
    toolGrantService?: Type<any>;
    toolPolicyService?: Type<any>;
    userSettingService?: Type<any>;
  };

  /**
   * Override BetterAuth controller and/or resolver.
   *
   * The custom controller must extend `CoreBetterAuthController`.
   * The custom resolver must extend `CoreBetterAuthResolver` and re-declare
   * all GraphQL decorators (`@Mutation`, `@Query`, `@Roles`).
   *
   * @example
   * ```typescript
   * {
   *   betterAuth: {
   *     controller: BetterAuthController,
   *     resolver: BetterAuthResolver,
   *   },
   * }
   * ```
   */
  betterAuth?: {
    controller?: Type<any>;
    resolver?: Type<any>;
  };

  /**
   * Override ErrorCode controller and/or service.
   *
   * The custom controller can be standalone (recommended) or extend `CoreErrorCodeController`.
   * The custom service must extend `CoreErrorCodeService`.
   *
   * @example
   * ```typescript
   * {
   *   errorCode: {
   *     controller: ErrorCodeController,
   *     service: ErrorCodeService,
   *   },
   * }
   * ```
   */
  errorCode?: {
    controller?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override the health check service and/or the readiness controller (12.11.0).
   *
   * - `service` must extend `CoreHealthCheckService` — the extension point for checks of a project's own:
   *   override `additionalHealthIndicators(kind)` and return Terminus indicators for `'liveness'`
   *   (`GET /health-check`, the `healthCheck` query) and/or `'readiness'` (`GET /health-check/ready`)
   * - `readinessController` must extend `CoreHealthCheckReadinessController` (registered only with
   *   `healthCheck.readiness`)
   *
   * @example
   * ```typescript
   * { healthCheck: { service: HealthCheckService } }
   * ```
   */
  healthCheck?: {
    readinessController?: Type<any>;
    service?: Type<any>;
  };

  /**
   * Override Hub controllers and/or services with project-specific subclasses.
   *
   * - `actionsController` must extend `CoreHubActionsController`
   * - `actionsService` must extend `CoreHubActionsService`
   * - `controller` must extend `CoreHubController`
   * - `htmlService` must extend `CoreHubHtmlService`
   * - `service` must extend `CoreHubService`
   *
   * @example
   * ```typescript
   * {
   *   hub: {
   *     service: MyHubService,
   *     htmlService: MyHubHtmlService,
   *   },
   * }
   * ```
   */
  hub?: {
    actionsController?: Type<any>;
    actionsService?: Type<any>;
    controller?: Type<any>;
    htmlService?: Type<any>;
    service?: Type<any>;
  };
}
