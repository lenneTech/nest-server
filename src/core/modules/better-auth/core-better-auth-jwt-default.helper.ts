import { isCookiesEnabled } from '../../common/helpers/cookies.helper.js';

import type { IBetterAuth, ICookiesConfig } from '../../common/interfaces/server-options.interface.js';

/**
 * Whether Better-Auth's JWT plugin is on (12.16.0). One rule for the plugin registration (`buildPlugins()`),
 * `CoreBetterAuthService.isJwtEnabled()` and what `GET /iam/features` reports, so they cannot disagree.
 *
 * - `jwt: false` / `{ enabled: false }` → off; `jwt: true` / an object without `enabled: false` → on (as before).
 * - Unset → on only while cookies are off. With cookies (the default) the browser authenticates with the httpOnly
 *   session cookie and needs no JWT; the plugin would let any script running in the page mint a portable bearer token
 *   through `GET /iam/token` with that cookie — exactly what the httpOnly cookie keeps out of a script's reach. Without
 *   cookies (`cookies: false`) the lt web clients authenticate with the JWT, so it stays on.
 *
 * Before 12.16.0 an unset `jwt` was always on. A project whose clients send Better-Auth JWTs while cookies are on
 * (a native app, a client on another site) sets `jwt: true`; the middleware names that case once at runtime.
 * A value that is neither boolean nor object (a string from `NEST_SERVER_CONFIG`) counts as unset.
 */
export function isBetterAuthJwtEnabled(
  jwt: IBetterAuth['jwt'] | unknown,
  cookies: boolean | ICookiesConfig | undefined,
): boolean {
  if (jwt === false) {
    return false;
  }
  if (jwt === true) {
    return true;
  }
  if (typeof jwt === 'object' && jwt !== null) {
    return (jwt as { enabled?: unknown }).enabled !== false;
  }
  return !isCookiesEnabled(cookies);
}

/** Whether this process already named a JWT that arrived while the plugin is off */
let reportedJwtWhileOff = false;

/**
 * Names, once per process, a request that sent a Better-Auth JWT while the JWT plugin is off (12.16.0). Off became the
 * default while cookies are on, and a client that relied on the old default (a native app, a frontend on another site)
 * is then served as anonymous; this line is how its operator finds out. A token without a `kid` in its header is no
 * Better-Auth JWT and is not reported.
 */
export function reportJwtWhileOff(token: string, warn: (message: string) => void): void {
  if (reportedJwtWhileOff) {
    return;
  }
  try {
    const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf-8'));
    if (!header || typeof header.kid !== 'string') {
      return;
    }
  } catch {
    return;
  }
  reportedJwtWhileOff = true;
  warn(
    'A request sent a Better-Auth JWT, but the JWT plugin is off — since 12.16.0 the default while cookies are on. ' +
      'The JWT is not accepted. Set betterAuth.jwt: true when clients authenticate with JWTs (a native app, a ' +
      'frontend on another site). Reported once per process.',
  );
}

/** For tests: report the next JWT again */
export function resetJwtWhileOffReport(): void {
  reportedJwtWhileOff = false;
}
