import { DynamicModule, ExecutionContext, Module, Provider, Type } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { getOptionsToken, getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerModuleOptions, ThrottlerOptions } from '@nestjs/throttler';

import { CorePersistenceModule } from '../../common/persistence/core-persistence.module.js';
import type { DataStore } from '../../common/persistence/data-store.interface.js';
import { getStoreToken } from '../../common/persistence/persistence.tokens.js';
import { CoreRedisService } from '../../common/services/core-redis.service.js';
import type { ResolvedThrottlerConfig } from './core-throttler.config.js';
import { THROTTLER_COUNTER_MODEL } from './core-throttler.constants.js';
import { CoreThrottlerGuard, isThrottleDecorated } from './core-throttler.guard.js';
import { ThrottlerCounterSchema } from './core-throttler.models.js';
import {
  CoreDatabaseThrottlerStorage,
  CoreRedisThrottlerStorage,
  type ThrottlerCounterRecord,
} from './core-throttler.storages.js';

/** Options of `CoreThrottlerModule.forRoot()` */
export interface CoreThrottlerModuleOptions {
  /** `throttler` with its defaults applied (`resolveThrottlerConfig()`) */
  config: ResolvedThrottlerConfig;
  /** Custom guard (must extend CoreThrottlerGuard) */
  guard?: Type<CoreThrottlerGuard>;
}

/**
 * `@nestjs/throttler`'s module options from the resolved configuration. With `routes: 'decorated'` every throttler
 * skips the routes whose `@Throttle()` does not name it, so turning the feature on limits nothing but what a project
 * marked.
 */
export function buildThrottlerModuleOptions(config: ResolvedThrottlerConfig): Exclude<ThrottlerModuleOptions, any[]> {
  const throttlers: ThrottlerOptions[] = config.throttlers.map((throttler) => ({
    ...(throttler.blockDuration === undefined ? {} : { blockDuration: throttler.blockDuration }),
    limit: throttler.limit,
    name: throttler.name,
    ttl: throttler.ttl,
    ...(config.routes === 'decorated'
      ? { skipIf: (context: ExecutionContext) => !isThrottleDecorated(context, throttler.name) }
      : {}),
  }));
  return {
    errorMessage: config.errorMessage,
    ...(config.ignoreUserAgents?.length ? { ignoreUserAgents: config.ignoreUserAgents } : {}),
    ...(config.ipv6SubnetPrefix === undefined ? {} : { ipv6SubnetPrefix: config.ipv6SubnetPrefix }),
    setHeaders: config.setHeaders,
    throttlers,
  };
}

/**
 * Rate limit for a project's routes (`throttler` config, DEV-4431), on top of `@nestjs/throttler`.
 *
 * Registered automatically by `CoreModule.forRoot()` when `throttler` is configured — as the first import, so its guard
 * is the first global guard. Provides `@nestjs/throttler`'s option and storage tokens itself (a project must not import
 * `ThrottlerModule` next to it), the guard as `APP_GUARD`, and — only for `storage: 'database'` — the counter model,
 * which follows `database` like every other model.
 */
@Module({})
export class CoreThrottlerModule {
  static forRoot(options: CoreThrottlerModuleOptions): DynamicModule {
    const { config } = options;
    const storageProvider: Provider =
      config.storage === 'database'
        ? {
            inject: [getStoreToken(THROTTLER_COUNTER_MODEL)],
            provide: getStorageToken(),
            useFactory: (store: DataStore<ThrottlerCounterRecord>) => new CoreDatabaseThrottlerStorage(store),
          }
        : config.storage === 'redis'
          ? {
              inject: [CoreRedisService],
              provide: getStorageToken(),
              useFactory: (redisService: CoreRedisService) => new CoreRedisThrottlerStorage(redisService),
            }
          : { provide: getStorageToken(), useFactory: () => new ThrottlerStorageService() };

    return {
      exports: [getOptionsToken(), getStorageToken()],
      // Global, as ThrottlerModule is: a project's own guard subclass or service may inject the storage
      global: true,
      imports:
        config.storage === 'database'
          ? [CorePersistenceModule.forFeature([{ name: THROTTLER_COUNTER_MODEL, schema: ThrottlerCounterSchema }])]
          : [],
      module: CoreThrottlerModule,
      providers: [
        { provide: getOptionsToken(), useValue: buildThrottlerModuleOptions(config) },
        storageProvider,
        { provide: APP_GUARD, useClass: options.guard ?? CoreThrottlerGuard },
      ],
    };
  }
}
