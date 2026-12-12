/**
 * Unit Tests: an unreachable database answers 503, everything else keeps its answer (12.16.0).
 *
 * Before 12.16.0 a restarting database, a stepped-down MongoDB primary or a reset connection answered 500, and worse:
 * the authentication layer read a failed session lookup as "no session", so a signed-in user got 401 and every
 * frontend signed them out. The classification below decides what counts as an outage; the filter answers it; the
 * PostgreSQL pool marks its socket errors so a project's own failing HTTP call is never mistaken for one.
 *
 * The error objects are the drivers' own classes where the drivers export them (mongodb, mongoose, typeorm,
 * drizzle-orm). PostgreSQL and MySQL errors carry the fields node-postgres and mysql2 set; their real shapes were
 * captured against a PostgreSQL server terminated, shut down and restarted (57P01, 57P03, "Connection terminated
 * unexpectedly") and are asserted end to end in tests/database-outage.e2e-spec.ts.
 *
 * @regression   12.16.0 — a socket error counted as a database outage only when it came out of a database connection;
 *   an ECONNREFUSED of a project's own fetch() must stay a 500.
 * @seen-failing Make the socket check in classifyDatabaseOutage() accept every error in
 *   src/core/common/helpers/database-outage.helper.ts — registered as mutation `database-outage-socket-unscoped` in
 *   tests/regression-mutations.json; offer Retry-After for every outage in DatabaseUnavailableFilter.retrySafe() —
 *   mutation `database-unavailable-retry-after-on-write`; drop the query marking from guardPool() in
 *   src/core/common/persistence/sql/sql-session.ts — mutation `pg-query-errors-unmarked`.
 */
import 'reflect-metadata';

import {
  BadRequestException,
  Catch,
  Controller,
  Get,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  MiddlewareConsumer,
  Module,
  NestMiddleware,
  NestModule,
  Param,
  Post,
} from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { APP_FILTER, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DrizzleQueryError } from 'drizzle-orm';
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from 'mongodb';
import mongoose from 'mongoose';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  DatabaseOutageError,
  DatabaseUnavailableFilter,
} from '../../src/core/common/filters/database-unavailable.filter';
import {
  classifyDatabaseOutage,
  markDatabaseError,
  rethrowDatabaseOutage,
} from '../../src/core/common/helpers/database-outage.helper';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { guardPool } from '../../src/core/common/persistence/sql/sql-session';
import { RequestContext } from '../../src/core/common/services/request-context.service';
import {
  isIamSignOutRequest,
  noteBetterAuthDatabaseOutage,
  takeBetterAuthDatabaseOutage,
} from '../../src/core/modules/better-auth/core-better-auth-outage.helper';
import { InvalidTokenException } from '../../src/core/modules/auth/exceptions/invalid-token.exception';
import { RolesGuard } from '../../src/core/modules/auth/guards/roles.guard';
import { CoreBetterAuthMiddleware } from '../../src/core/modules/better-auth/core-better-auth.middleware';

const coded = (message: string, fields: Record<string, unknown>) => Object.assign(new Error(message), fields);
const selectionError = () =>
  new MongoServerSelectionError('connect ECONNREFUSED 192.0.2.10:27017', {
    servers: new Map(),
    type: 'Unknown',
  } as any);

describe('classifyDatabaseOutage()', () => {
  it.each<[string, () => unknown, 'no' | 'unknown']>([
    ['MongoServerSelectionError (no server selected)', selectionError, 'no'],
    ['MongooseServerSelectionError', () => new mongoose.Error.MongooseServerSelectionError('Could not connect'), 'no'],
    ['MongoNetworkError before the handshake', () => new MongoNetworkError('refused', { beforeHandshake: true }), 'no'],
    ['MongoNetworkError while an operation ran', () => new MongoNetworkError('connection reset'), 'unknown'],
    [
      'MongoServerError 10107 NotWritablePrimary',
      () => new MongoServerError({ code: 10107, message: 'not primary' }),
      'no',
    ],
    ['MongoServerError 91 ShutdownInProgress', () => new MongoServerError({ code: 91, message: 'shutdown' }), 'no'],
    [
      'MongoServerError 189 PrimarySteppedDown',
      () => new MongoServerError({ code: 189, message: 'stepped down' }),
      'unknown',
    ],
    [
      'MongoServerError 11600 InterruptedAtShutdown',
      () => new MongoServerError({ code: 11600, message: 'x' }),
      'unknown',
    ],
    [
      'Mongoose gave up buffering',
      () => new mongoose.Error('Operation `users.findOne()` buffering timed out after 10000ms'),
      'no',
    ],
    [
      'pg 57P01 (pg_terminate_backend, fast shutdown)',
      () => coded('terminating', { code: '57P01', severity: 'FATAL' }),
      'unknown',
    ],
    [
      'pg 57P03 (the database system is starting up)',
      () => coded('starting up', { code: '57P03', severity: 'FATAL' }),
      'no',
    ],
    ['pg 53300 too_many_connections', () => coded('too many', { code: '53300', severity: 'FATAL' }), 'no'],
    ['pg "Connection terminated unexpectedly"', () => new Error('Connection terminated unexpectedly'), 'unknown'],
    ['pg pool connect timeout', () => new Error('timeout exceeded when trying to connect'), 'no'],
    [
      'TypeORM QueryFailedError around 57P01',
      () => new QueryFailedError('select 1', [], coded('terminating', { code: '57P01', severity: 'FATAL' })),
      'unknown',
    ],
    [
      'DrizzleQueryError around 57P01',
      () => new DrizzleQueryError('select 1', [], coded('terminating', { code: '57P01', severity: 'FATAL' })),
      'unknown',
    ],
    [
      'mysql2 PROTOCOL_CONNECTION_LOST',
      () => coded('lost', { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }),
      'unknown',
    ],
    ['mysql2 ECONNREFUSED (fatal)', () => coded('connect ECONNREFUSED', { code: 'ECONNREFUSED', fatal: true }), 'no'],
    ['mysql2 ER_CON_COUNT_ERROR', () => coded('too many', { code: 'ER_CON_COUNT_ERROR' }), 'no'],
    [
      'ECONNREFUSED marked by the framework pool',
      () => markDatabaseError(coded('refused', { code: 'ECONNREFUSED' })),
      'no',
    ],
    [
      'ECONNRESET marked by the framework pool',
      () => markDatabaseError(coded('reset', { code: 'ECONNRESET' })),
      'unknown',
    ],
    [
      'Better-Auth APIError with the driver error as cause',
      () =>
        Object.assign(new Error('Failed to get session'), { cause: selectionError(), status: 'INTERNAL_SERVER_ERROR' }),
      'no',
    ],
  ])('%s', (_label, make, sent) => {
    expect(classifyDatabaseOutage(make())?.sent).toBe(sent);
  });

  it.each<[string, () => unknown]>([
    [
      'an ECONNREFUSED of a project’s own fetch()',
      () => new TypeError('fetch failed', { cause: coded('refused', { code: 'ECONNREFUSED' }) }),
    ],
    ['an unmarked ECONNRESET', () => coded('reset', { code: 'ECONNRESET' })],
    ['a duplicate key on MongoDB', () => new MongoServerError({ code: 11000, message: 'E11000 duplicate key' })],
    ['a unique violation on PostgreSQL', () => coded('duplicate key', { code: '23505', severity: 'ERROR' })],
    ['a statement timeout on PostgreSQL', () => coded('canceling statement', { code: '57014', severity: 'ERROR' })],
    ['a Mongoose validation error', () => new mongoose.Error.ValidationError()],
    ['a program error', () => new TypeError('Cannot read properties of undefined')],
    ['a string', () => 'ECONNREFUSED'],
    ['nothing', () => undefined],
  ])('is not an outage: %s', (_label, make) => {
    expect(classifyDatabaseOutage(make())).toBeUndefined();
  });

  it('survives an error that is its own cause', () => {
    const error: any = new Error('loop');
    error.cause = error;
    expect(classifyDatabaseOutage(error)).toBeUndefined();
  });

  it('rethrowDatabaseOutage() throws an outage again and lets everything else pass', () => {
    const outage = selectionError();
    expect(() => rethrowDatabaseOutage(outage)).toThrow(outage);
    expect(() => rethrowDatabaseOutage(new Error('invalid token'))).not.toThrow();
  });

  it('DatabaseOutageError matches an outage, never an HttpException', () => {
    expect(selectionError() instanceof DatabaseOutageError).toBe(true);
    expect(new InternalServerErrorException('x', { cause: selectionError() }) instanceof DatabaseOutageError).toBe(
      false,
    );
    expect(new Error('x') instanceof DatabaseOutageError).toBe(false);
  });
});

describe('guardPool() marks what a database connection fails with', () => {
  /** A pg-pool shaped double whose connection and queries fail as a dead server makes them fail */
  function fakePool(options: { connectError?: Error; queryError?: Error }) {
    const client: any = {
      on: () => undefined,
      query: (...args: any[]) => {
        const callback = args.find((arg) => typeof arg === 'function');
        if (callback) {
          setImmediate(() => callback(options.queryError));
          return undefined;
        }
        return Promise.reject(options.queryError);
      },
      release: () => undefined,
      removeListener: () => undefined,
    };
    return {
      client,
      pool: {
        connect: (callback?: (...args: any[]) => void) => {
          if (callback) {
            setImmediate(() =>
              callback(options.connectError, options.connectError ? undefined : client, () => undefined),
            );
            return undefined;
          }
          return options.connectError ? Promise.reject(options.connectError) : Promise.resolve(client);
        },
        listenerCount: () => 1,
        on: () => undefined,
      } as any,
    };
  }

  it('a refused connection, promise and callback form', async () => {
    const refused = () => coded('connect ECONNREFUSED 192.0.2.10:5432', { code: 'ECONNREFUSED' });
    const promised = guardPool(fakePool({ connectError: refused() }).pool);
    const error = await promised.connect().catch((e: unknown) => e);
    expect(classifyDatabaseOutage(error)).toEqual({ cause: 'ECONNREFUSED', sent: 'no' });

    const called = guardPool(fakePool({ connectError: refused() }).pool);
    const callbackError = await new Promise((resolve) => called.connect((e: unknown) => resolve(e)));
    expect(classifyDatabaseOutage(callbackError)).toEqual({ cause: 'ECONNREFUSED', sent: 'no' });
  });

  it('a connection reset while a query runs, promise and callback form (TypeORM)', async () => {
    const { pool } = fakePool({ queryError: coded('read ECONNRESET', { code: 'ECONNRESET' }) });
    const guarded = guardPool(pool);
    const client = await guarded.connect();
    const error = await client.query('select 1').catch((e: unknown) => e);
    expect(classifyDatabaseOutage(error)).toEqual({ cause: 'ECONNRESET', sent: 'unknown' });

    const callbackError = await new Promise((resolve) => client.query('select 1', [], (e: unknown) => resolve(e)));
    expect(classifyDatabaseOutage(callbackError)).toEqual({ cause: 'ECONNRESET', sent: 'unknown' });
  });
});

describe('Better-Auth’s own routes: the outage its logger saw', () => {
  it('is noted per request and handed out once', () => {
    const outage = selectionError();
    const req = {};
    RequestContext.run({ request: req } as any, () => {
      noteBetterAuthDatabaseOutage(['INTERNAL_SERVER_ERROR', outage]);
      expect(takeBetterAuthDatabaseOutage()).toBe(outage);
      expect(takeBetterAuthDatabaseOutage()).toBeUndefined();
    });
    RequestContext.run({ request: {} } as any, () => {
      expect(takeBetterAuthDatabaseOutage()).toBeUndefined();
    });
  });

  it('ignores a log line without an outage', () => {
    RequestContext.run({ request: {} } as any, () => {
      noteBetterAuthDatabaseOutage(['INTERNAL_SERVER_ERROR', new Error('column "x" does not exist')]);
      expect(takeBetterAuthDatabaseOutage()).toBeUndefined();
    });
  });
});

describe('DatabaseUnavailableFilter', () => {
  const errors: Record<string, () => unknown> = {
    duplicate: () => new MongoServerError({ code: 11000, message: 'E11000 duplicate key' }),
    fetch: () =>
      new TypeError('fetch failed', { cause: coded('connect ECONNREFUSED 10.0.0.9:443', { code: 'ECONNREFUSED' }) }),
    http: () => new BadRequestException('invalid input'),
    network: () => new MongoNetworkError('connection 4 to 192.0.2.10:27017 closed'),
    pgUnique: () => coded('duplicate key value violates unique constraint', { code: '23505', severity: 'ERROR' }),
    selection: selectionError,
    wrapped: () => new InternalServerErrorException('export failed', { cause: selectionError() }),
  };

  @Controller('outage')
  class OutageController {
    @Get(':kind')
    read(@Param('kind') kind: string): never {
      throw errors[kind]();
    }

    @Post(':kind')
    write(@Param('kind') kind: string): never {
      throw errors[kind]();
    }

    /** A link that carries its token in the path, as Better-Auth's `/reset-password/<token>` does */
    @Get(':kind/:token')
    readWithToken(@Param('kind') kind: string): never {
      throw errors[kind]();
    }
  }

  @Controller()
  class MiddlewareRouteController {
    @Get('mw')
    route(): string {
      return 'unreachable';
    }
  }

  @Injectable()
  class OutageMiddleware implements NestMiddleware {
    async use(): Promise<void> {
      throw selectionError();
    }
  }

  let app: any;
  let projectApp: any;
  const logged: string[] = [];

  async function boot(options: { projectFilter?: boolean } = {}) {
    @Module({
      controllers: [MiddlewareRouteController, OutageController],
      providers: [{ provide: APP_FILTER, useClass: DatabaseUnavailableFilter }],
    })
    class TestModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(OutageMiddleware).forRoutes('mw');
      }
    }
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    const instance = moduleRef.createNestApplication({ logger: false });
    if (options.projectFilter) {
      @Catch()
      class ProjectCatchAll implements ExceptionFilter {
        catch(_exception: unknown, host: ArgumentsHost) {
          host.switchToHttp().getResponse().status(418).json({ project: true });
        }
      }
      instance.useGlobalFilters(new ProjectCatchAll());
    }
    await instance.init();
    return instance;
  }

  beforeAll(async () => {
    app = await boot();
    projectApp = await boot({ projectFilter: true });
  });

  afterAll(async () => {
    await app?.close();
    await projectApp?.close();
  });

  afterEach(() => {
    (DatabaseUnavailableFilter as any).reported.clear();
    logged.length = 0;
  });

  it('answers 503 with Retry-After and nothing of the database for a read', async () => {
    const res = await request(app.getHttpServer()).get('/outage/selection');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe(String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    expect(res.body).toEqual({
      error: 'Service Unavailable',
      message: '#LTNS_0903: Database temporarily unavailable',
      statusCode: 503,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/192\.0\.2\.10|ECONNREFUSED|Mongo/);
  });

  it('offers Retry-After for a write only when it never reached the database', async () => {
    const notSent = await request(app.getHttpServer()).post('/outage/selection');
    expect(notSent.status).toBe(503);
    expect(notSent.headers['retry-after']).toBe(String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));

    const mayHaveRun = await request(app.getHttpServer()).post('/outage/network');
    expect(mayHaveRun.status).toBe(503);
    expect(mayHaveRun.headers['retry-after']).toBeUndefined();

    const readAfterReset = await request(app.getHttpServer()).get('/outage/network');
    expect(readAfterReset.headers['retry-after']).toBe(String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));
  });

  it.each([
    ['duplicate', 500],
    ['pgUnique', 500],
    ['fetch', 500],
    ['http', 400],
    ['wrapped', 500],
  ])('leaves %s alone (%i)', async (kind, status) => {
    const res = await request(app.getHttpServer()).get(`/outage/${kind}`);
    expect(res.status).toBe(status);
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('answers an outage thrown in a middleware', async () => {
    const res = await request(app.getHttpServer()).get('/mw');
    expect(res.status).toBe(503);
  });

  it('logs once per cause and window, with the number held back', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await request(app.getHttpServer()).get('/outage/selection');
      await request(app.getHttpServer()).get('/outage/selection');
      await request(app.getHttpServer()).get('/outage/selection');
      expect(logged.filter((line) => line.startsWith('Database unavailable'))).toHaveLength(1);
      clock.mockReturnValue(now + 10_001);
      await request(app.getHttpServer()).get('/outage/selection');
      const lines = logged.filter((line) => line.startsWith('Database unavailable'));
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('(2 more since the last report)');
      expect(lines[0]).toContain('MongoServerSelectionError, not sent');
    } finally {
      clock.mockRestore();
    }
  });

  /**
   * @regression   12.16.0 — DatabaseUnavailableFilter logged the request path unmasked at ERROR level: a password reset
   *   link opened during an outage wrote its token, still valid for an hour, into the log and the Hub's log buffer.
   * @seen-failing Log `originalUrl` without requestTarget() in src/core/common/filters/database-unavailable.filter.ts —
   *   registered as mutation `database-unavailable-log-unmasked-path` in tests/regression-mutations.json.
   */
  it('masks a token in the path of its log line, as the exception log does', async () => {
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    const token = 'Xk9fQ2mZr7Lp4Wd8Hs3Nt6Vb';
    try {
      const res = await request(app.getHttpServer()).get(`/outage/selection/${token}?callbackURL=%2Fapp`);
      expect(res.status).toBe(503);
      const line = logged.find((entry) => entry.startsWith('Database unavailable'));
      expect(line).toContain('answered GET /outage/selection/*** with 503');
      expect(line).not.toContain(token);
      expect(line).not.toContain('callbackURL');
    } finally {
      spy.mockRestore();
    }
  });

  it('leaves the error to a catch-all filter the project registered with useGlobalFilters()', async () => {
    const res = await request(projectApp.getHttpServer()).get('/outage/selection');
    expect(res.status).toBe(418);
  });

  it('answers GraphQL with a field error of its own code', () => {
    const host = { getArgs: () => [], getType: () => 'graphql' } as unknown as ArgumentsHost;
    const answer: any = new DatabaseUnavailableFilter().catch(selectionError(), host);
    expect(answer.message).toBe('#LTNS_0903: Database temporarily unavailable');
    expect(answer.extensions).toEqual({ code: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('throws the 503 on an agent function or MCP call, never the driver error', () => {
    const host = { getType: () => 'ai' } as unknown as ArgumentsHost;
    let thrown: unknown;
    try {
      new DatabaseUnavailableFilter().catch(selectionError(), host);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(503);
    expect((thrown as HttpException).message).toBe('#LTNS_0903: Database temporarily unavailable');
  });

  it('is not an HttpException filter: a deliberate status stays', () => {
    expect(new HttpException('x', 409) instanceof DatabaseOutageError).toBe(false);
  });
});

/**
 * The Better-Auth middleware on its own. In the reference server a role guard looks the session up a second time and
 * answers 503 as well, so the e2e suites cannot see the middleware's half; on a public route under
 * `BetterAuthRolesGuard` (IAM only) nothing else looks, and a swallowed outage served the request as anonymous.
 */
describe('CoreBetterAuthMiddleware during an outage', () => {
  function middleware() {
    const betterAuthService = {
      getApi: () => null,
      getBasePath: () => '/iam',
      getSessionByToken: async () => {
        throw selectionError();
      },
      isEnabled: () => true,
      isJwtEnabled: () => false,
      verifyJwtFromRequest: async () => null,
    };
    const instance = new CoreBetterAuthMiddleware(
      betterAuthService as any,
      { mapSessionUser: async () => null } as any,
    );
    (instance as any).logger = { debug: vi.fn(), error: vi.fn(), log: vi.fn(), warn: vi.fn() };
    return instance;
  }
  const withSessionCookie = (method: string, url: string) =>
    ({ cookies: { 'iam.session_token': 'session-token-1' }, headers: {}, method, originalUrl: url, url }) as any;

  /**
   * @regression   12.16.0 — the middleware read a session lookup that failed because the database was unreachable as
   *   "no session": the request went on anonymous, and a signed-in user got 401.
   * @seen-failing Drop the rethrow from the session cookie strategy of CoreBetterAuthMiddleware — registered as
   *   mutation `auth-middleware-swallows-outage` in tests/regression-mutations.json.
   */
  it('passes the outage on instead of serving the request as anonymous', async () => {
    const next = vi.fn();
    await expect(middleware().use(withSessionCookie('GET', '/users/1'), {} as any, next)).rejects.toBeInstanceOf(
      DatabaseOutageError,
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('paired: the sign-out goes on anonymous, so its handler can clear the session cookie', async () => {
    const next = vi.fn();
    await middleware().use(withSessionCookie('POST', '/iam/sign-out'), {} as any, next);
    expect(next).toHaveBeenCalledTimes(1);
    // Only the sign-out: another POST under the base path, and a GET of the sign-out path, keep the 503
    await expect(
      middleware().use(withSessionCookie('POST', '/iam/sign-in/email'), {} as any, vi.fn()),
    ).rejects.toBeInstanceOf(DatabaseOutageError);
    await expect(
      middleware().use(withSessionCookie('GET', '/iam/sign-out'), {} as any, vi.fn()),
    ).rejects.toBeInstanceOf(DatabaseOutageError);
  });
});

/**
 * The legacy role guard's own verdict. With Better-Auth on, its token check looks the credential up first and answers
 * 503 itself, so the e2e suites never reach `handleRequest()`; a project with legacy authentication alone reaches it
 * directly.
 */
describe('RolesGuard.handleRequest() during an outage', () => {
  class Routes {
    adminOnly(): void {}
  }
  Reflect.defineMetadata('roles', [RoleEnum.ADMIN], Routes.prototype.adminOnly);
  const context = { getClass: () => Routes, getHandler: () => Routes.prototype.adminOnly } as any;

  /**
   * @regression   12.16.0 — RolesGuard answered a legacy JWT whose user lookup failed because the database was
   *   unreachable with "Invalid token" (401), so a frontend signed the user out.
   * @seen-failing Throw InvalidTokenException without the rethrow in RolesGuard.handleRequest() — registered as
   *   mutation `legacy-guard-outage-as-invalid-token` in tests/regression-mutations.json.
   */
  it('passes a failed user lookup on as the outage, not as an invalid token', () => {
    expect(() =>
      new RolesGuard(new Reflector()).handleRequest(selectionError(), undefined, undefined, context),
    ).toThrow(DatabaseOutageError);
  });

  it('paired: any other strategy error stays an invalid token', () => {
    expect(() =>
      new RolesGuard(new Reflector()).handleRequest(new Error('jwt malformed'), undefined, undefined, context),
    ).toThrow(InvalidTokenException);
  });
});

/**
 * Which request is the IAM sign-out, the one route that goes on anonymous during an outage. The path comes from an
 * unauthenticated request.
 */
describe('isIamSignOutRequest()', () => {
  const req = (method: string, url: string) => ({ method, originalUrl: url, url });

  /**
   * @regression   12.16.1 — under a global prefix (`app.setGlobalPrefix('api')`) or URI versioning the sign-out during
   *   an outage answered 503 and the httpOnly session cookie stayed in the browser: the check compared the whole path
   *   with `<basePath>/sign-out`, while the middleware sees the prefixed one.
   * @seen-failing Compare the path with `===` instead of `endsWith()` in isIamSignOutRequest() in
   *   src/core/modules/better-auth/core-better-auth-outage.helper.ts — registered as mutation
   *   `sign-out-outage-ignores-global-prefix` in tests/regression-mutations.json.
   */
  it('recognises the sign-out below a global prefix or URI version', () => {
    expect(isIamSignOutRequest(req('POST', '/iam/sign-out'), '/iam')).toBe(true);
    expect(isIamSignOutRequest(req('POST', '/api/iam/sign-out'), '/iam')).toBe(true);
    expect(isIamSignOutRequest(req('POST', '/api/v1/IAM/Sign-Out/?x=1'), '/iam')).toBe(true);
  });

  it('paired: another method, another route or another segment keeps the 503', () => {
    expect(isIamSignOutRequest(req('GET', '/api/iam/sign-out'), '/iam')).toBe(false);
    expect(isIamSignOutRequest(req('POST', '/api/iam/sign-in/email'), '/iam')).toBe(false);
    expect(isIamSignOutRequest(req('POST', '/xiam/sign-out'), '/iam')).toBe(false);
    expect(isIamSignOutRequest(req('POST', '/iam/sign-out/extra'), '/iam')).toBe(false);
  });

  /**
   * @regression   12.16.1 — the check trimmed trailing slashes with `/\/+$/`, which backtracks once per slash of a run
   *   that does not end the path: an anonymous POST with 16,000 slashes in its path blocked the event loop for 0.1 to
   *   0.7 s (depending on the Node.js version), reachable from every catch of the Better-Auth middleware.
   * @seen-failing Trim with `value.replace(/\/+$/, '')` in withoutTrailingSlashes() in
   *   src/core/common/helpers/trailing-slash.helper.ts — registered as mutation
   *   `better-auth-sign-out-check-quadratic-trim` in tests/regression-mutations.json.
   */
  it('reads a path with a long run of slashes in linear time', () => {
    const started = performance.now();
    expect(isIamSignOutRequest(req('POST', `/iam${'/'.repeat(60_000)}x`), '/iam')).toBe(false);
    expect(isIamSignOutRequest(req('POST', `/iam/sign-out${'/'.repeat(60_000)}`), '/iam')).toBe(true);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
