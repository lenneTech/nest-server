import type { Request } from 'express';
import { decodeJwt } from 'jose';

/**
 * Facts about the request that carried a JWT, used to find the source of a rejected token. Never the token itself and
 * never the user it names.
 */
export interface JwtVerificationContext {
  method?: string;
  origin?: string;
  path?: string;
  userAgent?: string;
}

/** Why a JWT was rejected, for the cases worth a warning (an expired token is routine and stays at debug level). */
export type JwtRejectionKind = 'invalid signature' | 'issuer or audience mismatch' | 'unknown signing key';

const USER_AGENT_MAX_LENGTH = 120;
const CLAIM_MAX_LENGTH = 200;
const KID_MAX_LENGTH = 40;

/**
 * Whether a character can steer a terminal or a log viewer: C0 controls and DEL, the C1 controls (U+0080–U+009F, an
 * 8-bit CSI/OSC moves the cursor, erases lines or injects a hyperlink in xterm-like terminals), the line and paragraph
 * separators and the bidi controls (they reorder what an operator reads). Node hands header bytes 0x80–0x9F through as
 * these characters, and a JSON `\u009b` in a token header decodes to one.
 */
function isUnsafeLogCharacter(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** Token claims and request headers are client-controlled: no control characters (log injection), bounded length. */
function clean(value: unknown, maxLength: number): string {
  let result = '';
  for (const char of String(value)) {
    if (result.length >= maxLength) {
      break;
    }
    const code = char.codePointAt(0) ?? 0;
    result += isUnsafeLogCharacter(code) ? '?' : char;
  }
  return result.slice(0, maxLength);
}

function header(req: Request, name: string): string | undefined {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The context of a request: method, path without query string, origin and a shortened user agent. */
export function jwtVerificationContextFromRequest(req: Request | undefined): JwtVerificationContext | undefined {
  if (!req) {
    return undefined;
  }
  const url = req.originalUrl || req.url || '';
  return {
    method: req.method,
    origin: header(req, 'origin'),
    path: url.split('?')[0] || undefined,
    userAgent: header(req, 'user-agent')?.slice(0, USER_AGENT_MAX_LENGTH),
  };
}

function isoFromEpoch(seconds: unknown): string {
  return typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : '-';
}

/**
 * The warning line for a rejected JWT and the key it is throttled under (11.46.12).
 *
 * For an issuer or audience mismatch it names the expected and the received issuer and audience, when the token was
 * issued and when it expires, because those tell where a foreign token comes from. For a signature or key failure it
 * names the key id. It never contains the token, the subject or any other claim.
 *
 * The key never holds a value the caller can choose freely, or rotating it would write one warning per request: the
 * issuer is reported only for a token one of our keys signed, the key id of a signature failure is one of our stored
 * keys, and an unknown key id is the caller's invention, so that kind is throttled as a whole.
 */
export function describeRejectedJwt(
  kind: JwtRejectionKind,
  token: string,
  expected: string,
  context?: JwtVerificationContext,
  kid?: string,
): { key: string; message: string } {
  const parts = [`JWT rejected (${kind})`];
  let key: string;
  if (kind === 'issuer or audience mismatch') {
    let claims: Record<string, unknown> = {};
    try {
      claims = decodeJwt(token);
    } catch {
      // Undecodable payload: report what is known
    }
    const iss = claims.iss === undefined ? '-' : clean(claims.iss, CLAIM_MAX_LENGTH);
    const aud = Array.isArray(claims.aud) ? claims.aud.join(',') : (claims.aud ?? '-');
    const expired = typeof claims.exp === 'number' && claims.exp * 1000 < Date.now();
    parts.push(`expected "${expected}", got iss "${iss}", aud "${clean(aud, CLAIM_MAX_LENGTH)}"`);
    parts.push(`issued ${isoFromEpoch(claims.iat)}, expires ${isoFromEpoch(claims.exp)}${expired ? ' (expired)' : ''}`);
    key = `${kind}|${iss}`;
  } else {
    const safeKid = kid === undefined ? '-' : clean(kid, KID_MAX_LENGTH);
    parts.push(`kid "${safeKid}"`);
    key = kind === 'unknown signing key' ? kind : `${kind}|${safeKid}`;
  }
  if (context?.method || context?.path) {
    parts.push(`${clean(context.method ?? '?', 10)} ${clean(context.path ?? '?', CLAIM_MAX_LENGTH)}`);
  }
  if (context?.origin) {
    parts.push(`origin ${clean(context.origin, CLAIM_MAX_LENGTH)}`);
  }
  if (context?.userAgent) {
    parts.push(`ua "${clean(context.userAgent, USER_AGENT_MAX_LENGTH)}"`);
  }
  return { key, message: parts.join('; ') };
}

/**
 * Lets one warning per key through per window and counts the ones it holds back, so a client that sends the same bad
 * token with every request cannot flood the log. The map is capped: when it is full, entries whose window has passed
 * are dropped, and a key that still finds no room shares one overflow entry. A full map never resets the keys it holds,
 * so nobody can reopen the warning of a real issuer by filling the map with others.
 */
export class JwtRejectionThrottle {
  private static readonly OVERFLOW_KEY = '*';
  private readonly seen = new Map<string, { lastAt: number; suppressed: number }>();

  constructor(
    private readonly windowMs = 60 * 60 * 1000,
    private readonly maxKeys = 500,
  ) {}

  /**
   * @returns the number of occurrences held back since the last warning for this key, or `null` when this one is
   * held back as well
   */
  take(key: string): null | number {
    const now = Date.now();
    if (!this.seen.has(key) && this.seen.size >= this.maxKeys) {
      for (const [seenKey, seenEntry] of this.seen) {
        if (now - seenEntry.lastAt >= this.windowMs) {
          this.seen.delete(seenKey);
        }
      }
      if (this.seen.size >= this.maxKeys) {
        key = JwtRejectionThrottle.OVERFLOW_KEY;
      }
    }
    const entry = this.seen.get(key);
    if (entry && now - entry.lastAt < this.windowMs) {
      entry.suppressed += 1;
      return null;
    }
    this.seen.set(key, { lastAt: now, suppressed: 0 });
    return entry?.suppressed ?? 0;
  }
}
