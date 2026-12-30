/**
 * Logging helper functions for safe logging of sensitive data.
 *
 * These functions help mask sensitive information in logs to comply with
 * security best practices and GDPR requirements.
 *
 * @example
 * ```typescript
 * import { maskToken, maskEmail, maskSensitive } from './logging.helper';
 *
 * // Instead of: logger.debug(`Token: ${token}`)
 * logger.debug(`Token: ${maskToken(token)}`);
 *
 * // Instead of: logger.debug(`User: ${user.email}`)
 * logger.debug(`User: ${maskEmail(user.email)}`);
 * ```
 */

/**
 * Checks if the current environment is production.
 * Use this to conditionally skip verbose debug logging in production.
 *
 * @returns true if NODE_ENV is 'production'
 */
export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Masks a cookie header for safe logging.
 * Removes all cookie values, keeping only cookie names.
 *
 * @param cookieHeader - The cookie header string
 * @returns Masked cookie header showing only cookie names
 *
 * @example
 * maskCookieHeader('session=abc123; token=xyz789') // 'session=***; token=***'
 */
export function maskCookieHeader(cookieHeader: null | string | undefined): string {
  if (!cookieHeader) {
    return 'none';
  }
  // Replace cookie values with ***
  return cookieHeader.replace(/=([^;]*)/g, '=***');
}

/**
 * Masks an email address for safe logging.
 * Shows only the first 2 characters of the local part and the domain.
 *
 * @param email - The email to mask
 * @returns Masked email or 'none' if not provided
 *
 * @example
 * maskEmail('john.doe@example.com') // 'jo***@example.com'
 * maskEmail(null) // 'none'
 */
export function maskEmail(email: null | string | undefined): string {
  if (!email) {
    return 'none';
  }
  // Several recipients in one string (`a@x.test, b@y.test`): each is masked, not only the first
  const parts = email.split(/[,;\s]+/).filter(Boolean);
  if (parts.length > 1) {
    return parts.map(maskEmail).join(', ');
  }
  const atIndex = email.indexOf('@');
  if (atIndex <= 0) {
    return '***';
  }
  const localPart = email.substring(0, atIndex);
  const domain = email.substring(email.lastIndexOf('@'));
  const visibleChars = Math.min(2, localPart.length);
  return `${localPart.substring(0, visibleChars)}***${domain}`;
}

/** An e-mail address inside free text: a quoted or plain local part, `@` (or `%40` in a URL), a domain with a TLD. */
const EMAIL_IN_TEXT =
  /(?:"[^"\r\n]{1,64}"|[\p{L}\p{N}_][\p{L}\p{N}_.!#$%&'*+?^~-]{0,63})(?:@|%40)(?:[\p{L}\p{N}-]{1,63}\.){1,8}(?:xn--[a-z0-9-]{1,59}|\p{L}{2,63})/giu;

/**
 * Masks every e-mail address in a free-form text, as {@link maskEmail} masks a single one.
 *
 * A version (`express@5.1.0`) is no address: the last label of the domain must consist of letters.
 *
 * @example
 * maskEmailsInText('550 <john.doe@example.com> unknown') // '550 <jo***@example.com> unknown'
 */
export function maskEmailsInText(text: string): string {
  return text
    ? text.replace(EMAIL_IN_TEXT, (match) =>
        match.startsWith('"') ? `***${match.slice(match.lastIndexOf('"') + 1)}` : maskEmail(match.replace(/%40/i, '@')),
      )
    : text;
}

/**
 * The nodemailer codes of an error that may quote an address or a server's answer. Left out are those whose message
 * names the cause and no recipient (`ECONFIG`, `ENOAUTH`, `EPROXY`, attachment access) and system codes such as `ENOENT`.
 */
const MAIL_TRANSPORT_CODES = new Set([
  'EAUTH',
  'ECONNECTION',
  'EDNS',
  'EENVELOPE',
  'EMAXLIMIT',
  'EMAXRECIPIENTS',
  'EMESSAGE',
  'EOAUTH2',
  'EPROTOCOL',
  'EREQUIRETLS',
  'ESENDMAIL',
  'ESES',
  'ESOCKET',
  'ESTREAM',
  'ETIMEDOUT',
  'ETLS',
]);

/** What a failed mail send may say outside the send itself — see {@link describeSendError}. */
interface SendErrorCodes {
  code?: string;
  responseCode?: number;
  statusCode?: number;
}

/** The codes of an error a mail server, nodemailer or Brevo reported; `undefined` for any other error. */
function sendErrorCodes(error: unknown): SendErrorCodes | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const source = error as { body?: { code?: unknown }; code?: unknown; responseCode?: unknown; statusCode?: unknown };
  const responseCode = typeof source.responseCode === 'number' ? source.responseCode : undefined;
  const statusCode = typeof source.statusCode === 'number' ? source.statusCode : undefined;
  // Brevo names the reason in the body (`invalid_parameter`). Only an identifier is taken, never a text.
  const code = [source.code, source.body?.code].find(
    (value): value is string => typeof value === 'string' && /^[a-z][a-z0-9_]{1,39}$/i.test(value),
  );
  if (responseCode === undefined && statusCode === undefined && !(code && MAIL_TRANSPORT_CODES.has(code))) {
    return undefined;
  }
  return {
    ...(code ? { code } : {}),
    ...(responseCode === undefined ? {} : { responseCode }),
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}

/**
 * Describes a failed mail send for a log line or a stored error, without the recipient.
 *
 * A mail server and Brevo quote the recipient in their answer (`550 5.1.1 <john@example.com>: user unknown`), and
 * nodemailer puts that answer into the error message, so logging the message writes the full address next to the
 * masked one. Of such an error only the codes are named. An error that happened while the connection was being set up
 * (`command: 'CONN'`, no answer of a server yet), a refused sender and any other error — a broken template — keep their
 * message, with every address in it masked. Never the stack: its first line repeats the message.
 *
 * @example
 * describeSendError(smtpError) // 'code EENVELOPE, responseCode 550'
 */
export function describeSendError(error: unknown): string {
  if (error instanceof MailSendError) {
    return error.message;
  }
  const codes = sendErrorCodes(error);
  const message = maskEmailsInText(error instanceof Error ? error.message : String(error));
  if (!codes) {
    return message;
  }
  const named = Object.entries(codes)
    .map(([name, value]) => `${name} ${value}`)
    .join(', ');
  // The sender is the project's own configuration, and only the message says that it is the one refused
  const namesNoRecipient = (error as { command?: unknown }).command === 'CONN' || message.startsWith('Invalid sender ');
  return namesNoRecipient && codes.responseCode === undefined ? `${named}: ${message}` : named;
}

/**
 * What a failed mail send hands on to its caller: a {@link MailSendError} for an error of the mail server, nodemailer or
 * Brevo and for one whose message names an address; every other error (a missing template, an `HttpException` a project
 * throws) as it is, so its type still decides the response.
 */
export function toSendError(error: unknown): unknown {
  if (error instanceof MailSendError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return sendErrorCodes(error) || maskEmailsInText(message) !== message ? new MailSendError(error) : error;
}

/**
 * A failed mail send without its recipient: {@link describeSendError} as message, plus the codes a caller may decide by.
 * It carries neither the original message nor the original error as `cause`, because whoever logs it
 * further up (a framework's exception handler, the Hub) would print the recipient after all.
 */
export class MailSendError extends Error {
  readonly code?: string;
  readonly responseCode?: number;
  readonly statusCode?: number;

  constructor(error: unknown) {
    super(`Mail could not be sent (${describeSendError(error)})`);
    this.name = 'MailSendError';
    Object.assign(this, sendErrorCodes(error));
  }
}

/**
 * Masks an ObjectId or ID string for safe logging.
 *
 * @param id - The ID to mask
 * @returns Masked ID or 'none' if not provided
 *
 * @example
 * maskId('507f1f77bcf86cd799439011') // '507f***9011'
 */
export function maskId(id: null | string | undefined): string {
  return maskSensitive(id, 4, 4);
}

/**
 * Masks sensitive string data for safe logging.
 * Generic function for any sensitive string.
 *
 * @param value - The value to mask
 * @param visibleStart - Number of characters to show at start (default: 4)
 * @param visibleEnd - Number of characters to show at end (default: 0)
 * @returns Masked value or 'none' if not provided
 *
 * @example
 * maskSensitive('secretpassword123') // 'secr***'
 * maskSensitive('secretpassword123', 2, 2) // 'se***23'
 */
export function maskSensitive(
  value: null | string | undefined,
  visibleStart: number = 4,
  visibleEnd: number = 0,
): string {
  if (!value) {
    return 'none';
  }
  const minLength = visibleStart + visibleEnd + 3; // At least 3 chars for '***'
  if (value.length <= minLength) {
    return '***';
  }
  const start = value.substring(0, visibleStart);
  const end = visibleEnd > 0 ? value.substring(value.length - visibleEnd) : '';
  return `${start}***${end}`;
}

/**
 * Masks a token for safe logging.
 * Shows only the first 4 and last 4 characters.
 *
 * @param token - The token to mask
 * @returns Masked token or 'none' if not provided
 *
 * @example
 * maskToken('abc123xyz789') // 'abc1...9'
 * maskToken(null) // 'none'
 */
export function maskToken(token: null | string | undefined): string {
  if (!token) {
    return 'none';
  }
  if (token.length <= 8) {
    return '***';
  }
  return `${token.substring(0, 4)}...${token.substring(token.length - 4)}`;
}

/**
 * Redacts secrets from a free-form log line.
 *
 * Composes the individual maskers above into a single regex-based pass for text where the sensitive
 * value is not at a known position (log messages, error strings). Applied by the Hub log collector
 * before truncation, so a truncation cut can never leak the prefix of a secret.
 *
 * Covers: JWTs anywhere in the line, `Authorization: Bearer …`, common `key=value` secrets
 * (password/token/secret/apiKey/client_secret/refresh_token/…), cookie headers, the credentials of a
 * connection URL and e-mail addresses.
 *
 * @param text - The log line to redact
 * @returns The line with secret values replaced by masked placeholders
 *
 * @example
 * redactSensitiveText('password=hunter2') // 'password=***'
 */
export function redactSensitiveText(text: string): string {
  if (!text) {
    return text;
  }
  return maskEmailsInText(
    text
      // credentials of a connection URL (`mongodb://user:password@host`) — before the addresses, which would read
      // `password@host` as one and keep its first characters
      .replace(/(\b[a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/@:]{0,256}:[^\s/@]{1,512}@/gi, '$1***@')
      // JWTs anywhere in the line. Tried once per run of token characters, and only when two further parts follow:
      // starting at every `eyJ` took 135 ms for 16 KB of them, which a request path can carry
      .replace(
        /(?<![\w-])(?=[\w-]+\.[\w-]{6,}\.[\w-]{4,})([\w-]*?)(eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{4,})/g,
        (_m, before, jwt) => `${before}${maskToken(jwt)}`,
      )
      // reset/verification/invite tokens carried as a URL PATH segment (e.g. /verify/<token>,
      // /reset/<token>) — these have no `key=value`, so the query-style rule below misses them.
      //
      // The COMPOUND spellings must come first and must be listed at all: Better-Auth emits
      // `/reset-password/<token>`, and a bare `reset` alternative does not match it (`reset` is
      // followed by `-password`, not `/`). That gap let a full account-takeover URL through
      // `HubLogBufferService` into the ADMIN-readable Hub log panel verbatim, while the
      // verification token — which travels as `?token=` and is caught by the rule below — was
      // correctly masked. Order matters: alternation is first-match, so `reset-password` has to
      // precede `reset`.
      .replace(
        /(\/(?:request-password-reset|reset-password|forget-password|forgot-password|set-password|change-email|magic-?link|verify|reset|confirm|activate|invite)\/)([A-Za-z0-9._~-]{16,})/gi,
        (_m, prefix, token) => `${prefix}${maskToken(token)}`,
      )
      // tenant API tokens (`<prefix>_<24 hex>_<64 hex>`) and their signed assertions
      // (`<prefix>s_<payload>.<43-char HMAC>`) anywhere in the line — they are long-lived bearer
      // credentials, and a line that quotes one outside an Authorization header would pass the rule below
      .replace(/\b[a-z][a-z0-9]{1,15}_[0-9a-f]{24}_[0-9a-f]{64}\b/g, (match) => maskToken(match))
      .replace(/\b[a-z][a-z0-9]{1,15}s_[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, (match) =>
        maskToken(match),
      )
      // authorization: Bearer xyz / Authorization=xyz
      .replace(
        /(authorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?([^\s"',;]+)/gi,
        (_m, prefix, value) => `${prefix}${maskToken(value)}`,
      )
      // cookie headers (mask every value, keep names)
      .replace(
        /((?:^|[\s,;])cookie["']?\s*[:=]\s*)([^\n]+)/gi,
        (_m, prefix, value) => `${prefix}${maskCookieHeader(value)}`,
      )
      // key/value secrets: password=..., token: "...", apiKey=..., secret=..., client_secret=..., refresh_token=...
      .replace(
        /((?:password|passwd|pwd|token|secret|api[-_]?key|client[-_]?secret|refresh[-_]?token|access[-_]?token|private[-_]?key)["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
        (_m, prefix, value) => `${prefix}${maskSensitive(value)}`,
      ),
  );
}
