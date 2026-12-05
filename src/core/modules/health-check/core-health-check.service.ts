import { Injectable, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import {
  DiskHealthIndicator,
  HealthCheckResult,
  HealthCheckService,
  HealthIndicatorService,
  MemoryHealthIndicator,
  MongooseHealthIndicator,
} from '@nestjs/terminus';
import type { MongoosePingCheckSettings } from '@nestjs/terminus/dist/health-indicator/database/mongoose.health.js';
import type { DiskHealthIndicatorOptions } from '@nestjs/terminus/dist/health-indicator/disk/disk-health-options.type.js';

import { getBuildInfo } from '../../common/helpers/meta.helper';
import { ConfigService } from '../../common/services/config.service';

/**
 * How long the MongoDB ping may take before the health check reports the database as down, unless
 * `healthCheck.configs.database.options.timeout` sets another value (11.46.11; before: 300 ms without options, 1000 ms
 * with options but no `timeout`). The ping waits for the driver's server selection (see
 * {@link CoreHealthCheckService.pingMongoDb}), which rides out a replica set that briefly sees no primary; 2 s still
 * fails a database that does not answer and stays below the readiness probe timeout of the lt charts (3 s).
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
    protected db: MongooseHealthIndicator,
    protected disk: DiskHealthIndicator,
    protected health: HealthCheckService,
    protected memory: MemoryHealthIndicator,
  ) {}

  /**
   * The application's Mongoose connection for the MongoDB ping (11.46.11). Injected as a property, so a project
   * subclass with its own constructor receives it too.
   */
  @Optional()
  @InjectConnection()
  protected mongoConnection?: IHealthCheckMongoConnection | null;

  healthCheck(): Promise<HealthCheckResult> {
    const healthIndicatorFunctions = [];
    if (this.config.get<boolean>('healthCheck.configs.database.enabled')) {
      healthIndicatorFunctions.push(() =>
        this.mongoPingCheck(
          this.config.get<string>('healthCheck.configs.database.key') ?? 'database',
          this.config.get<MongoosePingCheckSettings>('healthCheck.configs.database.options') ?? {},
        ),
      );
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
   * The MongoDB indicator (11.46.11): up when the database answers a real `ping` within the timeout.
   *
   * Replaces Terminus' `MongooseHealthIndicator.pingCheck()`, which in Terminus 11 does not ping at all: it reports
   * up when the connection's `readyState` is 1 and down otherwise. Mongoose sets `disconnected` as soon as the
   * driver's topology briefly sees no primary (a replica set without `ReplicaSetWithPrimary`, a single server turning
   * `Unknown`): one lost heartbeat is enough, while the database answers in milliseconds and the application's own
   * queries just wait for the driver's server selection. On a cluster with managed MongoDB replica sets that produced
   * far more than 95 % of all "database down" alarms. Falls back to Terminus' check when no connection is available.
   */
  protected async mongoPingCheck(key: string, options: MongoosePingCheckSettings) {
    const connection: IHealthCheckMongoConnection | null | undefined = options.connection ?? this.mongoConnection;
    if (!connection) {
      return this.db.pingCheck(key, { timeout: DEFAULT_DATABASE_PING_TIMEOUT_MS, ...options });
    }
    const timeout = options.timeout || DEFAULT_DATABASE_PING_TIMEOUT_MS;
    const check = new HealthIndicatorService().check(key);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.pingMongoDb(connection),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout of ${timeout}ms exceeded`)), timeout);
        }),
      ]);
    } catch (error) {
      return check.down({ message: (error as Error)?.message ?? String(error) });
    } finally {
      clearTimeout(timer);
    }
    return check.up();
  }

  /**
   * Pings the MongoDB the application uses: a real `ping` command that waits for the driver's server selection like
   * any query — deliberately without a `readyState` check (see {@link mongoPingCheck}).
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
