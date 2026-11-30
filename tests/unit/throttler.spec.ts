import { Controller, ExecutionContext, Get, INestApplication, Module } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  getStorageToken,
  SkipThrottle,
  Throttle,
  ThrottlerException,
  ThrottlerStorageService,
} from '@nestjs/throttler';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ErrorCode } from '../../src/core/modules/error-code/error-codes';
import {
  resolveThrottlerConfig,
  resolveThrottlerStorage,
} from '../../src/core/modules/throttler/core-throttler.config';
import { THROTTLER_LIMIT_METADATA } from '../../src/core/modules/throttler/core-throttler.constants';
import { CoreThrottlerGuard } from '../../src/core/modules/throttler/core-throttler.guard';
import {
  buildThrottlerModuleOptions,
  CoreThrottlerModule,
} from '../../src/core/modules/throttler/core-throttler.module';
import { CoreDatabaseThrottlerStorage } from '../../src/core/modules/throttler/core-throttler.storages';

import type { IServerOptions } from '../../src/core/common/interfaces/server-options.interface';

/**
 * The rate limit of a project's routes (`throttler`, DEV-4431) without a database: configuration, the guard on a real
 * Express app, and the database storage's state machine on an in-memory store. The storages against real MongoDB,
 * PostgreSQL and Redis are tests/throttler.e2e-spec.ts.
 */

@Controller('t')
@SkipThrottle({ other: true })
class ThrottledController {
  @Get('open')
  open() {
    return { ok: true };
  }

  @Get('limited')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  limited() {
    return { ok: true };
  }

  @Get('defaults')
  @Throttle({ default: {} })
  defaults() {
    return { ok: true };
  }

  @Get('skipped')
  @SkipThrottle()
  skipped() {
    return { ok: true };
  }
}

async function bootApp(throttler: IServerOptions['throttler'], trustProxy?: number): Promise<INestApplication> {
  const config = resolveThrottlerConfig({ throttler });
  @Module({ controllers: [ThrottledController], imports: [CoreThrottlerModule.forRoot({ config: config! })] })
  class TestModule {}
  const fixture = await Test.createTestingModule({ imports: [TestModule] }).compile();
  const app = fixture.createNestApplication();
  if (trustProxy !== undefined) {
    app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  }
  await app.init();
  return app;
}

describe('throttler configuration', () => {
  it('switches nothing on without a configuration', () => {
    for (const throttler of [undefined, null, false, { enabled: false }] as any[]) {
      expect(resolveThrottlerConfig({ throttler }), JSON.stringify(throttler)).toBeUndefined();
    }
  });

  it('applies the defaults for true and {}', () => {
    for (const throttler of [true, {}] as const) {
      expect(resolveThrottlerConfig({ throttler })).toEqual({
        errorMessage: ErrorCode.RATE_LIMIT_EXCEEDED,
        ignoreUserAgents: undefined,
        ipv6SubnetPrefix: undefined,
        routes: 'decorated',
        setHeaders: true,
        storage: 'memory',
        throttlers: [{ blockDuration: undefined, limit: 10, name: 'default', ttl: 60_000 }],
      });
    }
  });

  it('counts in Redis by default where Redis is configured', () => {
    expect(resolveThrottlerStorage({}, { redis: { host: 'r' } })).toBe('redis');
    expect(resolveThrottlerStorage({}, { redis: true })).toBe('redis');
    expect(resolveThrottlerStorage({}, { redis: { enabled: false } })).toBe('memory');
    expect(resolveThrottlerStorage({ storage: 'memory' }, { redis: true })).toBe('memory');
    expect(resolveThrottlerStorage({ storage: 'database' }, {})).toBe('database');
  });

  it('refuses an explicit storage that cannot work', () => {
    expect(() => resolveThrottlerStorage({ storage: 'redis' }, {})).toThrow(/redis.*not configured/);
    expect(() => resolveThrottlerStorage({ storage: 'database' }, { database: false })).toThrow(/database/);
    expect(() => resolveThrottlerStorage({ storage: 'mongo' as any }, {})).toThrow(/must be one of/);
    expect(() => resolveThrottlerConfig({ throttler: { routes: 'some' as any } })).toThrow(/routes/);
  });

  it('replaces an invalid number by its default, never by "no limit" or 0', () => {
    const resolved = resolveThrottlerConfig({ throttler: { limit: 'many' as any, ttl: -5 } });
    expect(resolved?.throttlers).toEqual([{ blockDuration: undefined, limit: 10, name: 'default', ttl: 60_000 }]);
    expect(resolveThrottlerConfig({ throttler: { limit: 0 } })?.throttlers[0].limit).toBe(10);
    // `NSC__THROTTLER__LIMIT=3` arrives as a number, a hand-written JSON value may be a string
    expect(resolveThrottlerConfig({ throttler: { limit: '3' as any } })?.throttlers[0].limit).toBe(3);
  });

  it('takes named throttlers instead of the default one and refuses a name twice', () => {
    const resolved = resolveThrottlerConfig({
      throttler: {
        throttlers: [
          { limit: 3, ttl: 1000 },
          { limit: 100, name: 'long', ttl: 3_600_000 },
        ],
      },
    });
    expect(resolved?.throttlers.map((throttler) => throttler.name)).toEqual(['default', 'long']);
    expect(() =>
      resolveThrottlerConfig({
        throttler: {
          throttlers: [
            { limit: 1, ttl: 1 },
            { limit: 2, ttl: 2 },
          ],
        },
      }),
    ).toThrow(/used twice/);
  });

  it('reads the metadata key @Throttle() writes, also for @Throttle({ default: {} })', () => {
    expect(Reflect.hasMetadata(`${THROTTLER_LIMIT_METADATA}default`, ThrottledController.prototype.defaults)).toBe(
      true,
    );
    expect(Reflect.hasMetadata(`${THROTTLER_LIMIT_METADATA}default`, ThrottledController.prototype.limited)).toBe(true);
    expect(Reflect.hasMetadata(`${THROTTLER_LIMIT_METADATA}default`, ThrottledController.prototype.open)).toBe(false);
  });
});

describe('CoreThrottlerGuard on a real Express app', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /**
   * @regression   DEV-4431 — turning the rate limit on must limit only the routes a project marked; a global limit
   *   per IP throttles every user behind one NAT on every route.
   * @seen-failing Drop the `skipIf` of routes: 'decorated' in buildThrottlerModuleOptions() in
   *   src/core/modules/throttler/core-throttler.module.ts — registered as mutation `throttler-decorated-limits-all` in
   *   tests/regression-mutations.json.
   */
  it("limits only decorated routes with routes: 'decorated', and answers 429 with Retry-After", async () => {
    app = await bootApp({ limit: 1 });
    const server = app.getHttpServer();

    for (let i = 0; i < 5; i++) {
      const res = await request(server).get('/t/open');
      expect(res.status, `undecorated request ${i + 1}`).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }

    const first = await request(server).get('/t/limited');
    expect(first.status).toBe(200);
    expect(first.headers['x-ratelimit-limit']).toBe('2');
    expect(first.headers['x-ratelimit-remaining']).toBe('1');
    expect((await request(server).get('/t/limited')).status).toBe(200);

    const refused = await request(server).get('/t/limited');
    expect(refused.status).toBe(429);
    expect(refused.body.message).toBe(ErrorCode.RATE_LIMIT_EXCEEDED);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);

    // `@Throttle({ default: {} })` takes the configured limit (1)
    expect((await request(server).get('/t/defaults')).status).toBe(200);
    expect((await request(server).get('/t/defaults')).status).toBe(429);
  });

  it("limits every route with routes: 'all', except what @SkipThrottle() exempts", async () => {
    app = await bootApp({ limit: 2, routes: 'all' });
    const server = app.getHttpServer();
    expect((await request(server).get('/t/open')).status).toBe(200);
    expect((await request(server).get('/t/open')).status).toBe(200);
    expect((await request(server).get('/t/open')).status).toBe(429);
    for (let i = 0; i < 4; i++) {
      expect((await request(server).get('/t/skipped')).status).toBe(200);
    }
  });

  /**
   * @regression   DEV-4431 — behind a reverse proxy every request arrives from the proxy; the limit must count the
   *   client `request.ip` names (trust proxy), not one bucket for everybody.
   * @seen-failing Make addressOf() in src/core/modules/throttler/core-throttler.guard.ts prefer
   *   `req.socket.remoteAddress` — registered as mutation `throttler-tracks-proxy-address` in
   *   tests/regression-mutations.json.
   */
  it('counts per client behind a proxy (trust proxy), not per proxy', async () => {
    app = await bootApp({ limit: 1 }, 1);
    const server = app.getHttpServer();
    const from = (ip: string) => request(server).get('/t/limited').set('X-Forwarded-For', ip);
    expect((await from('203.0.113.1')).status).toBe(200);
    expect((await from('203.0.113.1')).status).toBe(200);
    expect((await from('203.0.113.1')).status).toBe(429);
    // Another client behind the same proxy has its own limit
    expect((await from('203.0.113.2')).status).toBe(200);
    // An IPv6 client is counted by its /64: rotating inside it does not help
    expect((await from('2001:db8:1:2::1')).status).toBe(200);
    expect((await from('2001:db8:1:2::2')).status).toBe(200);
    expect((await from('2001:db8:1:2::3')).status).toBe(429);
  });

  it('registers the configured storage under the throttler storage token', async () => {
    app = await bootApp({});
    expect(app.get(getStorageToken()).constructor.name).toBe('ThrottlerStorageService');
  });
});

// =====================================================================================================================
// Requests without a client address: counted, never let through
// =====================================================================================================================

class AddresslessResolver {
  @Throttle({ default: {} })
  contact() {
    return true;
  }
}

/** The guard with `limit: 1` on the decorated `contact` handler */
async function addresslessGuard(): Promise<CoreThrottlerGuard> {
  const guard = new CoreThrottlerGuard(
    buildThrottlerModuleOptions(resolveThrottlerConfig({ throttler: { limit: 1 } })!),
    new ThrottlerStorageService(),
    new Reflector(),
  );
  await guard.onModuleInit();
  return guard;
}

/** An execution context of the given type for `AddresslessResolver.contact` */
function contextOf(type: string, args: unknown[]): ExecutionContext {
  return {
    getArgByIndex: (index: number) => args[index],
    getArgs: () => args,
    getClass: () => AddresslessResolver,
    getHandler: () => AddresslessResolver.prototype.contact,
    getType: () => type,
    switchToHttp: () => ({ getNext: () => args[2], getRequest: () => args[0], getResponse: () => args[1] }),
    switchToRpc: () => ({}) as any,
    switchToWs: () => ({}) as any,
  } as unknown as ExecutionContext;
}

/** Whether the guard lets the call through: `true`, or `false` when it refused with 429 */
async function passes(guard: CoreThrottlerGuard, context: ExecutionContext): Promise<boolean> {
  try {
    return await guard.canActivate(context);
  } catch (error) {
    expect(error).toBeInstanceOf(ThrottlerException);
    return false;
  }
}

describe('CoreThrottlerGuard and requests without a client address', () => {
  /** An HTTP request whose client closed the connection: Node forgot the address with the socket */
  const closedRequest = (user?: { id: string }) =>
    contextOf('http', [{ headers: {}, socket: {}, ...(user ? { user } : {}) }, { header() {} }, () => undefined]);

  /** A GraphQL operation over the WebSocket: the context is graphql-ws's `extra` object */
  const wsOperation = (upgradeAddress: string, user?: { id: string }) =>
    contextOf('graphql', [
      undefined,
      {},
      {
        connectionParams: {},
        headers: {},
        request: { headers: {}, socket: { remoteAddress: upgradeAddress } },
        socket: { protocol: 'graphql-transport-ws', readyState: 1 },
        ...(user ? { user } : {}),
      },
      {},
    ]);

  /**
   * @regression   DEV-4431 review — the guard let every request without a readable address through uncounted: an HTTP
   *   client that closed its connection right after sending (the handler still runs, `req.ip` is gone) and every
   *   GraphQL operation over the WebSocket called a limited route without limit.
   * @seen-failing Let shouldSkip() in src/core/modules/throttler/core-throttler.guard.ts skip a request without an
   *   address again — registered as mutation `throttler-skips-addressless-request` in tests/regression-mutations.json.
   */
  it('counts an HTTP request whose client closed the connection, per user or in one shared bucket', async () => {
    const guard = await addresslessGuard();
    expect(await passes(guard, closedRequest())).toBe(true);
    expect(await passes(guard, closedRequest())).toBe(false);
    expect(await passes(guard, closedRequest())).toBe(false);
    // A signed-in client is counted by its user, apart from the shared bucket
    expect(await passes(guard, closedRequest({ id: 'user-a' }))).toBe(true);
    expect(await passes(guard, closedRequest({ id: 'user-a' }))).toBe(false);
    expect(await passes(guard, closedRequest({ id: 'user-b' }))).toBe(true);
  });

  it('counts a GraphQL operation over the WebSocket per signed-in user', async () => {
    const guard = await addresslessGuard();
    expect(await passes(guard, wsOperation('198.51.100.9', { id: 'ws-user' }))).toBe(true);
    expect(await passes(guard, wsOperation('198.51.100.9', { id: 'ws-user' }))).toBe(false);
    // Another user behind the same address has a limit of its own
    expect(await passes(guard, wsOperation('198.51.100.9', { id: 'other-user' }))).toBe(true);
  });

  it('counts a WebSocket operation without a user by the address of its upgrade request', async () => {
    const guard = await addresslessGuard();
    expect(await passes(guard, wsOperation('198.51.100.10'))).toBe(true);
    expect(await passes(guard, wsOperation('198.51.100.10'))).toBe(false);
    expect(await passes(guard, wsOperation('198.51.100.11'))).toBe(true);
  });

  it('does not count a call without any request (a request-less agent call)', async () => {
    const guard = await addresslessGuard();
    for (let i = 0; i < 3; i++) {
      expect(await passes(guard, contextOf('ai', [{}, { caller: { user: { id: 'agent' } } }]))).toBe(true);
    }
  });
});

// =====================================================================================================================
// The database storage's state machine, on a store that matches the filters it uses
// =====================================================================================================================

/** Matches the subset of filters CoreDatabaseThrottlerStorage writes: equality, $gt, $lte, $or */
function matches(record: Record<string, any>, where: Record<string, any>): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (field === '$or') {
      return (condition as Record<string, any>[]).some((branch) => matches(record, branch));
    }
    const value = record[field];
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      if ('$gt' in condition && !(new Date(value).getTime() > new Date(condition.$gt).getTime())) {
        return false;
      }
      if ('$lte' in condition && !(new Date(value).getTime() <= new Date(condition.$lte).getTime())) {
        return false;
      }
      return true;
    }
    return value === condition;
  });
}

function memoryStore(failing = false) {
  const records: Array<Record<string, any>> = [];
  let seq = 0;
  const check = () => {
    if (failing) {
      throw new Error('connection refused');
    }
  };
  const store = {
    async findOne(where: Record<string, any>) {
      check();
      const found = records.find((record) => matches(record, where));
      return found ? { ...found } : null;
    },
    async insert(record: Record<string, any>) {
      check();
      if (records.some((existing) => existing.key === record.key)) {
        throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      }
      const stored = { ...record, id: String(++seq) };
      records.push(stored);
      return { ...stored };
    },
    records,
    async updateOne(where: Record<string, any>, update: Record<string, any>) {
      check();
      const found = records.find((record) => matches(record, where));
      if (!found) {
        return null;
      }
      for (const [field, by] of Object.entries(update.$inc ?? {})) {
        found[field] = (found[field] ?? 0) + (by as number);
      }
      Object.assign(found, update.$set ?? {});
      return { ...found };
    },
  };
  return store;
}

describe('CoreDatabaseThrottlerStorage', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('counts a fixed window, blocks over the limit and starts a new window after the block', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-27T10:00:00Z'), toFake: ['Date'] });
    const store = memoryStore();
    const storage = new CoreDatabaseThrottlerStorage(store as any);
    const hit = () => storage.increment('client', 60_000, 2, 30_000, 'default');

    expect(await hit()).toEqual({ isBlocked: false, timeToBlockExpire: 0, timeToExpire: 60, totalHits: 1 });
    expect((await hit()).totalHits).toBe(2);
    const refused = await hit();
    expect(refused).toMatchObject({ isBlocked: true, timeToBlockExpire: 30, totalHits: 3 });
    // While blocked nothing is counted
    expect(await hit()).toMatchObject({ isBlocked: true, totalHits: 3 });
    expect(store.records[0].hits).toBe(3);

    vi.setSystemTime(new Date('2026-11-27T10:00:31Z'));
    // The block ended inside the window: a new window, as @nestjs/throttler's own storage does
    expect(await hit()).toMatchObject({ isBlocked: false, totalHits: 1 });

    vi.setSystemTime(new Date('2026-11-27T10:02:00Z'));
    expect(await hit()).toMatchObject({ isBlocked: false, timeToExpire: 60, totalHits: 1 });
    expect(store.records).toHaveLength(1);
  });

  it('keeps the counters of two throttlers and two clients apart', async () => {
    const storage = new CoreDatabaseThrottlerStorage(memoryStore() as any);
    await storage.increment('a', 60_000, 1, 60_000, 'default');
    expect((await storage.increment('a', 60_000, 1, 60_000, 'default')).isBlocked).toBe(true);
    expect((await storage.increment('a', 60_000, 1, 60_000, 'long')).isBlocked).toBe(false);
    expect((await storage.increment('b', 60_000, 1, 60_000, 'default')).isBlocked).toBe(false);
  });

  it('counts concurrent requests of two instances exactly, a duplicate insert included', async () => {
    const store = memoryStore();
    const first = new CoreDatabaseThrottlerStorage(store as any);
    const second = new CoreDatabaseThrottlerStorage(store as any);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).increment('shared', 60_000, 5, 60_000, 'default')),
    );
    expect(results.filter((result) => !result.isBlocked)).toHaveLength(5);
    expect(store.records).toHaveLength(1);
  });

  /**
   * @regression   DEV-4431 — an unreachable database must neither answer the limited routes with 500 nor switch the
   *   limit off.
   * @seen-failing Return `{ isBlocked: false, … }` from the catch of CoreSharedThrottlerStorage.increment() in
   *   src/core/modules/throttler/core-throttler.storages.ts — registered as mutation
   *   `throttler-outage-allows-everything` in tests/regression-mutations.json.
   */
  it('falls back to counting in memory while the database cannot be reached', async () => {
    const storage = new CoreDatabaseThrottlerStorage(memoryStore(true) as any);
    const error = vi.spyOn((storage as any).logger, 'error').mockImplementation(() => undefined);
    try {
      expect((await storage.increment('c', 60_000, 1, 60_000, 'default')).isBlocked).toBe(false);
      expect((await storage.increment('c', 60_000, 1, 60_000, 'default')).isBlocked).toBe(true);
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
      storage.onApplicationShutdown();
    }
  });
});
