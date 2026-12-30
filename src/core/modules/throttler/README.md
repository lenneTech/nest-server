# Throttler (rate limit for a project's routes)

Protects a project's own routes — a contact form, an application form, any public endpoint — against abuse, on top
of [`@nestjs/throttler`](https://github.com/nestjs/throttler). Over the limit a route answers **429** with
`Retry-After` and `#LTNS_0020: Too many requests`.

The framework's own sign-in routes have their own limits (`auth.rateLimit`, `betterAuth.rateLimit`); this module is
for the routes a project writes.

## Switching it on

```typescript
// config.env.ts
throttler: {},                       // defaults: memory (Redis when `redis` is configured)
throttler: { storage: 'database' },  // counters in the project's database, exact across replicas
trustProxy: 1,                       // REQUIRED behind a reverse proxy — see below
```

```typescript
import { SkipThrottle, Throttle } from '@lenne.tech/nest-server';

@Controller('contact')
export class ContactController {
  @Post()
  @Roles(RoleEnum.S_EVERYONE)
  @Throttle({ default: { limit: 5, ttl: 60_000 } }) // 5 requests per minute and client
  async send(@Body() input: ContactInput) { … }
}
```

Absent `throttler`: no guard, no storage, no table — nothing changes. `{ enabled: false }` pre-configures.

Import the decorators from `@lenne.tech/nest-server` (re-exported): in a pnpm project a package that is only a
dependency of the framework cannot be imported directly, and the re-export guarantees the metadata reaches the copy
the guard reads. Do **not** import `ThrottlerModule` yourself — `CoreModule` provides its tokens.

## Which routes are limited

| `routes`                | Limited                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `'decorated'` (default) | only routes whose method or controller carries `@Throttle()`, by the throttlers it names. `@Throttle({ default: {} })` uses the configured limit |
| `'all'`                 | every HTTP route and GraphQL operation by every throttler, unless `@SkipThrottle()` exempts it — the behaviour of a plain `ThrottlerModule`      |

`'decorated'` is the default because a global per-IP limit throttles every user behind one NAT (an office, a school)
on every route the moment the feature is switched on.

## Storages

| `storage`                          | Where                                                                                                                                                                                | Across replicas                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `'memory'` (default without Redis) | `@nestjs/throttler`'s in-process storage                                                                                                                                             | each replica counts for itself |
| `'redis'` (default with `redis`)   | the shared Redis, `<keyPrefix>:throttler:…`, keys expire with their window                                                                                                           | exact                          |
| `'database'`                       | the framework model `CoreThrottlerCounter` (collection `throttlerCounters`, table `throttler_counters`), following `database` like every model — MongoDB, PostgreSQL, MySQL, MariaDB | exact, without Redis           |

An explicitly chosen storage that cannot work (`'redis'` without `redis`, `'database'` with `database: false`, an
unknown name) **stops the boot**. While Redis or the database cannot be reached, the counters fall back to memory
(logged once per transition) — never to "no limit", never to a 500.

The database and Redis storages count a fixed window per throttler and client with ONE atomic statement per step;
over the limit the client is blocked for `blockDuration` (default: the `ttl`), then a new window begins. The memory
storage is `@nestjs/throttler`'s own (a sliding window). Expired counter rows are reclaimed by MongoDB's TTL index and
the SQL expiry sweep; nothing relies on them for correctness.

## Counted per client IP — `trustProxy` matters

The tracker is `request.ip`, which Express derives from `X-Forwarded-For` only as far as `trustProxy` allows. Behind
Caddy, nginx or an ingress without `trustProxy`, every request arrives from the proxy and **all clients share one
bucket** — a deployment that has not decided `trustProxy` therefore refuses to start (12.25.0), locally the boot warns. Trusting more hops than exist lets a client pick a fresh bucket per
request. IPv6 addresses are counted by their /64 (`ipv6SubnetPrefix`).

## Reading the headers from another origin

A browser hides every response header but a short safe list from a script on another origin. With `throttler`
configured, `buildCorsConfig()` lists `Retry-After` and `X-RateLimit-Limit` / `-Remaining` / `-Reset` (with `-<name>`
for a throttler other than `default`) in `Access-Control-Expose-Headers` (12.12.1), so an app on its own host can show
how long to wait. REST takes it from the project's `enableCors(buildCorsConfig(…))` in `main.ts`, GraphQL from
`CoreModule`. A project that builds its CORS options itself adds them there; `setHeaders: false` sends and exposes none.

## Order with the role guards

The rate limit guard is registered as the **first** global guard, so an over-limit client is refused before
authentication runs — a brute force against a protected route gets 429, not an endless series of 401. It resolves the
request like the role guards (`resolveGuardRequest()`), so GraphQL operations are limited too, over HTTP and over the
WebSocket. Every request is counted, also one that carries no address: a GraphQL operation over the WebSocket per
signed-in user (else by the address of the upgrade request), an HTTP request whose client already closed the connection
— Node forgets the address with the socket — per user, else in one shared bucket. Only a call without any request (a
request-less agent call) is not counted; subscription events run no guards.

## Configuration

| Key                | Default                                 | Meaning                                                                             |
| ------------------ | --------------------------------------- | ----------------------------------------------------------------------------------- |
| `limit`            | `10`                                    | requests per window of the `default` throttler                                      |
| `ttl`              | `60000`                                 | window in milliseconds (the unit of `@nestjs/throttler`)                            |
| `blockDuration`    | `ttl`                                   | how long an over-limit client stays refused (ms)                                    |
| `throttlers`       | —                                       | named throttlers `{ name, limit, ttl, blockDuration }`, replacing the `default` one |
| `routes`           | `'decorated'`                           | see above                                                                           |
| `storage`          | `'redis'` with `redis`, else `'memory'` | see above                                                                           |
| `setHeaders`       | `true`                                  | `X-RateLimit-Limit` / `-Remaining` / `-Reset`                                       |
| `errorMessage`     | `ErrorCode.RATE_LIMIT_EXCEEDED`         | message of the 429                                                                  |
| `ipv6SubnetPrefix` | `64`                                    | prefix an IPv6 client is counted by                                                 |
| `ignoreUserAgents` | —                                       | `RegExp[]` never limited (`config.env.ts` only)                                     |

An invalid number (not positive) falls back to its default with a warning — never to "no limit".

## Extending

Override the guard with `CoreModule.forRoot(env, { throttler: { guard: MyThrottlerGuard } })`, where
`MyThrottlerGuard extends CoreThrottlerGuard` — e.g. `getTracker()` to count a signed-in user by id.

## Tests

- `tests/unit/throttler.spec.ts` — configuration, the guard on a real Express app, the database storage's state machine
- `tests/throttler.e2e-spec.ts` — every storage on the assembled stack, MongoDB and PostgreSQL, two replicas sharing a
  store