import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HttpExceptionLogFilter,
  resolveHttpExceptionLogOptions,
} from '../../src/core/common/filters/http-exception-log.filter';
import { ConfigService } from '../../src/core/common/services/config.service';

/**
 * `HttpExceptionLogFilter` answers a REST request with the exception's own fields. Those include `options` — and with
 * it the `cause` a caller passed (`new BadRequestException('…', { cause: dbError })`), which is meant for the log, not
 * for the client: an internal error, a query, a connection string. nest-server-starter registers the filter whenever
 * `logExceptions` is on (its default).
 */
function restHost() {
  const res = { json: vi.fn(), status: vi.fn() };
  res.status.mockReturnValue(res);
  const host = { getType: () => 'http', switchToHttp: () => ({ getResponse: () => res }) } as any;
  return { host, res };
}

describe('HttpExceptionLogFilter response body', () => {
  beforeEach(() => {
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * @regression   the REST body spread the whole exception, so `options` and the `cause` passed to it reached the
   *   client: an internal error message, a query or a connection string, whatever the throwing code attached.
   * @seen-failing Serialize `{ ...exception }` unchanged in src/core/common/filters/http-exception-log.filter.ts —
   *   registered as mutation `http-exception-filter-sends-cause` in tests/regression-mutations.json.
   */
  it('sends neither options nor cause to the client', () => {
    const { host, res } = restHost();
    const cause = new Error('connect mongodb://admin:s3cret@db.internal:27017 failed');
    new HttpExceptionLogFilter().catch(
      new BadRequestException('Invalid input', { cause, description: 'detail' }),
      host,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const body = res.json.mock.calls[0][0];
    expect(body).not.toHaveProperty('options');
    expect(body).not.toHaveProperty('cause');
    expect(JSON.stringify(body)).not.toContain('s3cret');
    expect(JSON.stringify(body)).not.toContain('db.internal');
  });

  it('keeps the shape clients read: response, status, message, name', () => {
    const { host, res } = restHost();
    new HttpExceptionLogFilter().catch(new ForbiddenException('#LTNS_0001: Access denied'), host);

    const body = res.json.mock.calls[0][0];
    expect(body).toMatchObject({
      message: '#LTNS_0001: Access denied',
      name: 'ForbiddenException',
      response: { error: 'Forbidden', message: '#LTNS_0001: Access denied', statusCode: 403 },
      status: 403,
    });
  });

  it('answers a ServiceUnavailableException with its response, as before', () => {
    const { host, res } = restHost();
    const exception = new ServiceUnavailableException({ details: { db: 'down' }, status: 'error' });
    new HttpExceptionLogFilter().catch(exception, host);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ details: { db: 'down' }, status: 'error' });
  });

  it('returns the exception unchanged for GraphQL', () => {
    const exception = new BadRequestException('Invalid input', { cause: new Error('internal') });
    const host = { getType: () => 'graphql' } as any;
    expect(new HttpExceptionLogFilter().catch(exception, host)).toBe(exception);
  });
});

/**
 * What the filter logs per status class (11.46.13, DEV-4512). Every refused request used to write its stack, about 20
 * lines; a scanner probing 240 paths that do not exist wrote 5,400 lines in six hours. By default a 404 is not logged,
 * any other 4xx is one line without query string or token, a 5xx the line plus its stack, and each class can be set
 * to `false`, `'line'` or `'stack'` through `logExceptions`.
 */
describe('HttpExceptionLogFilter log per status class (DEV-4512)', () => {
  let debug: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function httpHost(method: string, originalUrl: string) {
    const res = { json: vi.fn(), status: vi.fn() };
    res.status.mockReturnValue(res);
    return {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => ({ method, originalUrl }), getResponse: () => res }),
    } as any;
  }

  function logged(): string[] {
    return debug.mock.calls.map((call) => String(call[0]));
  }

  /**
   * @regression   11.46.13 (DEV-4512) — every refused request wrote its stack trace of about 20 lines; a scanner made
   *   5,400 lines in six hours. A 4xx other than 404 is one line by default.
   * @seen-failing Default `clientError` to 'stack' in HTTP_EXCEPTION_LOG_DEFAULTS in
   *   src/core/common/filters/http-exception-log.filter.ts — registered as mutation `client-error-logged-with-stack`
   *   in tests/regression-mutations.json.
   */
  it('logs a refused request as one line, a server error with its stack, a 404 not at all', () => {
    const serverError = new InternalServerErrorException('broken');
    const filter = new HttpExceptionLogFilter();
    filter.catch(new BadRequestException('Invalid input'), httpHost('POST', '/users'));
    filter.catch(new NotFoundException('Cannot GET /wp-login.php'), httpHost('GET', '/wp-login.php'));
    filter.catch(serverError, httpHost('GET', '/health-check'));

    expect(logged()).toEqual([
      'HTTP 400 POST /users: Invalid input',
      `HTTP 500 GET /health-check: broken\n${serverError.stack}`,
    ]);
  });

  /**
   * @regression   11.46.13 (DEV-4512) — every 404 wrote its stack trace; scanners probe hundreds of paths that do not
   *   exist, and the frontends ask optional routes on every page. A 404 is not logged unless `notFound` asks for it.
   * @seen-failing Treat a 404 like a server error in HttpExceptionLogFilter.log() in
   *   src/core/common/filters/http-exception-log.filter.ts — registered as mutation `not-found-logged-with-stack` in
   *   tests/regression-mutations.json.
   */
  it('logs nothing for a 404 by default', () => {
    new HttpExceptionLogFilter().catch(
      new NotFoundException('Cannot GET /wp-login.php'),
      httpHost('GET', '/wp-login.php'),
    );

    expect(logged()).toEqual([]);
  });

  /**
   * @regression   11.46.13 (DEV-4512) — the logged stack starts with Nest's own 404 message (`Cannot GET /x?token=…`),
   *   so the query string, and with it a token a link carried, reached the log.
   * @seen-failing Keep the query string in safePath() in src/core/common/filters/http-exception-log.filter.ts —
   *   registered as mutation `exception-log-line-keeps-query` in tests/regression-mutations.json.
   */
  it('logs the path without query string and fragment', () => {
    new HttpExceptionLogFilter({ notFound: true }).catch(
      new NotFoundException('Cannot GET /iam/verify?token=secret-token#x'),
      httpHost('GET', '/iam/verify?token=secret-token#x'),
    );
    new HttpExceptionLogFilter().catch(new ForbiddenException('Denied'), httpHost('GET', '/files/x#fragment'));

    expect(logged()).toEqual(['HTTP 404 GET /iam/verify', 'HTTP 403 GET /files/x: Denied']);
    expect(logged().join('\n')).not.toContain('secret-token');
  });

  /**
   * @regression   11.46.13 (DEV-4512) — tokens also travel in the path (`/reset-password/<token>`), and a one-line log of
   *   every refused request would collect them.
   * @seen-failing Keep every path segment in safePath() in src/core/common/filters/http-exception-log.filter.ts —
   *   registered as mutation `exception-log-token-segment-unmasked` in tests/regression-mutations.json.
   */
  it('masks token-like path segments, keeps ObjectIds and route names', () => {
    const filter = new HttpExceptionLogFilter();
    filter.catch(new BadRequestException('Expired'), httpHost('GET', '/auth/reset-password/Kq7Zt0aXbYc81mNpQrS2'));
    filter.catch(
      new ForbiddenException('Denied'),
      httpHost('GET', '/users/507f1f77bcf86cd799439011/dashboard-statistics-overview'),
    );

    expect(logged()).toEqual([
      'HTTP 400 GET /auth/reset-password/***: Expired',
      'HTTP 403 GET /users/507f1f77bcf86cd799439011/dashboard-statistics-overview: Denied',
    ]);
  });

  /**
   * @regression   11.46.13 (DEV-4512) — path and message come from the client; a line break or an escape sequence in
   *   them would forge log lines or steer the terminal that shows the log.
   * @seen-failing Keep every character in clean() in src/core/common/filters/http-exception-log.filter.ts —
   *   registered as mutation `exception-log-control-characters-kept` in tests/regression-mutations.json.
   */
  it('replaces control characters in path and message', () => {
    new HttpExceptionLogFilter().catch(
      new BadRequestException('bad\nHTTP 200 GET /admin: ok\u001b[31m'),
      httpHost('GET', '/x\u202e/\u0085y'),
    );

    expect(logged()).toEqual(['HTTP 400 GET /x?/?y: bad?HTTP 200 GET /admin: ok?[31m']);
  });

  it('names the GraphQL field after the path', () => {
    const req = { method: 'POST', originalUrl: '/graphql' };
    const host = { getArgs: () => [{}, {}, { req }, { fieldName: 'getUser' }], getType: () => 'graphql' } as any;
    new HttpExceptionLogFilter().catch(new ForbiddenException('Denied'), host);

    expect(logged()).toEqual(['HTTP 403 POST /graphql (getUser): Denied']);
  });

  it('logs each class as configured', () => {
    const serverError = new InternalServerErrorException('broken');
    const notFound = new NotFoundException('Not here');
    const filter = new HttpExceptionLogFilter({ clientError: false, notFound: 'stack', serverError: 'line' });
    filter.catch(new BadRequestException('Invalid input'), httpHost('POST', '/users'));
    filter.catch(notFound, httpHost('GET', '/missing'));
    filter.catch(serverError, httpHost('GET', '/health-check'));

    expect(logged()).toEqual([
      `HTTP 404 GET /missing: Not here\n${notFound.stack}`,
      'HTTP 500 GET /health-check: broken',
    ]);
  });

  it('resolves true, false and missing keys to the defaults and on-forms', () => {
    expect(resolveHttpExceptionLogOptions(undefined)).toEqual({
      clientError: 'line',
      notFound: false,
      serverError: 'stack',
    });
    expect(resolveHttpExceptionLogOptions(true)).toEqual(resolveHttpExceptionLogOptions({}));
    expect(resolveHttpExceptionLogOptions(false)).toEqual({ clientError: false, notFound: false, serverError: false });
    expect(resolveHttpExceptionLogOptions({ clientError: true, notFound: true, serverError: true })).toEqual({
      clientError: 'line',
      notFound: 'line',
      serverError: 'stack',
    });
  });

  it('keeps the default for an invalid value and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const resolved = resolveHttpExceptionLogOptions({ clientError: 'verbose', serverError: 0 } as any);

    expect(resolved).toEqual({ clientError: 'line', notFound: false, serverError: 'stack' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  /**
   * @regression   11.46.13 (DEV-4512) — `main.ts` in nest-server-starter and every project registers the filter as
   *   `new HttpExceptionLogFilter()`; without reading the configuration itself, `logExceptions` settings would need a
   *   `main.ts` change in each of them to take effect.
   * @seen-failing Use the constructor options only in logOptions() in
   *   src/core/common/filters/http-exception-log.filter.ts — registered as mutation `exception-log-ignores-config` in
   *   tests/regression-mutations.json.
   */
  it('reads logExceptions from the configuration when constructed without options', () => {
    vi.spyOn(ConfigService, 'configFastButReadOnly', 'get').mockReturnValue({
      logExceptions: { clientError: false, notFound: 'line' },
    } as any);
    const filter = new HttpExceptionLogFilter();
    filter.catch(new BadRequestException('Invalid input'), httpHost('POST', '/users'));
    filter.catch(new NotFoundException('Cannot GET /wp-login.php'), httpHost('GET', '/wp-login.php'));

    expect(logged()).toEqual(['HTTP 404 GET /wp-login.php']);
  });

  /**
   * @regression   11.46.13 (DEV-4512) — the options parameter made the filter unresolvable for Nest's DI, so an
   *   application registering it as `{ provide: APP_FILTER, useClass: HttpExceptionLogFilter }` stopped booting.
   * @seen-failing Drop `@Optional()` from the constructor in src/core/common/filters/http-exception-log.filter.ts —
   *   registered as mutation `exception-log-filter-unresolvable-for-di` in tests/regression-mutations.json.
   */
  it('can still be registered through DI', async () => {
    // A provider resolves its constructor like `{ provide: APP_FILTER, useClass: HttpExceptionLogFilter }` does; the
    // APP_FILTER token itself is renamed per enhancer and cannot be looked up
    const moduleRef = await Test.createTestingModule({ providers: [HttpExceptionLogFilter] }).compile();

    expect(moduleRef.get(HttpExceptionLogFilter)).toBeInstanceOf(HttpExceptionLogFilter);
    await moduleRef.close();
  });
});
