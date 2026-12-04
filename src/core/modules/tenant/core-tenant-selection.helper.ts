/**
 * The tenant SELECTION cookie (`multiTenancy.selectionCookie`, 12.13.0).
 *
 * WHY IT EXISTS: the tenant header is how an app names the tenant a request is for, and a browser
 * cannot send it everywhere — `<img src>`, a download link and a plain form post carry cookies only.
 * The app's own tenant cookie (nuxt-extensions: `lt-tenant`) lives on the APP's host and never
 * reaches a separate API host. So the API remembers the selection itself, on its own host, from the
 * last request whose header it validated, and the routes that need it (`@ResolveTenantSelection()`)
 * read it back.
 *
 * WHAT IT IS NOT: a right. The value is a tenant id the caller chose; the tenant guard checks an
 * active membership for it on every request, exactly as for the header, and ignores (and clears) one
 * the caller no longer belongs to.
 *
 * DELIBERATELY A LEAF next to the guard: it reads configuration through arguments and imports only
 * the cookie defaults helper, so the guard and tests share one definition of name and attributes.
 */
import { Logger } from '@nestjs/common';

import { getDefaultAuthCookieOptions } from '../../common/helpers/cookies.helper.js';
import type { IMultiTenancy } from '../../common/interfaces/server-options.interface.js';

/** Base name of the selection cookie. Not `lt-tenant`: that is nuxt-extensions' app cookie. */
export const DEFAULT_TENANT_SELECTION_COOKIE = 'lt-tenant-id';

/** Letters, digits, `-`, `_`; never a reserved `__` prefix (the framework adds `__Host-` itself). */
const COOKIE_NAME_PATTERN = /^(?!__)[A-Za-z0-9_-]{1,64}$/;

const logger = new Logger('TenantSelectionCookie');
let warnedInvalidName = false;

/** The cookie as the guard writes and reads it. */
export interface ResolvedTenantSelectionCookie {
  /** Full cookie name, `__Host-` included where the cookie is `Secure`. */
  name: string;
  secure: boolean;
}

/**
 * The selection cookie of this configuration, or `undefined` when it is off.
 *
 * Boolean shorthand: `true` / `{}` on, `{ enabled: false }` / `false` / absent off. A value that is
 * neither boolean nor object counts as not set, so a stray string cannot switch it on.
 *
 * `Secure` follows the auth cookies (`getDefaultAuthCookieOptions()`: an `https://` `baseUrl`, or a
 * production-like environment), and a `Secure` cookie gets the `__Host-` prefix: the browser then
 * refuses it from any other host and with a `Domain`, so a sibling subdomain cannot plant a selection.
 */
export function resolveTenantSelectionCookie(options: {
  baseUrl?: string;
  env?: string;
  multiTenancy?: IMultiTenancy | null;
}): ResolvedTenantSelectionCookie | undefined {
  const multiTenancy = options.multiTenancy;
  if (!multiTenancy || multiTenancy.enabled === false) {
    return undefined;
  }
  const raw = multiTenancy.selectionCookie as unknown;
  if (raw !== true && (raw === null || typeof raw !== 'object')) {
    return undefined;
  }
  const settings = raw === true ? {} : (raw as { enabled?: unknown; name?: unknown });
  if (settings.enabled === false) {
    return undefined;
  }

  let base = DEFAULT_TENANT_SELECTION_COOKIE;
  if (settings.name !== undefined) {
    if (typeof settings.name === 'string' && COOKIE_NAME_PATTERN.test(settings.name)) {
      base = settings.name;
    } else if (!warnedInvalidName) {
      warnedInvalidName = true;
      logger.warn(
        `multiTenancy.selectionCookie.name is not a valid cookie name (letters, digits, "-", "_", no "__" prefix); using "${DEFAULT_TENANT_SELECTION_COOKIE}"`,
      );
    }
  }

  const { secure } = getDefaultAuthCookieOptions(options.env, options.baseUrl);
  return { name: secure ? `__Host-${base}` : base, secure };
}

/**
 * The value of one cookie from a raw `Cookie` header, or `undefined`.
 *
 * Read from the header rather than `req.cookies`: cookie-parser is loaded only with `cookies`
 * enabled, and it turns a `j:` value into an object. A value that does not decode is ignored.
 */
export function readCookieValue(cookieHeader: unknown, name: string): string | undefined {
  const header = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (typeof header !== 'string' || !header) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== name) {
      continue;
    }
    let value = part.slice(separator + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      return decodeURIComponent(value) || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Write the selection, or clear it with `null`. A response without Express's `cookie()` (a
 * WebSocket, an agent call) or with headers already sent is left alone.
 */
export function writeTenantSelectionCookie(
  response: any,
  cookie: ResolvedTenantSelectionCookie,
  tenantId: null | string,
): void {
  if (!response || typeof response.cookie !== 'function' || response.headersSent) {
    return;
  }
  const attributes = { httpOnly: true, path: '/', sameSite: 'lax' as const, secure: cookie.secure };
  if (tenantId === null) {
    response.clearCookie(cookie.name, attributes);
  } else {
    response.cookie(cookie.name, tenantId, attributes);
  }
}

/** Reset the once-per-process warning (tests). */
export function resetTenantSelectionCookieWarnings(): void {
  warnedInvalidName = false;
}
