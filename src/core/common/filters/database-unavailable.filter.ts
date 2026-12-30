import { ArgumentsHost, Catch, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { GraphQLError } from 'graphql';

import { ErrorCode } from '../../modules/error-code/error-codes.js';
import { abortSentResponse } from '../helpers/client-gone.helper.js';
import { classifyDatabaseOutage, type DatabaseOutage } from '../helpers/database-outage.helper.js';
import { errorTextForLog } from '../helpers/error-log.helper.js';
import { HttpExceptionLogFilter } from './http-exception-log.filter.js';

import type { GqlContextType } from '@nestjs/graphql';
import type { Request, Response } from 'express';

/** Seconds a client waits before repeating a request a database outage refused */
export const DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** Methods without side effects: repeating them is safe whatever the outage did */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** At most one log line per cause within this window; the next one names how many it held back */
const LOG_WINDOW_MS = 10_000;

/**
 * What `@Catch()` matches for `DatabaseUnavailableFilter`: an error that means the database was briefly unreachable
 * (`classifyDatabaseOutage()`), never an `HttpException` (a status somebody chose stays). Nest selects a filter by
 * `instanceof`, and this class answers `instanceof` itself, so the filter claims exactly these errors and every other
 * error reaches the filters it reached before.
 */
export class DatabaseOutageError {
  static [Symbol.hasInstance](value: unknown): boolean {
    return !(value instanceof HttpException) && !!classifyDatabaseOutage(value);
  }
}

/**
 * Answers a request that failed because the database was briefly unreachable with 503 instead of 500 (12.16.0).
 *
 * A restarting database server, a MongoDB primary stepping down or a reset connection made every request fail with a
 * generic 500: clients could not tell a passing outage from a defect, and an alert on 500s fired for both. The filter
 * sees the error wherever it was thrown: in a route handler or resolver, a guard, a middleware.
 *
 * - The answer is `ServiceUnavailableException(ErrorCode.DATABASE_UNAVAILABLE)`, sent like `HttpExceptionLogFilter`
 *   sends it (whose subclass this is), so body and log line follow the same rules. GraphQL answers with a field error
 *   carrying `extensions.code: 'SERVICE_UNAVAILABLE'` and `extensions.status: 503`.
 * - `Retry-After` only when repeating is safe: a request without side effects (GET, HEAD, OPTIONS), or an operation
 *   that provably never reached the database (no server selected, connection refused, the server refused new work). A
 *   write whose connection broke while it ran may have happened, and inviting the client to repeat it could create a
 *   second record or send a second mail.
 * - Nothing about the database reaches the client (no host, no driver message). The server log keeps the cause, at most
 *   once per cause every ten seconds, with the number of requests held back since.
 *
 * Registered by `CoreModule` as `APP_FILTER` (`security.databaseUnavailableFilter: false` leaves it out). A project's
 * own catch-all filter registered through `app.useGlobalFilters()` is consulted first and keeps these errors.
 */
@Catch(DatabaseOutageError)
export class DatabaseUnavailableFilter extends HttpExceptionLogFilter {
  protected static readonly outageLogger = new Logger('DatabaseUnavailable');
  private static readonly reported = new Map<string, { held: number; since: number }>();

  override catch(exception: unknown, host: ArgumentsHost): any {
    const outage = classifyDatabaseOutage(exception) ?? { cause: 'unknown', sent: 'unknown' };
    const unavailable = new ServiceUnavailableException(ErrorCode.DATABASE_UNAVAILABLE, { cause: exception });
    const type = host.getType<GqlContextType>();
    if (type === 'graphql') {
      this.report(outage, exception, 'GraphQL');
      try {
        super.log(unavailable, host);
      } catch {
        // A log line must never stop the answer
      }
      // A code of its own: @nestjs/apollo maps a 503 HttpException to INTERNAL_SERVER_ERROR (it knows 400, 401, 403
      // and 422 only), and a client that tells errors apart by `extensions.code` could not see the outage
      return new GraphQLError(ErrorCode.DATABASE_UNAVAILABLE, {
        extensions: { code: 'SERVICE_UNAVAILABLE', status: 503 },
      });
    }
    if (type !== 'http') {
      // An agent function or MCP call ('ai' / 'mcp'): thrown, the package tells the model or client the 503's message.
      // Returning nothing would hand back the driver's error, whose message can name the database host.
      this.report(outage, exception, String(type));
      throw unavailable;
    }
    const request = host.switchToHttp().getRequest<Request>();
    const response = host.switchToHttp().getResponse<Response>();
    // Masked like every other request line: a reset or invitation link carries its token in the path
    this.report(outage, exception, request ? this.requestTarget(request) : '- -');
    if (response?.headersSent) {
      // A streamed answer that broke halfway: nothing can be said any more. Destroyed, not ended, so the client sees
      // the connection end rather than a shorter body passed off as complete
      abortSentResponse(response);
      return undefined;
    }
    if (this.retrySafe(outage, request)) {
      response?.setHeader?.('Retry-After', String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    }
    return super.catch(unavailable, host);
  }

  /** Whether the client may repeat the request (see the class description) */
  protected retrySafe(outage: DatabaseOutage, request: Request | undefined): boolean {
    return outage.sent === 'no' || SAFE_METHODS.has(String(request?.method ?? '').toUpperCase());
  }

  /** The cause in the log, at most once per cause and window, with the number held back since */
  protected report(outage: DatabaseOutage, exception: unknown, where: string): void {
    const now = Date.now();
    const entry = DatabaseUnavailableFilter.reported.get(outage.cause);
    if (entry && now - entry.since < LOG_WINDOW_MS) {
      entry.held++;
      return;
    }
    const held = entry?.held ? ` (${entry.held} more since the last report)` : '';
    DatabaseUnavailableFilter.reported.set(outage.cause, { held: 0, since: now });
    const message = exception instanceof Error ? errorTextForLog(exception.message).slice(0, 300) : '';
    DatabaseUnavailableFilter.outageLogger.error(
      `Database unavailable (${outage.cause}, ${outage.sent === 'no' ? 'not sent' : 'may have run'}): answered ${where} ` +
        `with 503${held}${message ? ` — ${message}` : ''}`,
    );
  }
}
