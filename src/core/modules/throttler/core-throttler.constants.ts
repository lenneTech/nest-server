/**
 * Constants of the rate limit for a project's routes (`throttler` config, DEV-4431).
 *
 * Import-free leaf: the module, the guard, the storages and the configuration helper read it without importing each
 * other (see `.claude/rules/architecture.md` → "DI Token Placement (SWC-Safe)").
 */

/** The framework model of the database storage (`throttler.storage: 'database'`) */
export const THROTTLER_COUNTER_MODEL = 'CoreThrottlerCounter';

/** Its collection on MongoDB; a SQL source keeps it as the table `throttler_counters` */
export const THROTTLER_COUNTER_COLLECTION = 'throttlerCounters';

/**
 * The metadata key `@Throttle()` writes per throttler name (`THROTTLER:LIMIT` + name). `@nestjs/throttler` does not
 * export its constants; `tests/unit/throttler.spec.ts` pins this value against what the decorator writes.
 */
export const THROTTLER_LIMIT_METADATA = 'THROTTLER:LIMIT';

/** Defaults of `throttler` */
export const THROTTLER_DEFAULTS = {
  /** Requests per window of the `default` throttler */
  limit: 10,
  /** Name of the throttler built from `limit` / `ttl` / `blockDuration` */
  name: 'default',
  /** Which routes are limited */
  routes: 'decorated' as const,
  /** Window of the `default` throttler in milliseconds (the unit of `@nestjs/throttler`) */
  ttl: 60_000,
};

/** The storages a project can choose (`throttler.storage`) */
export const THROTTLER_STORAGE_KINDS = ['database', 'memory', 'redis'] as const;
