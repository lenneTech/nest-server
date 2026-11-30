/**
 * The rate limit of a project's routes (`throttler`, DEV-4431) on the assembled stack, for each storage: in memory, in
 * the database (MongoDB in the `e2e` project, PostgreSQL in the `postgres` project — the counter model follows
 * `database` like every model) and in Redis.
 *
 * Each describe boots the reference server's module layout (legacy auth and Better-Auth, both role guards) with a
 * controller and a resolver of its own, so what is checked is what a project gets: the route answers 429 with
 * `Retry-After` over the limit, the client behind the proxy is counted (trust proxy), the guard runs before the role
 * guards (an over-limit client of a protected route gets 429, not another 401), and GraphQL operations are limited
 * too. The database and Redis describes count with two storage instances against the same store, as two replicas do.
 *
 * Needs the Redis test container (port 6380, started by tests/global-setup.ts) for its Redis describe.
 */
import { Controller, Get, Module } from '@nestjs/common';
import { Query, Resolver } from '@nestjs/graphql';
import { ScheduleModule } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import { getStorageToken } from '@nestjs/throttler';
import { PubSub } from 'graphql-subscriptions';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreModule, RoleEnum, Roles, Throttle } from '../src';
import envConfig from '../src/config.env';
import type { IServerOptions } from '../src/core/common/interfaces/server-options.interface';
import { getStoreToken } from '../src/core/common/persistence/persistence.tokens';
import { Any } from '../src/core/common/scalars/any.scalar';
import { DateScalar } from '../src/core/common/scalars/date.scalar';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar';
import { ConfigService } from '../src/core/common/services/config.service';
import { CoreRedisService } from '../src/core/common/services/core-redis.service';
import { CoreAuthService } from '../src/core/modules/auth/services/core-auth.service';
import { CoreBetterAuthModule } from '../src/core/modules/better-auth/core-better-auth.module';
import { ErrorCode } from '../src/core/modules/error-code/error-codes';
import { THROTTLER_COUNTER_MODEL } from '../src/core/modules/throttler/core-throttler.constants';
import {
  CoreDatabaseThrottlerStorage,
  CoreRedisThrottlerStorage,
} from '../src/core/modules/throttler/core-throttler.storages';
import { AuthModule } from '../src/server/modules/auth/auth.module';
import { BetterAuthModule } from '../src/server/modules/better-auth/better-auth.module';
import { deriveTestDbUri } from './db-lifecycle.reporter';

const REDIS = { host: process.env.REDIS_HOST ?? '127.0.0.1', port: Number(process.env.REDIS_PORT ?? 6380) };

@Controller('throttle-test')
class ThrottleTestController {
  @Get('open')
  @Roles(RoleEnum.S_EVERYONE)
  open() {
    return { ok: true };
  }

  @Get('limited')
  @Roles(RoleEnum.S_EVERYONE)
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  limited() {
    return { ok: true };
  }

  @Get('protected')
  @Roles(RoleEnum.S_USER)
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  protectedRoute() {
    return { ok: true };
  }
}

@Resolver()
class ThrottleTestResolver {
  @Query(() => Boolean)
  @Roles(RoleEnum.S_EVERYONE)
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  throttleTestQuery(): boolean {
    return true;
  }
}

interface IThrottlerApp {
  app: any;
  close(): Promise<void>;
}

async function bootThrottlerApp(suffix: string, extra: Partial<IServerOptions>): Promise<IThrottlerApp> {
  CoreBetterAuthModule.reset();
  const config = {
    ...envConfig,
    hub: false,
    mongoose: { ...envConfig.mongoose, uri: deriveTestDbUri(`throttler-${suffix}`) },
    trustProxy: 1,
    ...extra,
  } as IServerOptions;
  ConfigService.setConfig(config as any, { reInit: true });

  @Module({
    controllers: [ThrottleTestController],
    imports: [
      CoreModule.forRoot(CoreAuthService, AuthModule.forRoot(config.jwt), config),
      ScheduleModule.forRoot(),
      AuthModule.forRoot(config.jwt),
      BetterAuthModule.forRoot({}),
    ],
    providers: [Any, DateScalar, JSONScalar, ThrottleTestResolver, { provide: 'PUB_SUB', useValue: new PubSub() }],
  })
  class ThrottlerTestModule {}

  const fixture: TestingModule = await Test.createTestingModule({ imports: [ThrottlerTestModule] }).compile();
  const app = fixture.createNestApplication();
  await app.init();
  return {
    app,
    async close() {
      await app.close();
      CoreBetterAuthModule.reset();
    },
  };
}

/** A client address of its own per call, so the cases do not share a bucket */
let clientCounter = 0;
function nextClient(): string {
  clientCounter += 1;
  return `198.51.100.${clientCounter}`;
}

/** The cases every storage must pass */
function throttlerContract(label: string, boot: () => Promise<IThrottlerApp>) {
  describe(`throttler with ${label} storage`, () => {
    let setup: IThrottlerApp;
    const from = (path: string, ip: string) =>
      request(setup.app.getHttpServer()).get(`/throttle-test/${path}`).set('X-Forwarded-For', ip);

    beforeAll(async () => {
      setup = await boot();
    });

    afterAll(async () => {
      await setup?.close();
    });

    it('answers 429 with Retry-After over the limit of a decorated route', async () => {
      const ip = nextClient();
      const first = await from('limited', ip);
      expect(first.status).toBe(200);
      expect(first.headers['x-ratelimit-remaining']).toBe('1');
      expect((await from('limited', ip)).status).toBe(200);

      const refused = await from('limited', ip);
      expect(refused.status).toBe(429);
      expect(refused.body.message).toBe(ErrorCode.RATE_LIMIT_EXCEEDED);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    });

    it('leaves a route without @Throttle() alone', async () => {
      const ip = nextClient();
      for (let i = 0; i < 5; i++) {
        const res = await from('open', ip);
        expect(res.status).toBe(200);
        expect(res.headers['x-ratelimit-limit']).toBeUndefined();
      }
    });

    it('counts each client behind the proxy on its own', async () => {
      const ip = nextClient();
      for (let i = 0; i < 3; i++) {
        await from('limited', ip);
      }
      expect((await from('limited', ip)).status).toBe(429);
      expect((await from('limited', nextClient())).status).toBe(200);
    });

    it('refuses an over-limit client before the role guards answer 401', async () => {
      const ip = nextClient();
      expect((await from('protected', ip)).status).toBe(401);
      expect((await from('protected', ip)).status).toBe(401);
      expect((await from('protected', ip)).status).toBe(429);
    });

    it('limits a GraphQL operation and answers it with 429', async () => {
      const ip = nextClient();
      const query = () =>
        request(setup.app.getHttpServer())
          .post('/graphql')
          .set('X-Forwarded-For', ip)
          .send({ query: '{ throttleTestQuery }' });
      expect((await query()).body.data).toEqual({ throttleTestQuery: true });
      expect((await query()).body.data).toEqual({ throttleTestQuery: true });
      const refused = await query();
      expect(refused.body.data).toBeNull();
      expect(JSON.stringify(refused.body.errors)).toContain('LTNS_0020');
      expect(refused.headers['retry-after']).toBeDefined();
    });
  });
}

throttlerContract('memory', () => bootThrottlerApp('memory', { throttler: {} }));

throttlerContract('database', () => bootThrottlerApp('database', { throttler: { storage: 'database' } }));

throttlerContract('redis', () =>
  bootThrottlerApp('redis', {
    redis: { ...REDIS, keyPrefix: `throttler-e2e-${process.pid}-${Date.now()}` },
    throttler: {},
  }),
);

describe('throttler storages shared by two replicas', () => {
  /** 20 concurrent requests of one client, alternating between two storage instances: exactly `limit` pass */
  async function countConcurrently(first: any, second: any, key: string): Promise<number> {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second).increment(key, 60_000, 5, 60_000, 'default')),
    );
    return results.filter((result) => !result.isBlocked).length;
  }

  describe('database', () => {
    let setup: IThrottlerApp;

    beforeAll(async () => {
      setup = await bootThrottlerApp('database-replicas', { throttler: { storage: 'database' } });
    });

    afterAll(async () => {
      await setup?.close();
    });

    /**
     * @regression   DEV-4431 — the database storage is the one that counts exactly across replicas without Redis;
     *   a read-then-write per hit lets two replicas count on the strength of one read.
     * @seen-failing Replace the conditional `$inc` of CoreDatabaseThrottlerStorage.incrementShared() in
     *   src/core/modules/throttler/core-throttler.storages.ts by a read and a write — registered as mutation
     *   `throttler-database-read-then-write` in tests/regression-mutations.json.
     */
    it('counts concurrent requests of two instances against one record', async () => {
      const store = setup.app.get(getStoreToken(THROTTLER_COUNTER_MODEL), { strict: false });
      expect(setup.app.get(getStorageToken(), { strict: false })).toBeInstanceOf(CoreDatabaseThrottlerStorage);
      // On the database the run routes the models to: PostgreSQL in the `postgres` project, MongoDB otherwise
      expect(store.driver).toBe(process.env.NSC__DATABASE__URL ? 'postgres' : 'mongodb');
      const first = new CoreDatabaseThrottlerStorage(store);
      const second = new CoreDatabaseThrottlerStorage(store);
      const key = `replicas-${Date.now()}`;
      expect(await countConcurrently(first, second, key)).toBe(5);
      expect(await store.count({ key: `default:${key}` })).toBe(1);
    });

    it('stores what the HTTP route counts in the shared table', async () => {
      const store = setup.app.get(getStoreToken(THROTTLER_COUNTER_MODEL), { strict: false });
      const before = await store.count({});
      await request(setup.app.getHttpServer()).get('/throttle-test/limited').set('X-Forwarded-For', nextClient());
      expect(await store.count({})).toBe(before + 1);
    });
  });

  describe('redis', () => {
    let setup: IThrottlerApp;

    beforeAll(async () => {
      setup = await bootThrottlerApp('redis-replicas', {
        redis: { ...REDIS, keyPrefix: `throttler-e2e-replicas-${process.pid}-${Date.now()}` },
        throttler: {},
      });
    });

    afterAll(async () => {
      await setup?.close();
    });

    it('counts concurrent requests of two instances against one Redis key', async () => {
      const redisService = setup.app.get(CoreRedisService);
      expect(setup.app.get(getStorageToken(), { strict: false })).toBeInstanceOf(CoreRedisThrottlerStorage);
      const first = new CoreRedisThrottlerStorage(redisService);
      const second = new CoreRedisThrottlerStorage(redisService);
      expect(await countConcurrently(first, second, `replicas-${Date.now()}`)).toBe(5);
    });
  });
});
