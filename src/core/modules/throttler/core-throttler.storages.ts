import { Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorage } from '@nestjs/throttler';

import type { DataStore, StoredRecord } from '../../common/persistence/data-store.interface.js';
import type { CoreRedisService } from '../../common/services/core-redis.service.js';

/** What `ThrottlerStorage.increment()` answers (`@nestjs/throttler`'s `ThrottlerStorageRecord`) */
export interface ThrottlerHit {
  isBlocked: boolean;
  /** Seconds until the client may send again; `0` while it is not blocked */
  timeToBlockExpire: number;
  /** Seconds until the window ends */
  timeToExpire: number;
  totalHits: number;
}

/** A record of the database storage (`ThrottlerCounterSchema`) */
export interface ThrottlerCounterRecord {
  blocked: boolean;
  blockedUntil: Date;
  expiresAt: Date;
  hits: number;
  key: string;
  windowEndsAt: Date;
}

/** Milliseconds → whole seconds, at least 1 (a `Retry-After: 0` would tell the client to retry at once) */
function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function time(value: Date | number | string | undefined): number {
  return value === undefined || value === null ? 0 : new Date(value).getTime();
}

/**
 * The part both shared storages have in common: while the shared store cannot be reached, the counters fall back to
 * `@nestjs/throttler`'s own in-memory storage, and each transition is logged once. Neither of the alternatives is
 * acceptable for a rate limit: letting the error escape answers every limited route with a 500 for the duration of an
 * outage, and swallowing it into "allowed" switches the protection off exactly when somebody may be hammering the
 * route. The cost of the fallback is the one of `storage: 'memory'`: each replica counts for itself meanwhile.
 */
export abstract class CoreSharedThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  protected readonly fallback = new ThrottlerStorageService();
  protected degraded = false;
  protected readonly logger = new Logger(this.constructor.name);

  /** Human-readable name of the shared store, for the log lines */
  protected abstract readonly storeLabel: string;

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerHit> {
    try {
      const hit = await this.incrementShared(`${throttlerName}:${key}`, ttl, limit, blockDuration);
      if (this.degraded) {
        this.degraded = false;
        this.logger.log(`Rate limit counters are shared through ${this.storeLabel} again`);
      }
      return hit;
    } catch (error) {
      if (!this.degraded) {
        this.degraded = true;
        this.logger.error(
          `Rate limit counters unavailable in ${this.storeLabel}: ${(error as Error)?.message ?? error}. ` +
            'Counting per replica in memory until it answers again.',
        );
      }
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }

  onApplicationShutdown(): void {
    this.fallback.onApplicationShutdown();
  }

  /** Count one hit of `key` (throttler name and client) in the shared store */
  protected abstract incrementShared(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerHit>;
}

/**
 * The database storage (`throttler.storage: 'database'`): the counters in the project's database through the
 * persistence layer, so every replica counts against the same record — exact across replicas without Redis, on
 * MongoDB and on SQL.
 *
 * A fixed window per throttler and client. Every step is ONE atomic statement of the store port (`updateOne` is
 * MongoDB's `findOneAndUpdate`, on SQL one `UPDATE … RETURNING`), so two replicas never count on the strength of one
 * read:
 *
 * 1. a live, unblocked window: `$inc` the hits;
 * 2. a blocked client: answer the block without counting;
 * 3. no record, an ended window or an ended block: start a new window — conditional on the state that was read, and
 *    an insert for a new client, whose unique `key` turns a concurrent second insert into a retry.
 *
 * Over the limit the record is blocked for `blockDuration`; after the block a new window begins, as in
 * `@nestjs/throttler`'s own storage. The windows are measured with each replica's clock: replicas whose clocks differ by
 * a few seconds end a window a few seconds apart, never count twice.
 */
export class CoreDatabaseThrottlerStorage extends CoreSharedThrottlerStorage {
  protected readonly storeLabel = 'the database';

  /** How often a step is retried when concurrent requests changed the record in between */
  protected maxAttempts = 5;

  constructor(protected readonly store: DataStore<ThrottlerCounterRecord>) {
    super();
  }

  protected async incrementShared(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerHit> {
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const now = Date.now();
      const nowDate = new Date(now);

      const counted = await this.store.updateOne(
        { blocked: false, key, windowEndsAt: { $gt: nowDate } },
        { $inc: { hits: 1 } },
      );
      if (counted) {
        return this.afterCount(counted, now, limit, blockDuration);
      }

      const current = await this.store.findOne({ key });
      if (current?.blocked && time(current.blockedUntil) > now) {
        const remaining = time(current.blockedUntil) - now;
        return {
          isBlocked: true,
          timeToBlockExpire: seconds(remaining),
          timeToExpire: seconds(Math.max(remaining, time(current.windowEndsAt) - now)),
          totalHits: Math.max(current.hits ?? 0, limit + 1),
        };
      }

      const windowEndsAt = new Date(now + ttl);
      const fresh = { blocked: false, blockedUntil: nowDate, expiresAt: windowEndsAt, hits: 1, windowEndsAt };
      if (current) {
        const renewed = await this.store.updateOne(
          {
            $or: [
              { blocked: false, windowEndsAt: { $lte: nowDate } },
              { blocked: true, blockedUntil: { $lte: nowDate } },
            ],
            key,
          },
          { $set: fresh },
        );
        if (renewed) {
          return this.afterCount(renewed, now, limit, blockDuration);
        }
        continue;
      }
      try {
        return await this.afterCount(await this.store.insert({ key, ...fresh }), now, limit, blockDuration);
      } catch (error) {
        if ((error as { code?: unknown })?.code !== 11000) {
          throw error;
        }
        // Another replica created the record in between: count against it
      }
    }
    throw new Error(`the counter ${key} kept changing under concurrent requests`);
  }

  /** The answer for a counted hit — and the block, when the hit went over the limit */
  protected async afterCount(
    record: StoredRecord<ThrottlerCounterRecord>,
    now: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerHit> {
    const windowLeft = time(record.windowEndsAt) - now;
    const hit: ThrottlerHit = {
      isBlocked: false,
      timeToBlockExpire: 0,
      timeToExpire: seconds(windowLeft),
      totalHits: record.hits,
    };
    if (record.hits <= limit) {
      return hit;
    }
    if (blockDuration <= 0) {
      // No block: refused until the window ends
      return { ...hit, isBlocked: true, timeToBlockExpire: hit.timeToExpire };
    }
    const blockedUntil = new Date(now + blockDuration);
    await this.store.updateOne(
      { blocked: false, key: record.key },
      {
        $set: {
          blocked: true,
          blockedUntil,
          expiresAt: new Date(Math.max(time(record.windowEndsAt), blockedUntil.getTime())),
        },
      },
    );
    return { ...hit, isBlocked: true, timeToBlockExpire: seconds(blockDuration) };
  }
}

/**
 * Atomic hit with block, in one round trip. Fixed window, the semantics of the database storage.
 *
 * ```
 * KEYS[1] hits of the current window   KEYS[2] block marker
 * ARGV[1] window (ms)   ARGV[2] limit   ARGV[3] block duration (ms)
 * ```
 *
 * Returns `[totalHits, windowMs, blocked, blockMs]`.
 */
const THROTTLER_HIT_SCRIPT = `
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local block = tonumber(ARGV[3])
local blockTtl = redis.call('PTTL', KEYS[2])
if blockTtl > 0 then
  return {limit + 1, blockTtl, 1, blockTtl}
end
local hits = redis.call('INCR', KEYS[1])
local windowTtl = redis.call('PTTL', KEYS[1])
if hits == 1 or windowTtl < 0 then
  redis.call('PEXPIRE', KEYS[1], ttl)
  windowTtl = ttl
end
if hits > limit then
  if block > 0 then
    redis.call('SET', KEYS[2], '1', 'PX', block)
    redis.call('DEL', KEYS[1])
    return {hits, windowTtl, 1, block}
  end
  return {hits, windowTtl, 1, windowTtl}
end
return {hits, windowTtl, 0, 0}
`;

/** Name the script is registered under via ioredis `defineCommand` */
const THROTTLER_HIT_COMMAND = 'ltThrottlerHit';

/**
 * The Redis storage (`throttler.storage: 'redis'`, the default when `redis` is configured): the counters in the
 * shared Redis under `<keyPrefix>:throttler:…`, exact across replicas. Every key carries its window or block as TTL,
 * so there is nothing to clean up.
 */
export class CoreRedisThrottlerStorage extends CoreSharedThrottlerStorage {
  protected readonly storeLabel = 'Redis';

  /** Clients the script is registered on (`defineCommand` is per connection) */
  protected readonly prepared = new WeakSet<object>();

  constructor(protected readonly redisService: CoreRedisService) {
    super();
  }

  protected async incrementShared(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
  ): Promise<ThrottlerHit> {
    const client = this.redisService.getClient() as any;
    const args = [
      this.redisService.key('throttler', key),
      this.redisService.key('throttler', key, 'block'),
      Math.max(1, Math.ceil(ttl)),
      limit,
      Math.max(0, Math.ceil(blockDuration)),
    ];
    let result: [number, number, number, number];
    if (typeof client.defineCommand === 'function') {
      if (!this.prepared.has(client)) {
        client.defineCommand(THROTTLER_HIT_COMMAND, { lua: THROTTLER_HIT_SCRIPT, numberOfKeys: 2 });
        this.prepared.add(client);
      }
      result = await client[THROTTLER_HIT_COMMAND](...args);
    } else {
      result = await client.eval(THROTTLER_HIT_SCRIPT, 2, ...args);
    }
    const [totalHits, windowMs, blocked, blockMs] = result.map(Number);
    return {
      isBlocked: blocked === 1,
      timeToBlockExpire: blocked === 1 ? seconds(blockMs) : 0,
      timeToExpire: seconds(windowMs),
      totalHits,
    };
  }
}
