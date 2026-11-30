import { Logger } from '@nestjs/common';

import type { IServerOptions, IThrottler, IThrottlerLimit } from '../../common/interfaces/server-options.interface.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { THROTTLER_DEFAULTS, THROTTLER_STORAGE_KINDS } from './core-throttler.constants.js';

const logger = new Logger('CoreThrottler');

/** Where the counters live */
export type ThrottlerStorageKind = (typeof THROTTLER_STORAGE_KINDS)[number];

/** `throttler` with every default applied — what `CoreThrottlerModule` registers */
export interface ResolvedThrottlerConfig {
  errorMessage: string;
  ignoreUserAgents?: RegExp[];
  ipv6SubnetPrefix?: number;
  routes: 'all' | 'decorated';
  setHeaders: boolean;
  storage: ThrottlerStorageKind;
  throttlers: Array<Required<Pick<IThrottlerLimit, 'limit' | 'name' | 'ttl'>> & Pick<IThrottlerLimit, 'blockDuration'>>;
}

/**
 * Whether `throttler` switches the rate limit on: `true`, or an object without `enabled: false` (presence implies
 * enabled). Absent, `null`, `false` and `{ enabled: false }` leave everything as it was.
 */
export function isThrottlerEnabled(config: IServerOptions['throttler']): boolean {
  if (config === undefined || config === null || config === false) {
    return false;
  }
  return config === true || (typeof config === 'object' && config.enabled !== false);
}

/** Whether `redis` is configured and enabled — the rule `CoreRedisService` applies */
export function isRedisConfigured(redis: IServerOptions['redis']): boolean {
  if (redis === undefined || redis === null || redis === false) {
    return false;
  }
  return redis === true || (typeof redis === 'object' && redis.enabled !== false);
}

/** A positive finite number, or `undefined` */
function positive(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
}

/**
 * A number of `throttler` that must be positive: an invalid value falls back to the default with a warning. Never to
 * "no limit" — a typo in an environment variable must not switch the protection off — and never to `0`, which
 * `@nestjs/throttler` would read as "refuse every request".
 */
function positiveOrDefault(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null) {
    return fallback;
  }
  const number = positive(value);
  if (number === undefined) {
    logger.warn(`${label} must be a positive number, got ${JSON.stringify(value)} — using ${fallback}`);
    return fallback;
  }
  return number;
}

/**
 * The storage the configuration asks for. Unset: Redis when `redis` is configured, memory otherwise. An explicit
 * choice that cannot work stops the boot — counting in a store the operator does not believe in is worse than not
 * starting (the rule of `file.storage`).
 */
export function resolveThrottlerStorage(
  config: IThrottler,
  server: Pick<IServerOptions, 'database' | 'redis'>,
): ThrottlerStorageKind {
  const storage = config.storage;
  if (storage === undefined || storage === null) {
    return isRedisConfigured(server.redis) ? 'redis' : 'memory';
  }
  if (!THROTTLER_STORAGE_KINDS.includes(storage)) {
    throw new Error(
      `throttler.storage must be one of ${THROTTLER_STORAGE_KINDS.map((kind) => `'${kind}'`).join(', ')}, ` +
        `got ${JSON.stringify(storage)}`,
    );
  }
  if (storage === 'redis' && !isRedisConfigured(server.redis)) {
    throw new Error("throttler.storage is 'redis', but `redis` is not configured");
  }
  if (storage === 'database' && server.database === false) {
    throw new Error("throttler.storage is 'database', but `database` is false — the service has no database");
  }
  return storage;
}

/**
 * `throttler` with every default applied, or `undefined` when it does not switch the rate limit on.
 *
 * Numbers arrive from `NSC__THROTTLER__*` too, where the reader converts only digits: an invalid one is reported and
 * replaced by its default.
 */
export function resolveThrottlerConfig(server: Partial<IServerOptions>): ResolvedThrottlerConfig | undefined {
  if (!isThrottlerEnabled(server.throttler)) {
    return undefined;
  }
  const config: IThrottler = typeof server.throttler === 'object' ? (server.throttler as IThrottler) : {};

  const routes = config.routes === undefined || config.routes === null ? THROTTLER_DEFAULTS.routes : config.routes;
  if (routes !== 'all' && routes !== 'decorated') {
    throw new Error(`throttler.routes must be 'all' or 'decorated', got ${JSON.stringify(routes)}`);
  }

  let throttlers: ResolvedThrottlerConfig['throttlers'];
  if (Array.isArray(config.throttlers) && config.throttlers.length) {
    const names = new Set<string>();
    throttlers = config.throttlers.map((entry, index) => {
      const name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : THROTTLER_DEFAULTS.name;
      if (names.has(name)) {
        throw new Error(`throttler.throttlers: the name "${name}" is used twice`);
      }
      names.add(name);
      const label = `throttler.throttlers[${index}]`;
      const ttl = positiveOrDefault(entry?.ttl, THROTTLER_DEFAULTS.ttl, `${label}.ttl`);
      return {
        blockDuration:
          entry?.blockDuration === undefined
            ? undefined
            : positiveOrDefault(entry.blockDuration, ttl, `${label}.blockDuration`),
        limit: positiveOrDefault(entry?.limit, THROTTLER_DEFAULTS.limit, `${label}.limit`),
        name,
        ttl,
      };
    });
  } else {
    const ttl = positiveOrDefault(config.ttl, THROTTLER_DEFAULTS.ttl, 'throttler.ttl');
    throttlers = [
      {
        blockDuration:
          config.blockDuration === undefined
            ? undefined
            : positiveOrDefault(config.blockDuration, ttl, 'throttler.blockDuration'),
        limit: positiveOrDefault(config.limit, THROTTLER_DEFAULTS.limit, 'throttler.limit'),
        name: THROTTLER_DEFAULTS.name,
        ttl,
      },
    ];
  }

  const ipv6SubnetPrefix = positive(config.ipv6SubnetPrefix);
  return {
    errorMessage:
      typeof config.errorMessage === 'string' && config.errorMessage.trim()
        ? config.errorMessage
        : ErrorCode.RATE_LIMIT_EXCEEDED,
    ignoreUserAgents: Array.isArray(config.ignoreUserAgents)
      ? config.ignoreUserAgents.filter((pattern) => pattern instanceof RegExp)
      : undefined,
    ipv6SubnetPrefix:
      ipv6SubnetPrefix !== undefined && ipv6SubnetPrefix <= 128 ? Math.floor(ipv6SubnetPrefix) : undefined,
    routes,
    setHeaders: config.setHeaders !== false,
    storage: resolveThrottlerStorage(config, server),
    throttlers,
  };
}
