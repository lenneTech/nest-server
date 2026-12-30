import { Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { ExternalExceptionFilter } from '@nestjs/core/exceptions/external-exception-filter';

import { redactSensitiveText } from './logging.helper.js';
import { REDACTED_VALUE, redactSecrets } from './redact-secrets.helper.js';

/**
 * Errors without credentials and personal data for the log (12.25.0, `security.maskErrorLogs`).
 *
 * A database error quotes what was written (`dup key: { email: "john@example.com" }`), an HTTP client's error carries
 * the request with its `Authorization` header, a failed connection names its URL with the password. Nest logs an error
 * nobody handled as it is, so all of that reached the log and every system that collects it.
 */

/** Longest message or stack that is logged: masking stays cheap for an error that quotes a whole document */
const MAX_TEXT_LENGTH = 16_384;
/** How many levels of `cause` / `errors` are followed */
const MAX_DEPTH = 5;
const MAX_NESTED_ERRORS = 20;

/** Properties holding what was sent or stored, whatever their type; the names of index, table and column stay */
const DATA_PROPERTIES = new Set([
  'body',
  'data',
  'detail',
  'hint',
  'internalQuery',
  'input',
  'parameters',
  'params',
  'query',
  'reason',
  'sql',
  'sqlMessage',
  'stringValue',
  'value',
  'where',
]);

/**
 * Values quoted by databases and their drivers: what precedes a value, and the text behind it. Everything from the first
 * opening to the LAST closing text goes, because a value can contain the closing text itself. Searched in one pass each,
 * so a message made of openings stays cheap.
 */
const QUOTED_VALUES: readonly { close?: string; open: RegExp; value?: string }[] = [
  // MongoDB: E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "…" }
  { close: '}', open: /dup key: \{/, value: ` ${REDACTED_VALUE} ` },
  // Mongoose: Cast to ObjectId failed for value "…" (type string) at path "_id"
  { close: ' (type ', open: / failed for value /, value: `"${REDACTED_VALUE}"` },
  // Mongoose validators: Path `age` (7) is less than …, Path `email` is invalid (…), `…` is not a valid enum value …
  { close: ') is ', open: /Path `[^`\n]{1,200}` \(/ },
  { close: ')', open: /Path `[^`\n]{1,200}` is invalid \(/ },
  { close: '` is not a valid enum value', open: /(?:^|: )`/ },
  { close: '`', open: /Validator failed for path `[^`\n]{1,200}` with value `/ },
  // MySQL / MariaDB
  { close: "' for key ", open: /Duplicate entry '/ },
  { close: "'", open: /(?:Incorrect|Truncated incorrect) [^\n:]{1,60} value: '/ },
  // PostgreSQL
  { close: ') ', open: /Key \([^)\n]{1,300}\)=\(/ },
  { close: ')', open: /Failing row contains \(/ },
  { close: '"', open: /invalid input (?:syntax|value) for [^\n:]{1,100}: "/ },
  // Drizzle: Failed query: insert into …\nparams: …
  { open: /\nparams: / },
  { open: /-----BEGIN (?=[A-Z0-9 ]{0,40}PRIVATE KEY)/ },
];

const STACK_FRAME = /^\s+at .*(?::\d+:\d+\)?|\(<anonymous>\)|\(native\)|\(index \d+\))$/;

let enabled = true;

/** A message as the log may show it; unchanged while `security.maskErrorLogs` is `false` */
export function errorTextForLog(text: string): string {
  if (!enabled || !text) {
    return text;
  }
  const bounded = text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}… [truncated]` : text;
  return redactSensitiveText(QUOTED_VALUES.reduce(maskQuoted, bounded));
}

function maskQuoted(text: string, { close, open, value = REDACTED_VALUE }: (typeof QUOTED_VALUES)[number]): string {
  const match = open.exec(text);
  if (!match) {
    return text;
  }
  const start = match.index + match[0].length;
  const end = close === undefined ? text.length : text.lastIndexOf(close);
  return end < start ? text : `${text.slice(0, start)}${value}${text.slice(end)}`;
}

/**
 * The message of a Mongoose `ValidationError` / `ValidatorError` from path and kind of what failed. Its own text quotes
 * the values, and a project's message template (`{VALUE}`) may do so in any wording.
 */
function validationMessage(error: Error): string | undefined {
  const { errors, kind, path } = error as Error & { errors?: Record<string, any>; kind?: unknown; path?: unknown };
  if (error.name === 'ValidatorError' && typeof path === 'string') {
    return `Validation failed: ${path} (${String(kind)})`;
  }
  if (error.name !== 'ValidationError' || !errors || typeof errors !== 'object' || Array.isArray(errors)) {
    return undefined;
  }
  const failed = Object.entries(errors).slice(0, MAX_NESTED_ERRORS);
  return `Validation failed: ${failed.map(([key, item]) => `${key} (${String(item?.kind ?? item?.name)})`).join(', ')}`;
}

/**
 * The error to hand to a logger instead of `error`: name, stack frames, codes and the names of index, table and column,
 * without the values a message quotes and without attached data (`keyValue`, `parameters`, a request or response).
 * `cause` and the errors of an `AggregateError` are treated alike. An error with nothing to remove, and anything that is
 * no error, is returned as it is. The given error is never changed: filters and callers still decide by it.
 */
export function errorForLog<T>(error: T): T {
  return enabled && error instanceof Error ? (cleanError(error, 0) as T) : error;
}

function cleanError(error: Error, depth: number): Error {
  const message = errorTextForLog(validationMessage(error) ?? String(error.message ?? ''));
  const stack = typeof error.stack === 'string' ? cleanStack(error.stack, error.message, message) : undefined;
  let changed = message !== error.message || stack !== error.stack;

  const properties: Record<string, unknown> = {};
  for (const key of new Set([
    ...Object.keys(error),
    ...['cause', 'errors'].filter((name) => Object.hasOwn(error, name)),
  ])) {
    if (key === 'message' || key === 'name' || key === 'stack') {
      continue;
    }
    const value = (error as unknown as Record<string, unknown>)[key];
    const cleaned = cleanProperty(key, value, depth);
    changed ||= cleaned !== value;
    if (cleaned !== undefined) {
      properties[key] = cleaned;
    }
  }
  if (!changed) {
    return error;
  }

  const clean = new Error(message);
  for (const [key, value] of Object.entries({ name: error.name, stack })) {
    Object.defineProperty(clean, key, { configurable: true, enumerable: false, value, writable: true });
  }
  // `cause` and `errors` stay as invisible to a serializer as they were
  for (const [key, value] of Object.entries(properties)) {
    const enumerable = Object.prototype.propertyIsEnumerable.call(error, key);
    Object.defineProperty(clean, key, { configurable: true, enumerable, value, writable: true });
  }
  return clean;
}

/** The value a property may keep: the same one, a masked text, a cleaned error, or `undefined` to leave it out */
function cleanProperty(key: string, value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    return depth < MAX_DEPTH ? cleanError(value, depth + 1) : undefined;
  }
  if (key === 'errors' && Array.isArray(value)) {
    const errors = value.slice(0, MAX_NESTED_ERRORS).map((item) => cleanProperty('', item, depth));
    return errors.length === value.length && errors.every((item, index) => item === value[index]) ? value : errors;
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (DATA_PROPERTIES.has(key) || (typeof value !== 'string' && typeof value !== 'number')) {
    return undefined;
  }
  // The configuration masker knows the names of secrets (`apiKey`, `token`) and URLs
  const redacted = redactSecrets({ [key]: value })[key];
  return typeof redacted === 'string' ? errorTextForLog(redacted) : redacted;
}

/** Masks the message a stack repeats; its frames are paths and stay as they are */
function cleanStack(stack: string, message: string, cleanMessage: string): string {
  const lines = (message ? stack.replace(message, () => cleanMessage) : stack).split('\n');
  let end = lines.length;
  while (end > 0 && (STACK_FRAME.test(lines[end - 1]) || !lines[end - 1].trim())) {
    end--;
  }
  return [errorTextForLog(lines.slice(0, end).join('\n')), ...lines.slice(end)]
    .filter((part, i) => i || part)
    .join('\n');
}

/**
 * Lets Nest log errors nobody handled through {@link errorForLog}: `BaseExceptionFilter` (REST, and every project filter
 * extending it) and `ExternalExceptionFilter` (GraphQL). Only their log line changes; filters, the response and the
 * thrown error stay as they are. An exception filter of our own could not do that: Nest asks the filters of an imported
 * module before those of the application, so it would take errors away from a project's filters.
 *
 * Applies to the process, like the static loggers of the two classes. `CoreModule.forRoot()` calls it.
 *
 * @param active - `security.maskErrorLogs !== false`
 */
export function installErrorLogMasking(active: boolean): void {
  enabled = active;
  for (const filter of [BaseExceptionFilter, ExternalExceptionFilter]) {
    const logger = (filter as unknown as { logger?: Logger }).logger;
    if (logger && !Object.hasOwn(logger, 'error')) {
      logger.error = function (this: Logger, message: unknown, ...rest: unknown[]) {
        return Logger.prototype.error.call(this, errorForLog(message), ...rest);
      };
    }
  }
}
