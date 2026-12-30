import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';

import { abortSentResponse } from '../helpers/client-gone.helper.js';
import { errorForLog, errorTextForLog } from '../helpers/error-log.helper.js';
import { ConfigService } from '../services/config.service.js';

import type { HttpExceptionLogSetting, IHttpExceptionLogOptions } from '../interfaces/server-options.interface.js';
import type { GqlContextType } from '@nestjs/graphql';
import type { Request, Response } from 'express';

/**
 * Nest's logger rather than `console.debug` (12.0.0): the stack carries the filter as its context, honours the
 * application's log levels and JSON mode, and stays out of test output where those levels are narrowed. Module
 * level, not a class member, so a project subclass that declares its own `logger` keeps compiling.
 */
const exceptionLogger = new Logger('HttpExceptionLogFilter');

/** What the filter writes for one status class (see {@link IHttpExceptionLogOptions}) */
export type HttpExceptionLogMode = 'line' | 'stack' | false;

/** {@link IHttpExceptionLogOptions} resolved: every class with its mode */
export interface ResolvedHttpExceptionLogOptions {
  clientError: HttpExceptionLogMode;
  notFound: HttpExceptionLogMode;
  serverError: HttpExceptionLogMode;
}

/** The defaults: a 404 is not logged, any other 4xx is one line, a 5xx is the line plus its stack (DEV-4512) */
export const HTTP_EXCEPTION_LOG_DEFAULTS: Readonly<ResolvedHttpExceptionLogOptions> = Object.freeze({
  clientError: 'line',
  notFound: false,
  serverError: 'stack',
});

/** What `true` means per class: the class's own on-form */
const ON_FORM: Readonly<Record<keyof ResolvedHttpExceptionLogOptions, 'line' | 'stack'>> = Object.freeze({
  clientError: 'line',
  notFound: 'line',
  serverError: 'stack',
});

const CLASSES = Object.keys(ON_FORM) as (keyof ResolvedHttpExceptionLogOptions)[];

const METHOD_MAX_LENGTH = 10;
const PATH_MAX_LENGTH = 200;
const MESSAGE_MAX_LENGTH = 200;
const FIELD_MAX_LENGTH = 100;

/**
 * A path segment this long that looks like a token (a digit or an uppercase letter in it) is masked: tokens travel in
 * paths such as `/reset-password/<token>`. Route names (`dashboard-statistics`) and MongoDB ObjectIds stay readable.
 */
const MASKED_SEGMENT_MIN_LENGTH = 20;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const TOKEN_LIKE = /[0-9A-Z]/;

/** Nest's own 404 message ("Cannot GET /x?token=…") repeats the URL with its query string */
const NEST_ROUTE_NOT_FOUND = /^Cannot [A-Z]+ /;

let warnedInvalid = false;

/**
 * Resolves `logExceptions` to a mode per status class. `undefined`, `true` and `{}` give the defaults, `false` switches
 * every class off. In an object, each class takes `false`, `'line'`, `'stack'` or `true` (its on-form); a key left out
 * keeps its default, and so does an invalid value — with one warning, because a typo must neither silence server
 * errors nor flood the log.
 */
export function resolveHttpExceptionLogOptions(
  value: boolean | IHttpExceptionLogOptions | null | undefined,
): ResolvedHttpExceptionLogOptions {
  if (value === false) {
    return { clientError: false, notFound: false, serverError: false };
  }
  const resolved: ResolvedHttpExceptionLogOptions = { ...HTTP_EXCEPTION_LOG_DEFAULTS };
  if (value === undefined || value === null || value === true) {
    return resolved;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    warnInvalid(`logExceptions must be a boolean or an object, got ${typeof value}; using the defaults`);
    return resolved;
  }
  for (const key of CLASSES) {
    const setting: unknown = (value as Record<string, unknown>)[key];
    if (setting === undefined) {
      continue;
    }
    const mode = toMode(setting as HttpExceptionLogSetting, key);
    if (mode === undefined) {
      warnInvalid(`logExceptions.${key} must be true, false, 'line' or 'stack'; using '${resolved[key]}'`);
      continue;
    }
    resolved[key] = mode;
  }
  return resolved;
}

function toMode(
  setting: HttpExceptionLogSetting,
  key: keyof ResolvedHttpExceptionLogOptions,
): HttpExceptionLogMode | undefined {
  if (setting === true) {
    return ON_FORM[key];
  }
  if (setting === false || setting === 'line' || setting === 'stack') {
    return setting;
  }
  return undefined;
}

function warnInvalid(message: string): void {
  if (!warnedInvalid) {
    warnedInvalid = true;
    exceptionLogger.warn(message);
  }
}

function isTokenLike(segment: string): boolean {
  return segment.length >= MASKED_SEGMENT_MIN_LENGTH && !OBJECT_ID.test(segment) && TOKEN_LIKE.test(segment);
}

/**
 * Whether a character can steer a terminal or a log viewer: C0 controls and DEL, the C1 controls (an 8-bit CSI or OSC),
 * the line and paragraph separators and the bidi controls. The path and often the message come from the client.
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

/** No control characters (log injection), bounded length */
function clean(value: string, maxLength: number): string {
  let result = '';
  for (const char of value) {
    if (result.length >= maxLength) {
      break;
    }
    result += isUnsafeLogCharacter(char.codePointAt(0) ?? 0) ? '?' : char;
  }
  return result.slice(0, maxLength);
}

/** The path of a request without query string and fragment, token-like segments masked */
function safePath(url: string): string {
  const path = url.split('?')[0].split('#')[0];
  const masked = path
    .split('/')
    .map((segment) => (isTokenLike(segment) ? '***' : segment))
    .join('/');
  return clean(masked, PATH_MAX_LENGTH);
}

/**
 * Logs HTTP exceptions and answers REST requests with the exception's own fields.
 *
 * What is logged depends on the status class (`logExceptions`, see {@link resolveHttpExceptionLogOptions}): by default a
 * 404 nothing, any other 4xx one line — `HTTP <status> <method> <path>: <message>`, the GraphQL field after the path
 * — and a 5xx that line plus the stack. A rejected request is an answer, not a failure: before 12.15.2 every one wrote
 * its stack (about 20 lines), and a scanner probing 240 paths that do not exist wrote 5,400 lines in six hours
 * (DEV-4512). The line never contains the query string, the fragment or a token-like path segment, and control
 * characters are replaced. The response is the same in every mode.
 *
 * Constructed without options (`new HttpExceptionLogFilter()` in `main.ts`), the filter reads `logExceptions` from
 * the configuration on its first exception.
 */
@Catch(HttpException)
export class HttpExceptionLogFilter implements ExceptionFilter {
  private resolvedOptions?: ResolvedHttpExceptionLogOptions;

  /**
   * @param options What to log per status class; without them, `logExceptions` from the configuration. `@Optional()`
   *   because a filter registered through DI (`{ provide: APP_FILTER, useClass: HttpExceptionLogFilter }`) gets no
   *   options, and Nest would otherwise refuse to boot on an unresolvable constructor parameter.
   */
  constructor(@Optional() protected readonly options?: boolean | IHttpExceptionLogOptions) {}

  /**
   * Log exception
   */
  catch(exception: HttpException, host: ArgumentsHost) {
    // A log line must never stop the answer
    try {
      this.log(exception, host);
    } catch {
      // Nothing to do: the response below is what matters
    }

    // GraphQL
    const type = host.getType<GqlContextType>();
    if (type === 'graphql') {
      return exception;
    }

    // Any transport without an HTTP response of its own — an agent function call (`'ai'`) or an MCP call (`'mcp'`),
    // whose second argument is the CALL, not a response (nestjs-ai plan §1). Returning nothing hands the exception
    // back to the caller's handler, which tells the model or MCP client its message. Writing to `switchToHttp()`
    // there threw a TypeError instead, and the model read "Internal server error" for every 401 / 403 / 404.
    if (type !== 'http') {
      return undefined;
    }

    // REST
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    // Headers already left (a handler on `@Res()` that a timeout interceptor gave up on): no status or body can follow,
    // and writing them threw ERR_HTTP_HEADERS_SENT from inside this filter. Closed the way NestJS 12.7 closes it.
    if (res.headersSent) {
      abortSentResponse(res);
      return undefined;
    }
    const status = exception.getStatus();
    // The exception's own fields, minus what it carries for the log: `options` and the `cause` passed to it (an
    // internal error, a query, a connection string) must never reach the client. The shape the frontends read
    // (response, status, message, name) is unchanged.
    const body: Record<string, unknown> = { ...exception };
    delete body.options;
    delete body.cause;
    res.status(status).json(exception instanceof ServiceUnavailableException ? body.response : body);
  }

  /**
   * The modes per status class: the constructor's options, else `logExceptions` from the configuration
   */
  protected logOptions(): ResolvedHttpExceptionLogOptions {
    if (!this.resolvedOptions) {
      const configured = this.options !== undefined ? this.options : ConfigService.configFastButReadOnly?.logExceptions;
      this.resolvedOptions = resolveHttpExceptionLogOptions(configured);
    }
    return this.resolvedOptions;
  }

  /**
   * Writes nothing, the line, or the line and the stack, as the exception's status class is configured
   */
  protected log(exception: HttpException, host: ArgumentsHost): void {
    const status = exception.getStatus();
    const options = this.logOptions();
    const mode = status >= 500 ? options.serverError : status === 404 ? options.notFound : options.clientError;
    if (!mode) {
      return;
    }
    const line = this.logLine(exception, host);
    exceptionLogger.debug(mode === 'stack' && exception.stack ? `${line}\n${errorForLog(exception).stack}` : line);
  }

  /**
   * `HTTP <status> <method> <path>[ (<GraphQL field>)][: <message>]`, without query string, fragment, token-like path
   * segments or control characters
   */
  protected logLine(exception: HttpException, host: ArgumentsHost): string {
    const type = host.getType<GqlContextType>();
    let req: Request | undefined;
    let field = '';
    if (type === 'http') {
      // Optional call: a hand-built host (a test, a project's own adapter) may offer the response only
      req = host.switchToHttp().getRequest?.<Request>();
    } else if (type === 'graphql') {
      // The GraphQL context (third argument) carries the request; the info (fourth) names the field
      const [, , context, info] = host.getArgs?.() ?? [];
      req = context?.req;
      field = typeof info?.fieldName === 'string' ? ` (${clean(info.fieldName, FIELD_MAX_LENGTH)})` : '';
    }
    const message = NEST_ROUTE_NOT_FOUND.test(exception.message)
      ? ''
      : `: ${clean(errorTextForLog(exception.message), MESSAGE_MAX_LENGTH)}`;
    return `HTTP ${exception.getStatus()} ${req ? this.requestTarget(req) : '- -'}${field}${message}`;
  }

  /**
   * `<method> <path>` of a request as a log line may show it: without query string and fragment, token-like path
   * segments masked (`/iam/reset-password/***`), control characters replaced. Every line that names a request goes
   * through here — a reset or invitation token in the path is a credential.
   */
  protected requestTarget(req: Pick<Request, 'method' | 'originalUrl' | 'url'>): string {
    const method = req.method ? clean(req.method, METHOD_MAX_LENGTH) : '-';
    return `${method} ${safePath(req.originalUrl || req.url || '')}`;
  }
}
