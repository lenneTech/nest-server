import { Logger } from '@nestjs/common';

import { CRON_LOCK_COLLECTION, cronMongoLocks, defaultSqlLockStore } from '../persistence/infrastructure-locks.js';
import type { LockStore } from '../persistence/lock-store.interface.js';
import { getCronJobsInfrastructure } from './core-cron-jobs.registry.js';

import type { CoreRedisService } from './core-redis.service.js';

/**
 * The lease store of a framework job that must run on ONE replica per interval: Redis when configured, else the lease
 * table of the default SQL source, else `cron-locks` in MongoDB — the order of the cron leases. `undefined` without
 * any: the job then runs on every replica, which a job written for it tolerates (it only deletes what is past its
 * horizon, or claims what it works on atomically).
 *
 * The keys are prefixed with `namespace`, so the jobs sharing one lease store cannot collide.
 */
export async function frameworkJobLeaseStore(
  redisService: CoreRedisService | undefined,
  namespace: string,
): Promise<LockStore | undefined> {
  if (redisService?.enabled) {
    const client = redisService.getClient();
    const key = (name: string) => redisService.key('job-lock', namespace, name);
    return {
      release: async (name, owner) => {
        if ((await client.get(key(name))) !== owner) {
          return false;
        }
        await client.del(key(name));
        return true;
      },
      renew: async (name, owner, ttlSeconds) =>
        (await client.get(key(name))) === owner && (await client.expire(key(name), ttlSeconds)) === 1,
      tryAcquire: async (name, owner, ttlSeconds) =>
        (await client.set(key(name), owner, 'EX', ttlSeconds, 'NX')) === 'OK',
    };
  }
  const sqlLocks = await defaultSqlLockStore(namespace);
  if (sqlLocks) {
    return sqlLocks;
  }
  const connection = getCronJobsInfrastructure().connection;
  if (!connection?.db) {
    return undefined;
  }
  const locks = cronMongoLocks(connection.db.collection(CRON_LOCK_COLLECTION));
  const key = (name: string) => `${namespace}:${name}`;
  return {
    release: (name, owner) => locks.release(key(name), owner),
    renew: (name, owner, ttlSeconds) => locks.renew(key(name), owner, ttlSeconds),
    tryAcquire: (name, owner, ttlSeconds) => locks.tryAcquire(key(name), owner, ttlSeconds),
  };
}

/** Options of a {@link LeasedInterval} */
export interface LeasedIntervalOptions {
  /** How often the job runs */
  intervalMs: number;
  /** The lease store; `undefined` runs the job on every replica */
  lease: () => Promise<LockStore | undefined>;
  /** Lease name and log label */
  name: string;
  /** The work; a throw is logged and the job tried again at the next interval */
  run: () => Promise<unknown>;
}

/**
 * A framework job that runs at once and then every `intervalMs`, on one replica per run: it takes a lease for the
 * interval and never releases it, so the next run on any replica takes it once it expired. A run that is still busy
 * when the interval elapses is skipped, not queued. Fails open: a lease store that cannot be reached is logged and the
 * run tried again later. `stop()` waits for a running run, so a shutdown does not cut one off.
 */
export class LeasedInterval {
  protected readonly logger: Logger;
  protected readonly owner = `${process.pid}:${Math.random().toString(36).slice(2)}`;
  protected running?: Promise<unknown>;
  protected timer?: ReturnType<typeof setInterval>;

  constructor(protected readonly options: LeasedIntervalOptions) {
    this.logger = new Logger(options.name);
  }

  /** Run now and every interval; a second call is a no-op */
  start(): void {
    if (this.timer) {
      return;
    }
    // tick() cannot reject: leasedRun() logs every failure itself
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
    this.timer.unref?.();
  }

  /** Stop the timer and wait for a running run */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.running?.catch(() => undefined);
  }

  /** One run under the lease (also called by tests) */
  tick(): Promise<unknown> {
    this.running ??= this.leasedRun().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  protected async leasedRun(): Promise<void> {
    try {
      const locks = await this.options.lease();
      const ttlSeconds = Math.max(1, Math.floor(this.options.intervalMs / 1000));
      if (locks && !(await locks.tryAcquire(this.options.name, this.owner, ttlSeconds))) {
        return;
      }
      await this.options.run();
    } catch (error) {
      this.logger.warn(`${this.options.name} failed, trying again later: ${(error as Error)?.message ?? error}`);
    }
  }
}
