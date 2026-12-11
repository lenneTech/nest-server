import { createLogger } from '@better-auth/core/env';

import { classifyDatabaseOutage } from '../../common/helpers/database-outage.helper';
import { RequestContext } from '../../common/services/request-context.service';

/** Per request: the database outage Better-Auth reported while it handled the request */
const outages = new WeakMap<object, unknown>();

/** The current request's context */
function currentRequestKey(): object | undefined {
  const context = RequestContext.get();
  return context && typeof context === 'object' ? context : undefined;
}

/**
 * Notes a database outage among the arguments of a Better-Auth error log line (11.47.0).
 *
 * A route Better-Auth serves itself (`/request-password-reset`, `/verify-email`, a social callback, …) catches the
 * database error inside its own handler and answers 500; the error itself never reaches nest-server, only Better-Auth's
 * logger sees it ("INTERNAL_SERVER_ERROR", error). Noted here per request, `takeBetterAuthDatabaseOutage()` lets the
 * forwarding answer 503 instead (`CoreBetterAuthService.sendBetterAuthResponse()`).
 */
export function noteBetterAuthDatabaseOutage(args: readonly unknown[]): void {
  const key = currentRequestKey();
  if (!key || outages.has(key)) {
    return;
  }
  const outage = args.find((arg) => classifyDatabaseOutage(arg));
  if (outage) {
    outages.set(key, outage);
  }
}

/** The database outage noted for the current request, once */
export function takeBetterAuthDatabaseOutage(): unknown {
  const key = currentRequestKey();
  if (!key) {
    return undefined;
  }
  const outage = outages.get(key);
  outages.delete(key);
  return outage;
}

type BetterAuthLogLevel = 'debug' | 'error' | 'info' | 'success' | 'warn';

/** The `logger` option of Better-Auth, as far as this module reads it */
export interface IBetterAuthLoggerOptions {
  [key: string]: unknown;
  disableColors?: boolean;
  disabled?: boolean;
  level?: Exclude<BetterAuthLogLevel, 'success'>;
  log?: (level: Exclude<BetterAuthLogLevel, 'success'>, message: string, ...args: any[]) => void;
}

/**
 * Better-Auth's `logger` option with the outage note in front (11.47.0): every error line passes
 * `noteBetterAuthDatabaseOutage()` first, and is then written exactly as before — by the project's own `log` function
 * when it set one, otherwise by Better-Auth's console logger with the project's level and colour settings.
 */
export function withBetterAuthOutageNote(logger: IBetterAuthLoggerOptions | undefined): IBetterAuthLoggerOptions {
  const projectLog = typeof logger?.log === 'function' ? logger.log : undefined;
  // Better-Auth's own console output, as it prints it when no `log` function is given
  const consoleLogger = projectLog ? undefined : createLogger({ ...logger, log: undefined });
  return {
    ...logger,
    log: (level, message, ...args) => {
      if (level === 'error') {
        noteBetterAuthDatabaseOutage(args);
      }
      if (projectLog) {
        projectLog(level, message, ...args);
      } else {
        consoleLogger?.[level](message, ...args);
      }
    },
  };
}

/**
 * Whether a request is the IAM sign-out, `POST <basePath>/sign-out` (11.47.0).
 *
 * The one route on which the authentication path does NOT turn a database outage into 503: only the server can clear
 * the httpOnly session cookie, so a 503 there left the browser signed in, and the next person at a shared device was
 * signed in as its owner once the database was back. The request goes on anonymous instead, and
 * `CoreBetterAuthController.signOut()` clears the cookies and answers success; the session ends at its expiry. Compared
 * on the path the router resolves (dot segments removed, trailing slashes and case ignored), which may carry a global
 * prefix or URI version before the base path (`/api/iam/sign-out`) — a spelling this misses keeps the 503 and never
 * widens anything.
 */
export function isIamSignOutRequest(req: unknown, basePath: string | undefined): boolean {
  const request = req as undefined | { method?: unknown; originalUrl?: unknown; url?: unknown };
  if (!request || typeof request !== 'object' || !basePath || String(request.method ?? '').toUpperCase() !== 'POST') {
    return false;
  }
  const url = typeof request.originalUrl === 'string' ? request.originalUrl : request.url;
  let path: string;
  try {
    path = new URL(typeof url === 'string' ? url : '', 'http://canonical.invalid').pathname;
  } catch {
    return false;
  }
  const base = withoutTrailingSlashes(basePath);
  const target = `${base.startsWith('/') ? '' : '/'}${base}/sign-out`.toLowerCase();
  // The middleware runs below a global prefix or URI version and sees `/api/iam/sign-out`: the path ends in the target,
  // and the target's leading slash keeps the match on a segment boundary (`/xiam/sign-out` is no sign-out)
  return withoutTrailingSlashes(path).toLowerCase().endsWith(target);
}

/**
 * `value` without its trailing slashes — a loop, not `/\/+$/`: the path comes from an unauthenticated request, and the
 * regex backtracks once per slash of a run that does not end the string, quadratic in its length (16,000 slashes blocked
 * the event loop for about 0.7 s, 11.47.0).
 */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end--;
  }
  return value.slice(0, end);
}
