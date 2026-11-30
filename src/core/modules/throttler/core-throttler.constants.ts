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

/** The headers `@nestjs/throttler` sets per throttler: `Retry-After` on a refusal, `X-RateLimit-*` on every response */
const THROTTLER_RESPONSE_HEADERS = ['Retry-After', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'];

/**
 * The response headers the rate limit of a `throttler` configuration sets, as `@nestjs/throttler` names them: each with
 * `-<name>` for a throttler other than `default`. Empty while `throttler` is off or `setHeaders: false`.
 *
 * `buildCorsConfig()` lists them in `Access-Control-Expose-Headers`: a browser hides every response header but a few
 * from a script on another origin, so an app on its own host saw the 429 but not how long to wait. The names follow
 * `resolveThrottlerConfig()` (a trimmed `name`, else `default`) without its warnings, because CORS is built before it.
 */
export function throttlerResponseHeaders(config: unknown): string[] {
  if (config === undefined || config === null || config === false) {
    return [];
  }
  if (config !== true && (typeof config !== 'object' || (config as { enabled?: unknown }).enabled === false)) {
    return [];
  }
  const settings = (config === true ? {} : config) as { setHeaders?: unknown; throttlers?: unknown };
  if (settings.setHeaders === false) {
    return [];
  }
  const names =
    Array.isArray(settings.throttlers) && settings.throttlers.length
      ? settings.throttlers.map((entry: { name?: unknown } | undefined) =>
          typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : THROTTLER_DEFAULTS.name,
        )
      : [THROTTLER_DEFAULTS.name];
  const headers = new Set<string>();
  for (const name of names) {
    const suffix = name === THROTTLER_DEFAULTS.name ? '' : `-${name}`;
    for (const header of THROTTLER_RESPONSE_HEADERS) {
      headers.add(`${header}${suffix}`);
    }
  }
  return [...headers];
}
