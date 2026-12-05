import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DiskHealthIndicator,
  type DiskHealthIndicatorOptions,
  HealthCheckResult,
  HealthCheckService,
  HealthIndicatorService,
  MemoryHealthIndicator,
  MongooseHealthIndicator,
  type MongoosePingCheckSettings,
} from '@nestjs/terminus';

import { getBuildInfo } from '../../common/helpers/meta.helper.js';
import { InjectConnection } from '../../common/persistence/mongo/mongoose-compat.js';
import { getPersistenceRuntime } from '../../common/persistence/persistence-runtime.registry.js';
import { ConfigService } from '../../common/services/config.service.js';

/**
 * How long a database ping (MongoDB and every SQL source) may take before the health check reports the database as
 * down, unless `healthCheck.configs.database.options.timeout` sets another value.
 *
 * 2 s, not the former 300 ms (MongoDB) / 1000 ms (SQL): the MongoDB ping waits for the driver's server selection
 * (see {@link CoreHealthCheckService.pingMongoDb}), which rides out a replica set that briefly sees no primary; a
 * single slow round trip to a managed database outside the cluster must not report it down either. 2 s still fails a
 * database that does not answer and stays below the readiness probe timeout of the lt charts (3 s).
 */
export const DEFAULT_DATABASE_PING_TIMEOUT_MS = 2000;

/** The part of a Mongoose connection the health check's MongoDB ping uses */
export interface IHealthCheckMongoConnection {
  db?: { command(command: Record<string, unknown>): Promise<unknown> } | null;
}

/**
 * Core health check service
 * Inspired by https://mobileappcircular.com/marketplace-backend-creating-a-health-check-endpoint-in-nestjs-app-using-terminus-25727e96c7d2
 */
@Injectable()
export class CoreHealthCheckService {
  constructor(
    protected config: ConfigService,
    // Explicit token: a union type gives Nest no class to inject; `null` where no MongoDB is configured (module factory)
    @Inject(MongooseHealthIndicator) protected db: MongooseHealthIndicator | null,
    protected disk: DiskHealthIndicator,
    protected health: HealthCheckService,
    protected memory: MemoryHealthIndicator,
    @Optional() protected indicators?: HealthIndicatorService,
  ) {}

  /**
   * The application's Mongoose connection for the MongoDB ping (12.6.19); `null` where no MongoDB is configured.
   * Injected as a property, so a project subclass with its own constructor receives it too.
   */
  @Optional()
  @InjectConnection()
  protected mongoConnection?: IHealthCheckMongoConnection | null;

  healthCheck(): Promise<HealthCheckResult> {
    const healthIndicatorFunctions = [];
    // The MongoDB ping where MongoDB is configured — a project on PostgreSQL alone has no MongoDB to ping
    if (this.db && this.config.get<boolean>('healthCheck.configs.database.enabled')) {
      const db = this.db;
      healthIndicatorFunctions.push(() => {
        // `timeout` stays part of the config contract, but @nestjs/terminus 12 deprecated it on the
        // indicator in favour of `.withTimeout()` on the returned attempt — translate it here, so the
        // configuration keeps working once the option is gone from the indicator.
        const {
          connection,
          timeout = DEFAULT_DATABASE_PING_TIMEOUT_MS,
          ...options
        } = this.config.get<MongoosePingCheckSettings>('healthCheck.configs.database.options') ?? {};
        const key = this.config.get<string>('healthCheck.configs.database.key') ?? 'database';
        const target: IHealthCheckMongoConnection | null | undefined = connection ?? this.mongoConnection;
        if (!this.indicators || !target) {
          // A subclass constructed without the HealthIndicatorService, or without the injected connection: Terminus'
          // own check, with its readyState gate (see pingMongoDb)
          return db.pingCheck(key, { connection, ...options }).withTimeout(timeout);
        }
        return this.indicators
          .check(key)
          .attempt(() => this.pingMongoDb(target))
          .withTimeout(timeout);
      });
    }
    if (this.config.get<boolean>('healthCheck.configs.database.enabled')) {
      // Every SQL source answers on its own key, next to the MongoDB ping: `<key>:<source>` (`database:default`). A
      // database the application cannot reach is down, whichever one it is
      const key = this.config.get<string>('healthCheck.configs.database.key') ?? 'database';
      const timeout =
        this.config.get<MongoosePingCheckSettings>('healthCheck.configs.database.options')?.timeout ??
        DEFAULT_DATABASE_PING_TIMEOUT_MS;
      for (const source of getPersistenceRuntime()?.sqlSources() ?? []) {
        if (this.indicators) {
          healthIndicatorFunctions.push(() =>
            this.indicators
              .check(`${key}:${source.name}`)
              .attempt(() => source.ping())
              .withTimeout(timeout),
          );
        }
      }
    }
    if (this.config.get<boolean>('healthCheck.configs.memoryHeap.enabled')) {
      healthIndicatorFunctions.push(() =>
        this.memory.checkHeap(
          this.config.get<string>('healthCheck.configs.memoryHeap.key') ?? 'memoryHeap',
          // memory in bytes (4GB default)
          this.config.get<number>('healthCheck.configs.memoryHeap.heapUsedThreshold') ?? 4 * 1024 * 1024 * 1024,
        ),
      );
    }
    if (this.config.get<boolean>('healthCheck.configs.memoryRss.enabled')) {
      healthIndicatorFunctions.push(() =>
        this.memory.checkRSS(
          this.config.get<string>('healthCheck.configs.memoryRss.key') ?? 'memoryRss',
          // memory in bytes (4GB default)
          this.config.get<number>('healthCheck.configs.memoryRss.rssThreshold') ?? 4 * 1024 * 1024 * 1024,
        ),
      );
    }
    if (this.config.get<boolean>('healthCheck.configs.storage.enabled')) {
      healthIndicatorFunctions.push(() =>
        this.disk.checkStorage(
          this.config.get<string>('healthCheck.configs.storage.key') ?? 'storage',
          this.config.get<DiskHealthIndicatorOptions>('healthCheck.configs.storage.options') ?? {
            path: '/',
            thresholdPercent: 0.8,
          },
        ),
      );
    }
    // Build identity (commit / version / env) — always reported as "up", so it
    // surfaces under `info`/`details` without ever affecting the overall health
    // status. Lets ops/monitoring detect a drifted or stale container after a
    // partial rollout (the same commit-SHA signal the admin UI compares). The
    // commit is baked into the image at build time (APP_VERSION_COMMIT, fed from
    // the CI commit SHA); `version`/`env` come from the config. Opt out with
    // `healthCheck.configs.build.enabled: false`.
    if (this.config.get<boolean>('healthCheck.configs.build.enabled') !== false) {
      const build = getBuildInfo({ env: this.config.get<string>('env'), version: this.config.get<string>('version') });
      healthIndicatorFunctions.push(async () => ({ build: { ...build, status: 'up' as const } }));
    }

    return this.health.check(healthIndicatorFunctions);
  }

  /**
   * Pings the MongoDB the application uses (12.6.19): a real `ping` command, bounded by the check's timeout.
   *
   * Deliberately WITHOUT the `readyState` gate of Terminus' `MongooseHealthIndicator`, which reports "down" before it
   * pings whenever the connection's `readyState` is not 1. Mongoose sets `disconnected` as soon as the driver's
   * topology briefly sees no primary (a replica set without `ReplicaSetWithPrimary`, a single server turning
   * `Unknown`): one lost heartbeat is enough, while the database answers in milliseconds and the application's own
   * queries just wait for the driver's server selection. On a cluster with managed MongoDB replica sets that gate
   * produced far more than 95 % of all "database down" alarms. Here the ping waits for server selection the same way,
   * so the check reports down only when the database does not answer within the timeout.
   *
   * @param connection The Mongoose connection (`healthCheck.configs.database.options.connection` or the injected one)
   */
  protected async pingMongoDb(connection: IHealthCheckMongoConnection): Promise<void> {
    if (!connection.db) {
      // Not connected yet (the initial connect is still running) or never connected
      throw new Error('Not connected to database');
    }
    await connection.db.command({ ping: 1 });
  }
}
