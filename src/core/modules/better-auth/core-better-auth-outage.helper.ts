import { classifyDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { withoutTrailingSlashes } from '../../common/helpers/trailing-slash.helper.js';
import { RequestContext } from '../../common/services/request-context.service.js';

/** Per request: the database outage Better-Auth reported while it handled the request */
const outages = new WeakMap<object, unknown>();

/** The current request, or its context when the request is not part of it */
function currentRequestKey(): object | undefined {
  const request = RequestContext.getRequest();
  return request && typeof request === 'object' ? request : RequestContext.get();
}

/**
 * Notes a database outage among the arguments of a Better-Auth error log line (12.16.0).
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

/**
 * Whether a request is the IAM sign-out, `POST <basePath>/sign-out` (12.16.0).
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
