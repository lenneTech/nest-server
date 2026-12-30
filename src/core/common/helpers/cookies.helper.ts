import type { Response } from 'express';

import type { ICookiesConfig, ICorsConfig, IServerOptions } from '../interfaces/server-options.interface.js';
import { throttlerResponseHeaders } from '../../modules/throttler/core-throttler.constants.js';

/**
 * Module-scoped cache of `process.env.NODE_ENV === 'production'`.
 *
 * `process.env` reads are cheap but not free; the auth hot path calls cookie helpers
 * on every sign-in/sign-up/refresh. Since `NODE_ENV` is established at process start
 * and immutable for the server lifetime, we read it once at import time.
 *
 * @since 11.25.0
 */
const IS_PRODUCTION_NODE_ENV = process.env.NODE_ENV === 'production';

/**
 * Checks whether the given environment should be treated as production-like.
 *
 * Production-like means auth cookies must be set with `secure: true`
 * (HTTPS-only). Triggers when EITHER:
 * - `env === 'production'` or `env === 'staging'` (app-level `config.env`), OR
 * - `process.env.NODE_ENV === 'production'` (runtime Node environment)
 *
 * Checking both layers protects staging deployments that set `config.env = 'staging'`
 * but do not set `NODE_ENV=production`, and vice versa.
 *
 * @since 11.25.0
 */
export function isProductionLikeEnv(env?: string): boolean {
  if (env === 'production' || env === 'staging') return true;
  return IS_PRODUCTION_NODE_ENV;
}

/**
 * Standard cookie options for authentication cookies.
 *
 * Applied to both Legacy Auth (`token`, `refreshToken`) and BetterAuth cookies.
 * Enforces baseline security (httpOnly, sameSite=lax) and environment-aware
 * secure flag (HTTPS-only in production).
 *
 * @since 11.25.0
 */
export interface AuthCookieDefaultOptions {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
}

/**
 * Returns the default secure cookie options for authentication cookies.
 *
 * - `httpOnly: true` — prevents JavaScript access (XSS mitigation)
 * - `sameSite: 'lax'` — CSRF mitigation
 * - `secure` — HTTPS-only on an `https://` `baseUrl`, and always in production/staging
 *
 * Used by the Legacy Auth cookie helper. (The BetterAuth helper decides `secure` the same way, but
 * reads the https half off the Better-Auth instance.)
 *
 * @param env - App-level environment from `IServerOptions.env` (e.g. `'production'`, `'staging'`, `'ci'`).
 *              Falls back to `process.env.NODE_ENV === 'production'` if absent.
 * @param baseUrl - The server's `IServerOptions.baseUrl`. An `https://` value sets `secure` whatever
 *              the environment is called — since 11.42.12, because the deployed `develop` / `test`
 *              stages of a starter-based project are not production-like and got cookies without it.
 *
 * @since 11.25.0
 */
export function getDefaultAuthCookieOptions(env?: string, baseUrl?: string): AuthCookieDefaultOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProductionLikeEnv(env) || isHttpsUrl(baseUrl),
  };
}

/**
 * Whether a URL uses https, the transport signal for the `Secure` cookie attribute (Better-Auth
 * derives its own the same way). Trimmed and case-insensitive; anything that is not a string is not.
 *
 * @since 11.42.12
 */
function isHttpsUrl(url: unknown): boolean {
  return typeof url === 'string' && url.trim().toLowerCase().startsWith('https://');
}

/**
 * Asserts that the cookies configuration is safe for production/staging environments.
 *
 * Throws if `exposeTokenInBody: true` is combined with a production-like environment.
 * Rationale: Exposing the session token in the response body negates the XSS
 * protection of the httpOnly session cookie — it enables XSS attacks to read
 * the token from the response body.
 *
 * Test environments (ci, e2e, development, local) may use `exposeTokenInBody: true`
 * for TestHelper to read tokens — these are guarded against by the env check.
 *
 * @throws Error if configuration is unsafe for production/staging
 *
 * @since 11.25.0
 */
export function assertCookiesProductionSafe(
  cookies: boolean | ICookiesConfig | undefined,
  env: string | undefined,
): void {
  // Use the shared production-like detection so the guard triggers symmetrically with the
  // `secure` cookie flag: both app-level `env` ('production'/'staging') AND runtime
  // `NODE_ENV=production` are covered. A deployment that sets only `NODE_ENV=production`
  // but forgets the app `env` field must still be blocked from exposeTokenInBody.
  if (isProductionLikeEnv(env) && isExposeTokenInBodyEnabled(cookies)) {
    throw new Error(
      'SECURITY: cookies.exposeTokenInBody must not be true in production or staging. ' +
        'Exposing the session token in the response body negates the XSS protection of ' +
        'the httpOnly session cookie. If hybrid JWT+Cookie auth is required, handle the ' +
        'token at the client layer (e.g., via getToken endpoint) instead of exposing it in ' +
        'the login response body.',
    );
  }
}

/**
 * Sets legacy auth cookies (`token`, `refreshToken`) on the response with secure defaults.
 *
 * Consolidates cookie-setting logic shared between `CoreAuthController` (REST) and
 * `CoreAuthResolver` (GraphQL). Applies standard security options (httpOnly, sameSite,
 * secure-in-production) and honors `exposeTokenInBody` by optionally stripping tokens
 * from the response body after setting cookies.
 *
 * @param res - Express Response object
 * @param result - Auth result containing `token` and `refreshToken` (modified in place)
 * @param cookies - The `cookies` config value from IServerOptions
 * @param env - App-level env from `IServerOptions.env` (used for `secure` flag derivation)
 * @param baseUrl - `IServerOptions.baseUrl`; an `https://` value sets `secure` too (since 11.42.12)
 * @returns The (possibly modified) result object
 *
 * @since 11.25.0
 */
export function setLegacyAuthCookies<T extends { refreshToken?: string; token?: string } | null | undefined>(
  res: Response,
  result: T,
  cookies: boolean | ICookiesConfig | undefined,
  env?: string,
  baseUrl?: string,
): T {
  if (!isCookiesEnabled(cookies)) {
    return result;
  }

  const cookieOptions = getDefaultAuthCookieOptions(env, baseUrl);

  // If result is absent or not an object, clear any existing cookies (logout path)
  if (!result || typeof result !== 'object') {
    res.cookie('token', '', cookieOptions);
    res.cookie('refreshToken', '', cookieOptions);
    return result;
  }

  res.cookie('token', result.token || '', cookieOptions);
  res.cookie('refreshToken', result.refreshToken || '', cookieOptions);

  // Remove tokens from response body unless exposeTokenInBody is enabled
  if (!isExposeTokenInBodyEnabled(cookies)) {
    if (result.token) {
      delete result.token;
    }
    if (result.refreshToken) {
      delete result.refreshToken;
    }
  }

  return result;
}

/**
 * Checks if cookies are enabled based on the cookies config value.
 *
 * Follows the Boolean Shorthand Pattern:
 * - `undefined` → true (enabled by default)
 * - `true` → true
 * - `false` → false
 * - `{}` → true (presence implies enabled)
 * - `{ enabled: true }` → true
 * - `{ enabled: false }` → false
 * - `{ exposeTokenInBody: true }` → true (enabled, token exposed)
 *
 * @since 11.25.0
 */
export function isCookiesEnabled(cookies: boolean | ICookiesConfig | undefined): boolean {
  if (cookies === false) return false;
  if (typeof cookies === 'object' && cookies !== null) return cookies.enabled !== false;
  return true; // undefined or true → enabled (default)
}

/**
 * Checks if exposeTokenInBody is enabled based on the cookies config value.
 *
 * When true, authentication endpoints keep the token in the response body
 * even when cookies are active. By default false — the httpOnly cookie
 * provides XSS protection, exposing the token in the body would negate that.
 *
 * @since 11.25.0
 */
export function isExposeTokenInBodyEnabled(cookies: boolean | ICookiesConfig | undefined): boolean {
  if (typeof cookies === 'object' && cookies !== null) return cookies.exposeTokenInBody === true;
  return false; // Default: false
}

/**
 * Determines whether a BetterAuth session token must be converted to a JWT
 * before being returned to the client.
 *
 * Conversion is required when the client actually reads the token from the
 * response body — otherwise the opaque session token travels via cookie only
 * and never needs to be a JWT.
 *
 * Truth table:
 *
 * | cookies                         | jwtEnabled | convert? |
 * |---------------------------------|------------|----------|
 * | `false` (JWT-only mode)         | true       | yes      |
 * | `true` / `{}` (cookie-only)     | true       | no       |
 * | `{ exposeTokenInBody: true }`   | true       | yes      |
 * | any                             | false      | no       |
 *
 * @param cookies - The `cookies` config value from IServerOptions
 * @param jwtEnabled - Whether the BetterAuth JWT plugin is enabled
 * @returns true if the caller should convert the session token to a JWT
 *
 * @since 11.25.0
 */
export function shouldConvertSessionTokenToJwt(
  cookies: boolean | ICookiesConfig | undefined,
  jwtEnabled: boolean,
): boolean {
  if (!jwtEnabled) return false;
  const cookiesEnabled = isCookiesEnabled(cookies);
  const exposeTokenInBody = isExposeTokenInBodyEnabled(cookies);
  // Cookies-only mode: token delivered via cookie, no body JWT needed
  if (cookiesEnabled && !exposeTokenInBody) return false;
  return true;
}

/**
 * Checks if CORS is disabled based on the cors config value.
 *
 * CORS is disabled when:
 * - `cors === false`
 * - `cors.enabled === false`
 *
 * @since 11.25.0
 */
export function isCorsDisabled(cors: boolean | ICorsConfig | undefined): boolean {
  if (cors === false) return true;
  if (typeof cors === 'object' && cors !== null) return cors.enabled === false;
  return false;
}

// =================================================================================================
// Server URL resolution
//
// Single source of truth for "which app/API origin is this server reachable under".
// Consumed by `buildCorsConfig()` (REST + GraphQL CORS) and by BetterAuth's `resolveUrls()`
// (trustedOrigins, Passkey rpId/origin, cross-subdomain cookies). Keeping one implementation
// is what makes the three CORS layers agree — previously each layer derived URLs on its own
// and they drifted (BetterAuth applied localhost defaults, the CORS layer did not).
// =================================================================================================

/**
 * Default URLs for local/test environments (`local`, `ci`, `e2e`).
 *
 * These environments run on localhost and have no deployed domain: the API listens on
 * port 3000, the frontend app on port 3001.
 *
 * @since 11.27.5
 */
export const LOCALHOST_URL_DEFAULTS = {
  apiUrl: 'http://localhost:3000',
  appUrl: 'http://localhost:3001',
} as const;

/**
 * The LOCAL environments: they run on a developer machine or in a test job, never as a deployment.
 *
 * They fall back to {@link LOCALHOST_URL_DEFAULTS} when no URLs are configured, and
 * {@link isLocalEnv} reads this list for every other "local only" decision (the SSRF guard's
 * private targets, the auth-link log). One list, so the decisions cannot drift apart.
 *
 * Deliberately NOT `development` or `test`: in projects built from nest-server-starter `test` is a
 * DEPLOYED stage (often the customer's QA stage), and `develop`/`development` name a deployed dev
 * stage as often as a laptop.
 *
 * @since 11.27.5
 */
export const LOCALHOST_URL_ENVS: readonly string[] = ['ci', 'e2e', 'local'];

/**
 * Checks whether the given environment is local ({@link LOCALHOST_URL_ENVS}: `local`, `ci`, `e2e`),
 * matched trimmed and case-insensitively.
 *
 * Not the complement of {@link isProductionLikeEnv}. That one answers "must this be hardened?" and
 * names only the environments that obviously hold real users; everything it does not name counts
 * as non-production, including the deployed `develop` and `test` stages of a starter-based project.
 * Use this one when the question is the opposite — "may this run without protection?" — so that an
 * environment nobody listed stays protected. An unknown or missing name answers `false`.
 *
 * @since 11.42.12
 */
export function isLocalEnv(env?: string): boolean {
  return LOCALHOST_URL_ENVS.includes(
    String(env ?? '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * Whether the application runs as a deployment: every environment that is not {@link isLocalEnv}. The configured `env`
 * decides, else `NODE_ENV`; neither of them set counts as local, as in `getEnvironmentConfig()`, and so does `test`
 * under a test runner. Without one, `test` is a deployed stage.
 *
 * @since 12.25.0
 */
export function isDeployedEnv(env?: string, processEnv: NodeJS.ProcessEnv = process.env): boolean {
  const name = env ?? processEnv.NODE_ENV;
  const underTestRunner = name === 'test' && !!(processEnv.VITEST || processEnv.JEST_WORKER_ID);
  return name !== undefined && !underTestRunner && !isLocalEnv(name);
}

/**
 * The `env` of a configuration that names none: `NODE_ENV` where it says local (`local`, `ci`, `e2e`; `test` under a test
 * runner is `local`), `develop`, a deployed stage, otherwise. An environment nobody named stays protected.
 *
 * @since 12.25.0
 */
export function defaultEnvironment(processEnv: NodeJS.ProcessEnv = process.env): string {
  const name = processEnv.NODE_ENV;
  if (name === undefined || isDeployedEnv(undefined, processEnv)) {
    return 'develop';
  }
  return isLocalEnv(name) ? name.trim().toLowerCase() : 'local';
}

/**
 * The hostname label stripped from `baseUrl` to derive `appUrl`.
 */
const API_HOST_LABEL = 'api.';

/**
 * Parses a URL string into a `URL`, or returns `undefined` when it is not a usable http(s) URL.
 *
 * The `protocol` guard is security-relevant, not cosmetic: `URL.origin` serializes to the
 * literal string `'null'` for opaque origins (any non-special scheme, e.g. `custom://host`).
 * That string is exactly the `Origin` header a sandboxed iframe sends, so letting it into a
 * `credentials: true` allowlist would grant credentialed access to any site able to frame a
 * sandboxed document.
 */
function toHttpUrl(value: string): undefined | URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }

  return url;
}

/**
 * Normalizes a URL string to its http(s) origin, or `undefined` when it is not a usable
 * http(s) URL. See {@link toHttpUrl} for why the protocol guard matters.
 */
function toHttpOrigin(value: string): string | undefined {
  return toHttpUrl(value)?.origin;
}

/**
 * Whether the URL points at the local machine (localhost, `*.localhost`, loopback IP).
 */
function isLocalhostUrl(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  try {
    const { hostname } = new URL(value);
    return (
      hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * The hostname with its leading `api.` label removed, or `undefined` when the label is absent
 * or stripping it would not leave a deployable host.
 *
 * Guards two cases where a naive strip produces a bogus origin:
 * - `api.dev` → `dev` — a bare TLD. `api.dev`/`api.io`/`api.co` are registrable domains, so
 *   this is reachable configuration, and the result would be an unreachable host in a
 *   credentialed allowlist.
 * - `api.` → `` — not a host at all. Assigning an empty hostname is silently ignored by the
 *   `URL` setter for special schemes, so the strip would appear to succeed but do nothing.
 *
 * `localhost` is the one legitimate single-label host (`api.localhost` → `localhost`).
 *
 * Exported for reuse by BetterAuth's `deriveCookieDomainFromUrls()`, so the cookie-domain
 * derivation shares this bare-TLD/empty guard instead of re-implementing a naive `api.`-strip.
 */
export function strippedApiHostname(hostname: string): string | undefined {
  if (!hostname.startsWith(API_HOST_LABEL)) {
    return undefined;
  }

  const remainder = hostname.slice(API_HOST_LABEL.length);
  if (remainder !== 'localhost' && !remainder.includes('.')) {
    return undefined;
  }

  return remainder;
}

/**
 * Derives the app origin from an already-parsed API base `URL` by stripping a leading `api.`
 * label from its hostname. Mutates and re-serializes the passed `URL`, so callers must not
 * reuse it afterwards. Shared by {@link deriveAppUrlFromBaseUrl} (string entry point) and
 * {@link resolveServerUrls} (which parses `baseUrl` once and threads the result through).
 */
function deriveAppOriginFromUrl(url: URL): string {
  const stripped = strippedApiHostname(url.hostname);
  if (stripped !== undefined) {
    url.hostname = stripped;
  }

  return url.origin;
}

/**
 * Whether stripping the `api.` label from `baseUrl` names a host the API itself is NOT served
 * from — i.e. API and app are separated by HOST rather than by PORT.
 *
 * {@link LOCALHOST_URL_DEFAULTS} encode a port split: one host, API on `:3000`, app on `:3001`.
 * `http://api.localhost:3000` and `https://api.localhost` are both that shape — the label
 * strips to the bare `localhost` the API already answers on, so only the port tells app and API
 * apart, and the flat `http://localhost:3001` default is the right answer.
 *
 * `https://api.crm.localhost` (as served by `lt dev up` behind Caddy) strips to the sibling host
 * `crm.localhost`, which the API never answers on. There the derivation names the real app
 * origin and must win over the flat default.
 *
 * Keyed on the stripped LABEL, never on the presence of a port: a host split stays a host split
 * behind a non-default port (`https://api.crm.localhost:8443` → `https://crm.localhost:8443`),
 * and a port split stays a port split on the default port (`https://api.localhost`).
 *
 * Takes an already-parsed `URL` (or `undefined` for an unparseable/absent `baseUrl`) so the
 * caller parses `baseUrl` only once.
 */
function separatesApiAndAppByHost(url: undefined | URL): boolean {
  if (!url) {
    return false;
  }

  const stripped = strippedApiHostname(url.hostname);
  return stripped !== undefined && stripped !== 'localhost';
}

/**
 * Derives the frontend app URL from the API base URL by stripping a leading `api.`
 * label from the hostname (e.g. `https://api.example.com` → `https://example.com`,
 * `https://api.dev.example.com` → `https://dev.example.com`).
 *
 * The port is preserved (`https://api.example.com:8443` → `https://example.com:8443`).
 *
 * Returns the origin unchanged when there is no strippable `api.` prefix, and returns the
 * input unchanged when it is not an http(s) URL — callers decide what to do with a value
 * they cannot normalize.
 *
 * @since 11.27.5
 */
export function deriveAppUrlFromBaseUrl(baseUrl: string): string {
  const url = toHttpUrl(baseUrl);
  return url ? deriveAppOriginFromUrl(url) : baseUrl;
}

/**
 * Where a resolved URL came from. Callers use this to emit accurate startup diagnostics
 * without re-deriving the resolution logic.
 *
 * @since 11.27.5
 */
export interface IResolvedServerUrls {
  appUrl: string | undefined;
  appUrlSource: 'derived' | 'explicit' | 'localhost-default' | 'none';
  baseUrl: string | undefined;
  baseUrlSource: 'explicit' | 'localhost-default' | 'none';
}

/**
 * Resolves the effective app/API URLs for a server configuration.
 *
 * `baseUrl`: explicit → localhost default (local/ci/e2e only) → none.
 * `appUrl`: explicit → derived from a host-split localhost `baseUrl` (local/ci/e2e) →
 * localhost default (local/ci/e2e with a localhost `baseUrl`) → derived from `baseUrl` → none.
 *
 * The localhost defaults assume a PORT split (API `:3000`, app `:3001`, one host). A localhost
 * `baseUrl` whose `api.` label strips to a SIBLING host — `https://api.crm.localhost` from
 * `lt dev up` — derives that host on whatever port it carries, because the flat
 * `http://localhost:3001` default would name a host the app never serves from. See
 * {@link separatesApiAndAppByHost}.
 *
 * `baseUrl` is returned verbatim (not origin-normalized) because BetterAuth passes it
 * straight through as its `baseURL`; normalization for origin matching is the caller's job.
 *
 * @param input.deriveAppUrl - Set to `false` to disable the `api.`-strip derivation. The
 *                             localhost defaults are unaffected — they are an explicit,
 *                             documented behavior of the `local`/`ci`/`e2e` environments, and
 *                             a host-split localhost `baseUrl` falls back to them.
 *
 * @since 11.27.5
 */
export function resolveServerUrls(input: {
  appUrl?: string;
  baseUrl?: string;
  deriveAppUrl?: boolean;
  env?: string;
}): IResolvedServerUrls {
  const usesLocalhostDefaults = LOCALHOST_URL_ENVS.includes(input.env ?? '');

  let baseUrl = input.baseUrl;
  let baseUrlSource: IResolvedServerUrls['baseUrlSource'] = baseUrl ? 'explicit' : 'none';
  if (!baseUrl && usesLocalhostDefaults) {
    baseUrl = LOCALHOST_URL_DEFAULTS.apiUrl;
    baseUrlSource = 'localhost-default';
  }

  if (input.appUrl) {
    return { appUrl: input.appUrl, appUrlSource: 'explicit', baseUrl, baseUrlSource };
  }

  const mayDerive = input.deriveAppUrl !== false;

  // Parse `baseUrl` once and reuse the result for both the host-split check and the derivation
  // below (the localhost check keeps its own string parse — its loopback-IP matching differs
  // from `toHttpUrl`'s http(s)-only guard). Gated on `mayDerive`: both consumers of
  // `parsedBaseUrl` sit behind it (the host-split check via short-circuit, the derivation via its
  // own guard), so with `deriveAppUrl: false` the parse is never needed and is skipped entirely.
  const parsedBaseUrl = baseUrl && mayDerive ? toHttpUrl(baseUrl) : undefined;

  // API on :3000 and app on :3001 — deriving from a port-split baseUrl would yield the API's
  // own origin. A baseUrl that splits API and app by host instead (`https://api.crm.localhost`,
  // from `lt dev up`) derives the real app origin, so prefer it over the flat default.
  // `separatesApiAndAppByHost` is evaluated last, so every deployed (non-localhost) environment
  // short-circuits before paying for the parse.
  if (usesLocalhostDefaults && isLocalhostUrl(baseUrl) && !(mayDerive && separatesApiAndAppByHost(parsedBaseUrl))) {
    return { appUrl: LOCALHOST_URL_DEFAULTS.appUrl, appUrlSource: 'localhost-default', baseUrl, baseUrlSource };
  }

  if (baseUrl && mayDerive) {
    // `parsedBaseUrl` is mutated by `deriveAppOriginFromUrl`; a non-http(s) `baseUrl` (parse
    // failed) is returned verbatim, matching `deriveAppUrlFromBaseUrl`.
    const appUrl = parsedBaseUrl ? deriveAppOriginFromUrl(parsedBaseUrl) : baseUrl;
    return { appUrl, appUrlSource: 'derived', baseUrl, baseUrlSource };
  }

  return { appUrl: undefined, appUrlSource: 'none', baseUrl, baseUrlSource };
}

/**
 * Builds a CORS configuration object from server options.
 *
 * Resolution priority:
 * 1. CORS disabled → empty object (no CORS)
 * 2. `cors.allowAll` → `{ credentials: true, origin: true }` (mirror request origin)
 * 3. `cors.allowedOrigins` + resolved `appUrl`/`baseUrl` → deduplicated origin list
 * 4. Only resolved `appUrl`/`baseUrl` → those origins
 * 5. Nothing configured → `{}` (no credentialed CORS — caller decides fallback)
 *
 * The same in JWT mode (`cookies: false`) since 12.7.0. Until then it answered `{}` there, and callers fell back to
 * `enableCors()` without credentials (`Access-Control-Allow-Origin: *`). A browser refuses `*` on a credentialed
 * request, and JWT mode still makes them: the stack's client sends `credentials: 'include'`, and after a second
 * factor it turns the session cookie Better-Auth set into a JWT through `/iam/token` — so a split app/API deployment
 * in JWT mode could not finish a 2FA sign-in. Credentialed CORS answers only the listed origins — the ones cookie
 * mode already trusts; it lets them READ credentialed responses and grants nothing to any other origin (CORS
 * decides who may read, not what a browser sends; cookie requests from other sites are bounded by `SameSite=Lax`).
 *
 * `appUrl`/`baseUrl` are resolved via {@link resolveServerUrls}, the same function BetterAuth
 * uses, so all three CORS layers (GraphQL, REST, BetterAuth `trustedOrigins`) agree.
 *
 * With `throttler` configured (12.12.0+) the config also carries `exposedHeaders`: `Retry-After` and `X-RateLimit-*`
 * (`throttlerResponseHeaders()`). A browser hides response headers outside a short safe list from a script on another
 * origin, so an app on its own host saw the 429 but not how long to wait.
 *
 * Used by both:
 * - `CoreModule.buildCorsConfig()` for GraphQL (Apollo) CORS
 * - `main.ts` reference implementation for REST (Express) CORS
 *
 * Security notes:
 * - When no origins are resolvable, the function returns `{}` rather
 *   than `{ credentials: true, origin: true }`. Returning open CORS with credentials would
 *   allow any website to make credentialed requests. Callers should either configure
 *   `appUrl`/`baseUrl`/`allowedOrigins`, enable `cors.allowAll` explicitly (for development),
 *   or accept no credentialed CORS.
 * - Configuring only `baseUrl` grants credentialed CORS to the derived app origin as well
 *   (`https://api.example.com` → also `https://example.com`). This is the documented
 *   `appUrl` auto-detection and matches BetterAuth's `trustedOrigins`. Deployments whose
 *   apex domain is not trusted (e.g. a third-party-hosted marketing site) must opt out with
 *   `cors.deriveAppUrl: false` and list the real frontend origin explicitly.
 *
 * @param options - Server options containing `cors`, `cookies`, `appUrl`, `baseUrl`, `env`
 * @returns CORS config object for Apollo/Express, or empty object if disabled/unconfigured
 *
 * @since 11.25.0
 */
export function buildCorsConfig(options: Partial<IServerOptions>): Record<string, unknown> {
  if (isCorsDisabled(options?.cors)) {
    return {};
  }

  const corsObj = typeof options?.cors === 'object' ? options.cors : {};

  // Response headers a script on the app's origin must be able to read (the rate limit's wait time)
  const exposed = throttlerResponseHeaders(options?.throttler);
  const withExposedHeaders = (cors: Record<string, unknown>): Record<string, unknown> =>
    exposed.length ? { ...cors, exposedHeaders: exposed } : cors;

  // allowAll → mirror request origin (explicit opt-in for dev/test)
  if (corsObj.allowAll) {
    return withExposedHeaders({ credentials: true, origin: true });
  }

  // Build origin list from the shared URL resolution (appUrl auto-derived from baseUrl,
  // localhost defaults for local/ci/e2e), then allowedOrigins.
  const { appUrl, baseUrl } = resolveServerUrls({
    appUrl: options?.appUrl,
    baseUrl: options?.baseUrl,
    deriveAppUrl: corsObj.deriveAppUrl,
    env: options?.env,
  });

  // Normalize to origins before deduplicating: a browser's `Origin` header is always a bare
  // scheme://host[:port] triple, so a configured `https://api.example.com/` (trailing slash —
  // common in env-var-sourced URLs) could never match, and would defeat the Set below.
  // Values we cannot normalize are passed through verbatim rather than dropped.
  const origins: string[] = [];
  for (const url of [appUrl, baseUrl]) {
    if (url) origins.push(toHttpOrigin(url) ?? url);
  }
  if (corsObj.allowedOrigins?.length) {
    origins.push(...corsObj.allowedOrigins);
  }

  const uniqueOrigins = [...new Set(origins)];

  if (uniqueOrigins.length > 0) {
    return withExposedHeaders({ credentials: true, origin: uniqueOrigins });
  }

  // No origins resolvable → return empty (secure default — no open CORS with credentials)
  return {};
}

/**
 * The app URL as every mail-link builder in this package must resolve it.
 *
 * ── Why this exists rather than four inline reads ──────────────────────────────
 * Two classes build a password-reset link — `CoreUserService.buildPasswordResetLink()` for the
 * legacy flow and `CoreBetterAuthEmailVerificationService.buildPasswordResetUrl()` for IAM — and a
 * third builds the verification link. They are near-identical by construction and were maintained
 * by hand, which is exactly how they drifted: one was fixed to resolve through `resolveServerUrls`
 * while the others kept reading `appUrl` straight off the configuration.
 *
 * A raw read is wrong in three situations that all look fine locally:
 *
 * - `local` / `ci` / `e2e` do not set `appUrl` — their localhost default lives inside
 *   `resolveServerUrls`, so a raw read yields nothing and the builder falls back or returns null.
 * - A host-split `baseUrl` such as `https://api.crm.localhost` (what `lt dev up` serves) carries
 *   the app origin one label away; a raw read cannot see it.
 * - `cors.deriveAppUrl: false` is how a deployment states that the apex domain is NOT its own —
 *   the documented case being a third-party-hosted marketing site. Deriving anyway puts a
 *   password-reset token into that origin's access log.
 *
 * The third point is why this is a shared function rather than a convention: it is a security
 * decision, and a security decision repeated by hand in three places is one that will eventually
 * be made differently in one of them.
 *
 * @param configService - anything exposing the frozen-config reader
 * @returns the resolved app URL, or `undefined` when nothing can be resolved — never a guess
 */
export function resolveAppUrlFromConfig(configService: {
  getFastButReadOnly<T = any>(key: string, defaultValue?: any): T;
}): string | undefined {
  return resolveServerUrls({
    appUrl: configService.getFastButReadOnly<string>('appUrl'),
    baseUrl: configService.getFastButReadOnly<string>('baseUrl'),
    deriveAppUrl: configService.getFastButReadOnly<boolean>('cors.deriveAppUrl'),
    env: configService.getFastButReadOnly<string>('env'),
  }).appUrl;
}
