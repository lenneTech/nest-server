# Testing Configuration

## Test Framework

**Vitest**, split across two runners. Which one claims a file is decided purely by its filename:

| Runner | Config | Test files | Needs MongoDB |
|--------|--------|-----------|:-------------:|
| Unit | `vitest.config.mts` | `tests/unit/**/*.spec.ts` | No |
| E2E | `vitest-e2e.config.mts` | `tests/**/*.e2e-spec.ts`, `tests/stories/**/*.story.test.ts` | Yes |

**Test files NEVER live in `src/`.** Not a style preference — `src/` is this framework's shipping
artifact: `package.json` → `files` ships all of `src` recursively into the npm tarball, and
vendor-mode consumers copy `src/core/` into their own tree as first-class project code (the CLI's
`convertCloneToVendored` applies no spec filter). A co-located spec therefore reaches every consumer
as a test file they neither run nor maintain, re-delivered on every core update. Co-location is a
fine default for an application; for a library whose `src/` IS the delivery, separation wins.

Enforced twice: the unit runner's glob no longer looks at `src/` at all, and
`tests/unit/test-file-placement.spec.ts` fails on any `.spec.ts`/`.test.ts` found there — so a
misplaced test surfaces as a failure rather than as silently skipped coverage.

| Kind | Where | Suffix |
|------|-------|--------|
| Unit | `tests/unit/` | `*.spec.ts` |
| E2E / integration | `tests/` | `*.e2e-spec.ts` |
| Story (e2e-grade) | `tests/stories/` | `*.story.test.ts` |
| Type-only (compiled, never run) | `tests/types/` | `*.type-test.ts` |

A file matching neither pattern would run nowhere. `tests/unit/test-file-routing.spec.ts` asserts
that every `*.spec.ts` / `*.test.ts` in the repo is claimed by **exactly one** runner, so a
mis-named suite fails the build instead of silently passing. Type-only tests
(`tests/types/*.type-test.ts`) are compiled by `pnpm run test:types`, never executed.

## Infrastructure containers (Redis + S3 + PostgreSQL + MySQL + MariaDB + MongoDB replica set)

**Twenty-four** e2e suites talk to a **real** Redis, a **real** S3-compatible store and/or a **real**
PostgreSQL, MySQL, MariaDB or MongoDB replica set rather than a mock, and they **fail loudly** when it is missing — a silently skipped
infrastructure test is how an untested driver ships:

| Suite | Needs |
|-------|-------|
| `tests/redis-infra.e2e-spec.ts` | Redis |
| `tests/redis-consumers.e2e-spec.ts` | Redis |
| `tests/multi-replica.e2e-spec.ts` | Redis |
| `tests/s3-infra.e2e-spec.ts` | S3 |
| `tests/file-storage-parity.e2e-spec.ts` | S3 + PostgreSQL |
| `tests/file-storage-http-parity.e2e-spec.ts` | S3 + PostgreSQL |
| `tests/redis-s3-bootstrap.e2e-spec.ts` | Redis + S3 |
| `tests/graceful-shutdown.e2e-spec.ts` | Redis + S3 |
| `tests/persistence-sql-executor.e2e-spec.ts` | PostgreSQL |
| `tests/persistence-sql-where.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB (and MongoDB) |
| `tests/persistence-sql-schema.e2e-spec.ts` | PostgreSQL |
| `tests/persistence-sql-store.e2e-spec.ts` | PostgreSQL |
| `tests/persistence-parity.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB (and MongoDB) |
| `tests/persistence-lock-store.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB (and MongoDB) |
| `tests/persistence-sql-wiring.e2e-spec.ts` | PostgreSQL (and MongoDB) |
| `tests/core-module-parity.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB (and MongoDB) |
| `tests/migrate/sql-state-store.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB |
| `tests/persistence-mysql-executor.e2e-spec.ts` | MySQL + MariaDB |
| `tests/persistence-mysql-schema.e2e-spec.ts` | MySQL + MariaDB |
| `tests/persistence-mysql-wiring.e2e-spec.ts` | MySQL + MariaDB |
| `tests/sync-contract.e2e-spec.ts` | PostgreSQL + MySQL + MariaDB + MongoDB replica set (and MongoDB) |
| `tests/sync-clock-skew.e2e-spec.ts` | PostgreSQL + MySQL + MongoDB replica set (and MongoDB) |
| `tests/throttler.e2e-spec.ts` | Redis (its Redis describes; the memory and database describes need only the run's database) |
| `tests/database-outage-mariadb.e2e-spec.ts` | MariaDB (a proxy in front of it simulates the outage; `tests/database-outage.e2e-spec.ts` needs only the run's database, in the `postgres` project the file's PostgreSQL database) |

Beyond these twenty-four, the `postgres` vitest project runs the whole e2e suite once more on PostgreSQL (see "Behaviour
matrices" below), so without the PostgreSQL container that project fails as a whole while `e2e` runs.

`tests/global-setup.ts` starts all six containers automatically, so `pnpm test` works from a clean
machine with no manual docker command. It is idempotent (a running container is reused) and never
fatal: without Docker every other suite still runs, and the twenty-four above report their own actionable
error.

```bash
pnpm run test:infra          # start + wait for readiness (also runs automatically)
pnpm run test:infra:status   # what is running
pnpm run test:infra:down     # stop and remove, anonymous volumes included
```

| | Redis | S3 (RustFS) | PostgreSQL | MySQL 8.4 | MariaDB 11.8 | MongoDB 8.0 replica set |
|---|---|---|---|---|---|---|
| Port | 6380 (6379 is an auth-protected TurboOps Redis on lt dev machines) | 9102 | 5440 | 3316 | 3317 | 27019 |
| Container | `nest-server-2985-redis` | `nest-server-2985-rustfs` | `nest-server-2985-postgres` | `nest-server-2985-mysql` | `nest-server-2985-mariadb` | `nest-server-2985-mongo-rs` |

**PostgreSQL runs with two roles, as every environment does** (db-agnostic plan
§3.9): `nest_owner` owns the databases and their schema, `nest_app` owns nothing and has neither
superuser nor `BYPASSRLS` — so a suite running as the application role meets row-level security the
way production does. The readiness step creates `nest_app`, which is why the container is started
through `pnpm run test:infra` (or the CI action) and not by a bare `docker run`. Each suite creates
its own database through `tests/helpers/postgres-test-db.ts`, named after the run
(`deriveTestDbUri()`), refused unless it passes the drop guard, and dropped in `afterAll`. Overridable
via `PG_HOST`, `PG_PORT`, `PG_OWNER_USER`, `PG_OWNER_PASSWORD`, `PG_APP_USER`, `PG_APP_PASSWORD`.

**MySQL and MariaDB run with two accounts the same way** (phase 6): `nest_owner` may do anything,
`nest_app` holds nothing until `tests/helpers/mysql-test-db.ts` creates a suite's database and grants it
`SELECT, INSERT, UPDATE, DELETE` there — and revokes that grant before the drop, because a database-level
grant outlives its database. Database names follow the PostgreSQL scheme and pass the same drop guard.
Overridable via `MYSQL_HOST`, `MYSQL_PORT`, `MARIADB_HOST`, `MARIADB_PORT`, `MYSQL_OWNER_USER`,
`MYSQL_OWNER_PASSWORD`, `MYSQL_APP_USER`, `MYSQL_APP_PASSWORD`. MySQL and MariaDB are not a third run of the
whole e2e suite: the matrices carry their columns (persistence: one per engine; core modules and where
parity: one per server).

**The MongoDB replica set** (one node, `rs0`) exists for the sync contract matrix (DEV-3901): on a replica set a
project's transaction can commit a synchronized write long after its stamp — what the pull window must cover — and the
standalone MongoDB every other suite uses shows nothing of that. The readiness step initiates the set idempotently;
the suite connects with `directConnection=true` and drops its database itself in `afterAll` (the database lifecycle
collects only the standalone). Overridable via `MONGO_RS_HOST`, `MONGO_RS_PORT`.

**CI provisions its own** containers in `.github/workflows/*.yml` and sets `LT_TEST_INFRA=0` so the
automatic start stays out of the way. Same images, same ports — only who starts them differs. Set
`LT_TEST_INFRA=0` locally too if you want to manage them yourself.

**Bucket cleanup:** every suite that creates a bucket names it per run and removes it in `afterAll`
via `tests/helpers/s3-test-cleanup.ts`. Emptying and deleting belong together — a bucket cannot be
deleted while it holds objects — which is why that lives in one helper rather than per suite. Before
it existed, two empty buckets leaked into the store per run.

## Running Tests

```bash
# Unit + E2E (default) — the E2E half needs MongoDB
pnpm test

# Unit tests only (fast, no MongoDB)
pnpm run vitest:unit

# E2E tests only
pnpm run test:e2e

# Both suites with coverage → coverage/unit + coverage/e2e
pnpm run test:cov

# Run in CI mode (unit + E2E with NODE_ENV=ci)
pnpm run test:ci

# Debug open handles
npx vitest run --config vitest-e2e.config.mts --reporter=hanging-process

# Clean up leftover test artifacts (.txt, .bin files from failed file upload tests)
pnpm run test:cleanup
```

## Test Environment

- Environment: `NODE_ENV=e2e` for the E2E runner (`pnpm run vitest`). The unit runner sets no
  `NODE_ENV`; vitest defaults it to `test`, and `getEnvironmentConfig()` falls back to `config.local` — the one
  exception to its refusal of a `NODE_ENV` without a block (12.7.0), and only while `VITEST` / `JEST_WORKER_ID` is
  set. This repository has no `test` block on purpose; the notice the exception prints is filtered in `tests/setup.ts`.
- Both runners load `tests/setup.ts` via `setupFiles` (Nest Logger restricted to `error`/`fatal`,
  `@UnifiedField` deprecation warnings filtered).
- Both runners set `resolve.extensions` in **Node's order** (`.js` before `.mjs`). graphql has an extensionless
  `main` next to an `index.mjs`; with Vite's default order an `import` of graphql loaded a second, ESM copy, and every
  GraphQL subscription closed with 4500 ("Cannot use GraphQLSchema from another module or realm"). Pinned by
  `tests/unit/vitest-node-resolution.spec.ts` (mutation `vitest-resolves-graphql-esm-build`). Consumer projects need
  the same line — migration guide 12.0.x §17.
- Database (E2E only): **one unique database per run** (`nest-server-e2e-run-<ts>-p<pid>`), created by `tests/global-setup.ts` so concurrent runs cannot interfere with each other. Specs needing an extra DB derive it via `deriveTestDbUri('<suffix>')` — never a hardcoded/`Date.now()` name (escapes the cleanup scheme).
- DB lifecycle (`tests/db-lifecycle.reporter.ts`): run passes → DB dropped immediately + stale run DBs from crashed/failed runs collected; run fails → DB kept for debugging. Additionally `tests/global-setup.ts` runs a **startup sweep** (shared `isStaleTestDb()` predicate, dead-PID/age guarded) — leftovers are removed when the NEXT run starts, which survives SIGKILL (check watchdog) and `--reporter` CLI overrides. An externally set `MONGODB_URI` (CI) opts out of the scheme.
- The drop guard (`SAFE_TEST_DB_PATTERN` + `NON_DISPOSABLE_DB_PATTERN`): nothing in the scheme drops
  a database whose name does not carry `e2e`, `ci`, `test` or `acctest` as a **whole segment**
  (`/(^|[-_])(e2e|ci|test|acctest)([-_]|$)/i`). It gates all three drop sites: the externally-set
  `MONGODB_URI` branch, the startup sweep, and the reporter's post-run collection. **The anchoring
  is the point, not decoration.** The original form matched the marker as a substring ANYWHERE, and
  `ci` hides inside soCIal / speCIal / finanCIal / priCIng / muniCIpal, `test` inside laTEST /
  conTEST / TESTimonials. `lt dev up` exports `NSC__MONGOOSE__URI` at the project's DEVELOPMENT
  database (`<slug>-local`), and a starter-derived project's global setup drops what that variable
  names when it is set — so a developer on a project named e.g. `pricing-portal` who started the
  e2e suite from that shell had their working data dropped BY the guard that exists to prevent
  exactly that. It had never had a test. (This repo's own copy reads `MONGODB_URI` instead, which
  `lt dev` never sets; here the guard protects against a hand-set or CI-provided URI.)

  Three things about it are load-bearing and easy to undo:

  1. **`acctest` is a separate alternative BECAUSE of the anchoring** — `test` no longer matches
     inside it, so deleting it as "redundant" silently stops acceptance-test databases from ever
     being collected.
  2. **The externally-set-URI branch is the only drop site with no second condition.** The other two
     also require `isStaleTestDb()`, i.e. the name must belong to this project's own base. So that
     one branch additionally applies `NON_DISPOSABLE_DB_PATTERN` (`-local`, `-dev`, `-prod`,
     `-staging`, …) via `isDroppableTestDb()`: a project slug may legitimately carry a marker as a
     whole word — `ci` is the German abbreviation for *Corporate Identity*, `test` a product noun
     for an exam — and `ci-portal-local` passes the segment rule. It also refuses a URI that names
     **no** database, because the driver would fall back to its default (`test`) and that name
     passes the guard.
  3. **The anchoring is a naming contract on the base DB name.** A base like `shope2e` or
     `app-e2edb` satisfies nothing, and its databases would then accumulate with nothing collecting
     them — silently, which is why both sweep loops now COUNT and log the stale candidates the
     guard refused.

  Pinned by `tests/unit/db-lifecycle-guard.spec.ts` (registered mutation
  `safe-test-db-pattern-unanchored`; reverting the anchoring turns 13 cases red). **The refusal list
  in that spec IS the specification** — extend it rather than loosening the pattern.
- Run governor (`tests/e2e-run-slots.mts`): machine-wide slot dir (`<tmpdir>/lt-e2e-run-slots`) caps concurrent e2e runs across ALL lt projects/sessions (default 2 on ≥8 cores). Further runs wait, logging `[e2e-governor] waiting…` every 15s (keeps the check watchdog fed — a queued run is NOT hung). The e2e config counts foreign slots at load time and drops to low-resource mode (reduced forks, raised timeouts) when another run is active — deterministic, unlike the lagging 1-min load average (kept as second signal). On a GitHub-hosted runner (`RUNNER_ENVIRONMENT=github-hosted`) the load signal alone raises the timeouts but does NOT cap the workers: such a runner runs one job per VM, and at config time the load is the job's own `vitest:unit` from a second earlier (0.84–0.92/core on every runner build). Measured there, the cap took the e2e step from 133 s to 198 s mean (+25 % normalised for runner speed). Keyed on `RUNNER_ENVIRONMENT`, not `CI`: a shared GitLab runner sets `CI`, carries real contention (2.6–5.0/core measured in a consuming project) and keeps the cap. The cap is `maxWorkers`; the `poolOptions.forks.maxForks` it replaced was removed in Vitest 4 and silently ignored. Knobs: `LT_E2E_MAX_RUNS` (0 disables), `LT_E2E_SLOT_DIR`, `LT_E2E_SLOT_TIMEOUT` (fail-open). A slot is reclaimed when its PID is dead OR it is older than six hours — liveness alone made a slot immortal once its PID was recycled. The slot directory is shared machine-wide (on a multi-user Linux host `/tmp`), so it is created 0700 and the slot file is written without following a planted symlink (unlink + `wx`, 0600). A slot that cannot be written does not abort the suite: the run proceeds ungoverned, because the governor is a throughput measure, not a correctness one. Pinned by `tests/unit/e2e-run-slots.spec.ts` (mutations `e2e-slot-*`).
- `retry: 2` (e2e) is deliberate — with `retry: 5`, one spec file with broken app/socket state ground through 6 attempts × 30s timeout × 22 tests ≈ an hour at 0% CPU (looked like a deadlock; the check watchdog killed it). Never raise retry to paper over contention.
- Infrastructure containers (E2E only, the **seven** specs listed under "Infrastructure containers"
  above) round-trip against a REAL Redis and/or a REAL S3-compatible store.
  `redis-s3-bootstrap` boots the assembled `CoreModule` with both
  configured — the only test that covers the WIRING, which fakes and directly-constructed
  services cannot: an unresolvable provider or a lifecycle hook that throws on a real
  connection would pass every other spec and fail on a consumer's first `nest start`. `multi-replica` is the acceptance test for the
  distributed features: it builds TWO independent service instances sharing one Redis and
  asserts the properties a second replica must preserve — a scheduled tick and a startup tick
  each run exactly once, one rate limit is enforced instead of one per replica, and a severed
  Redis still yields a decision instead of an error. Single-instance specs against fakes cannot
  show any of that: a limiter counting per process, or a lease key differing per instance,
  passes them and fails here. `redis-consumers` covers the framework's own Redis consumers seen
  from two replicas, `file-storage-s3` runs `CoreFileService` against a real bucket, and
  `graceful-shutdown` needs real connections for `installGracefulShutdown()` to close.
  Five of the seven preflight the connection in `beforeAll` and throw a written diagnosis —
  `redis-infra`, `s3-infra` and `multi-replica` quote the full `docker run` line, `redis-consumers`
  and `file-storage-s3` name the port and how to start it. So a forgotten container is a ~2s clear
  error instead of a 43s opaque `MaxRetriesPerRequestError`. The other two fail fast without a
  custom message: `graceful-shutdown` probes with `connectTimeout: 2000` /
  `maxRetriesPerRequest: 1` and lets the raw connect error surface, and `redis-s3-bootstrap` has no
  separate probe at all — its `beforeAll` IS the boot.

  ```bash
  docker run -d --name nest-server-2985-redis -p 127.0.0.1:6380:6379 redis:7.4-alpine
  docker run -d --name nest-server-2985-rustfs -p 127.0.0.1:9102:9000 -e RUSTFS_ROOT_USER=rustfs -e RUSTFS_ROOT_PASSWORD=rustfs-secret -e RUSTFS_VOLUMES=/data rustfs/rustfs:1.0.0-rc.1 server /data
  ```

  Both tags are pinned, and these hints must stay identical to the tags in
  `scripts/test-infra.mjs` / `.github/actions/test-infra/action.yml`. `containerMatches()` compares
  the running container's image against the pinned one, so a hint that says `:latest` starts a
  container the next `pnpm test` tears down and recreates.

  The same holds for the address. The script publishes every port on `127.0.0.1` only
  (`bindAddress()`), because a `-p` without an address binds every interface, and the test databases
  with their placeholder passwords were reachable from the network the machine was on.
  `containerMatches()` compares the address too, so a container started without it is recreated.

  | Service | Port | Overridable via |
  |---------|------|-----------------|
  | Redis | 6380 | `REDIS_HOST`, `REDIS_PORT` |
  | RustFS (S3) | 9102 | `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` |

  **Why 6380 and not 6379:** on lt dev machines 6379 is occupied by an auth-protected TurboOps
  Redis. Binding the test container to 6380 keeps the two apart — no auth setup, no cross-wiring.
  CI (`.github/workflows/build.yml` / `publish.yml`) maps the same ports and waits for readiness
  before installing dependencies.
- Test helper: `src/test/test.helper.ts`
- Coverage: Collected from `src/**/*.{ts,js}`. The two runners are separate vitest processes, so
  they write separate reports (`coverage/unit`, `coverage/e2e`) rather than overwriting each other.

## Behaviour matrices: test the CONTRACT once, against every implementation

**Rule: when one contract has several interchangeable implementations, there is ONE list of
behaviours and it runs against all of them. Never one suite per implementation.**

File storage is the worked example, and it is a worked example because getting it wrong shipped two
defects. Three drivers (`filesystem`, `gridfs`, `s3`) sat behind one `CoreFileService` contract with
one suite each — different files, different drivers, overlapping intent, no shared list. A behaviour
that was correct under GridFS and broken under `filesystem` had nowhere to surface. 11.33.0 shipped
exactly that (`getRawFileInfoByName()` consulted two of the three stores), and every suite was green.

| Piece | Where |
|-------|-------|
| The matrix — cases, drivers, exclusions, folded-in receipts | `tests/helpers/file-storage-matrix.ts` |
| Per-driver plumbing (config, planting into a non-active store, byte probes) | `tests/helpers/file-storage-drivers.ts` |
| Service-contract executor | `tests/file-storage-parity.e2e-spec.ts` |
| Route-contract executor (boots the real `ServerModule` per driver) | `tests/file-storage-http-parity.e2e-spec.ts` |
| Structural guard | `tests/unit/file-storage-parity-matrix.spec.ts` |

**It has a database dimension (DEV-3832).** S3 and filesystem metadata follow `database` to a SQL table, so a column
is a driver WITH its metadata database: `s3` / `filesystem` / `gridfs` (MongoDB, the names they always had) plus
`s3@postgres` and `filesystem@postgres`, which run every case. `gridfs@postgres` is declared `IMPOSSIBLE` case by case
— GridFS keeps bytes and metadata together in MongoDB — and the guard refuses a case that runs for a driver on MongoDB
but not on PostgreSQL. The PostgreSQL environment routes the two metadata models through a real `DataSourceRuntime`
(`routeFileMetadataToPostgres()`); the HTTP executor installs that runtime before it compiles `ServerModule`, as
`CoreModule.forRoot()` would. **The harness reads and plants through the stores, never through
`fileMetadataCollection()`**: a harness using the routing it checks follows a broken routing to MongoDB and stays green
(mutation `file-metadata-routing-ignored` turns 22 cells red only because of that).

The **core modules** follow it one level up: `tests/helpers/core-module-matrix.ts` declares what the framework's own
modules answer through REST and GraphQL — users and legacy sign-in, tenant memberships and the tenant guard, API
tokens, health check, Hub panels — and `tests/core-module-parity.e2e-spec.ts` assembles them like the reference server
once per database — MongoDB alone, then PostgreSQL, MySQL and MariaDB as the default source (default engine; the
persistence matrix covers the engines). `tests/unit/core-module-parity-matrix.spec.ts` is its structural guard. Every
column runs Better-Auth beside the legacy endpoints, as the reference server does (12.1.1+): the user cases prove the
legacy-auth path, the `iam-*` cases Better-Auth's security rules (no role through input, hashed credentials, sign-out
revokes the session) on every database; the IAM suites below cover Better-Auth in depth.

The **whole e2e suite runs on both databases** (12.1.0+): the `e2e` project on MongoDB, the `postgres` project again
with PostgreSQL as the default data source (`POSTGRES_E2E_ENGINE`, the default engine TypeORM). Each test file gets a
PostgreSQL database of its own (`tests/postgres-file.setup.ts`, created before the file's first import and dropped in
its `afterAll`): two suites with different `multiTenancy` sharing one database stop each other's boot, because a table
that loses tenant isolation refuses to start. A `describe` whose configuration differs from the rest of its file — or
that needs an empty user base, as the system setup does — takes one more of its own through
`ownPostgresDatabase()` / `onOwnPostgresDatabase()` (`tests/helpers/postgres-test-db.ts`). The project runs every e2e
file except those in `POSTGRES_E2E_EXCLUDED` (`vitest.include-globs.mts`), each with one of two reasons: `MONGODB-ONLY:`
(the suite checks a MongoDB mechanism against MongoDB itself, and names where its PostgreSQL counterpart is proven) or
`OWN-DATABASES:` (a parity matrix or a suite that creates its PostgreSQL databases itself). An entry is a claim about the
suite, never a way to get a run green: a suite that fails on PostgreSQL because it reads MongoDB directly belongs on
the neutral helpers. `tests/unit/postgres-e2e-coverage.spec.ts` keeps the list honest (existing suites, one of the two
reasons, an upper bound on its size).

A suite stays database-neutral through three rules. It reads and prepares users, sessions, accounts and reset tokens
through `tests/helpers/iam-test-db.ts` — `openIamTestDb(uri, { users: 'mongodb' })` for an application built on
`CoreModule.forRoot()` alone, which registers no user model and therefore keeps its users on MongoDB. It reads a model
the application registered with `CorePersistenceModule.forFeature()` through that model's store
(`app.get(getStoreToken(name), { strict: false })`, inside `RequestContext.runWithBypassTenantGuard()` for a
tenant-scoped one) — never through a MongoDB client, which would read the wrong database on PostgreSQL. And it keeps
what is genuinely MongoDB's on MongoDB (`iamDb.mongo`: GridFS, a model registered with `MongooseModule.forFeature()`
alone). Where a behaviour differs by design — PostgreSQL's CHECK constraint refuses a stored system role that MongoDB
lets a raw insert plant — the case asserts what happens instead, per `iamDb.driver`.

The **IAM suites** run on the two other engines as well, through vitest projects in `vitest-e2e.config.mts`:
`iam-sql-kysely` and `iam-sql-drizzle` (`IAM_SQL_ENGINES`) on PostgreSQL, and `iam-mysql` / `iam-mariadb`
(`IAM_MYSQL_VARIANTS`, 12.1.1+) with MySQL / MariaDB as the default source and the default engine, each over the files in `IAM_SQL_TEST_INCLUDE`
(`vitest.include-globs.mts`: the Better-Auth stories, privilege escalation, sign-in CSRF, migration status, the storage
paths, the session-token type check (DEV-4138), objects at primitive parameters and in cookies (DEV-4144), the bidirectional sync, and since phase 4 the AI suite and both MCP OAuth suites). A project's global setup (`tests/iam-sql.global-setup.ts`) creates its PostgreSQL
(or MySQL / MariaDB) database per run and drops it afterwards; its setup file (`tests/iam-sql.setup.ts`) points
`NSC__DATABASE__URL`, `NSC__DATABASE__OWNER_URL` and — for an engine project — `NSC__DATABASE__SQL_ENGINE` at it, so
the unchanged `ServerModule` boots with its users — and Better-Auth with them — on that database. The suites read and prepare state through `tests/helpers/iam-test-db.ts`,
which answers from whichever database the run routes the users to (camelCase fields, string ids, a column never written
left out rather than `null`), never through a MongoDB client of their own; the AI suite does the same through
`tests/helpers/ai-test-stores.ts` (the stores the application routes the AI models to, `system()` for fixtures that span
tenants). `tests/ai-mcp-oauth-tenant.e2e-spec.ts` boots with `multiTenancy` and therefore creates a database of its own on the
project's server in those projects (`tests/helpers/sql-test-db.ts`): a table that loses tenant isolation stops the boot of a suite configured without it, so
two suites with different `multiTenancy` must never share one. Keep the root config free of `include`: with
`extends: true` it is merged into every project, and the IAM projects would run the whole suite. vitest runs the global
setup of EVERY project before any test, and the project setups before the root one — so a throw in
`tests/iam-sql.global-setup.ts` used to stop the whole run, MongoDB project included, before the root setup could start
the containers. The IAM setup therefore starts the test infrastructure itself (once per run) and never throws: a
database it still cannot create (no Docker) makes every suite of that project fail in `tests/iam-sql.setup.ts` with the
reason, never fall back to MongoDB, while the `e2e` project runs. `--project e2e` runs MongoDB alone.

The **data store** contract follows the same discipline: `tests/helpers/persistence-matrix.ts` declares the cases (CRUD contract plus the security policies), `tests/persistence-parity.e2e-spec.ts` executes them against a store obtained via `CorePersistenceModule.forFeature()` + `@InjectStore()` with every security plugin registered, and `tests/unit/persistence-parity-matrix.spec.ts` guards that every (case, database) cell is declared. It has ten columns: `mongodb`, PostgreSQL once per engine (`postgres-typeorm`, `postgres-kysely`, `postgres-drizzle`) — a `SqlDataStore` over the schema the migrator created, connected as the application role, so row-level security binds every case — and MySQL and MariaDB once per engine (`mysql-*`, `mariadb-*`, phase 6), a `MysqlDataStore` connected as the DML-only application account. Without row-level security there, `native-api-tenant-refused` is DIFFERENT-BY-DESIGN for those six columns and its complement asserts that a native query reaches every tenant while the store still isolates. Each tenant layer of the SQL store is additionally proven ALONE in `tests/persistence-sql-store.e2e-spec.ts` — the matrix runs them together, where one layer hides the loss of another.

The **offline-sync protocol** follows it one level above the store: `tests/helpers/sync-contract-matrix.ts` declares
what `GET/POST /sync/{model}` promise — pull, resume, resync, push with every strategy, idempotency, two tabs, tenant
isolation, the infrastructure stores, the change hints over SSE and GraphQL (tenant and role filter, the stream ending
on a re-check), the tombstone purge behind the horizon and the `syncUpdate` migration helper — and
`tests/sync-contract.e2e-spec.ts` runs it through HTTP on seven columns: MongoDB standalone and replica set, PostgreSQL
× three engines, MySQL, MariaDB. The window repeats of MongoDB are DIFFERENT-BY-DESIGN against SQL's "never repeated",
each side with its own case; the migration helper is IMPOSSIBLE on the two MongoDB columns (it is a SQL statement). Its
structural guard is `tests/unit/sync-contract-matrix.spec.ts`; the reference model it runs on is
`src/server/modules/sync-note/`. Hints across replicas need a second application on one Redis and live in
`tests/multi-replica.e2e-spec.ts`.

**Offline sync end to end (DEV-3903).** Three suites prove the protocol from the client's side, all on the reference
server (`tests/helpers/sync-test-app.ts`, which the contract matrix boots too):

| Suite | What | Needs |
|-------|------|-------|
| `tests/sync-pwa-client.e2e-spec.ts` | The PWA test client (`tests/clients/pwa/`, IndexedDB, service worker) in Chrome, served by the test server, offline via Playwright | an installed Chrome (`playwright-core` downloads none; GitHub's Ubuntu runners ship one; `SYNC_PWA_CHROME` names another executable) |
| `tests/sync-node-client.e2e-spec.ts` | The same client on SQLite (`node:sqlite`), bearer session token | nothing extra |
| `tests/sync-clock-skew.e2e-spec.ts` | Two server PROCESSES with clocks 5 s ahead and behind, parallel writers on both, readers on either instance and one switching instances per page: no change lost. MongoDB runs with `pull.windowSeconds: 2` — the derived window (30 s / 90 s) would cover any skew — and needs the reader that STAYS with the fast clock: a switching reader soon starts a run on the slow one and picks a misstamped change up again, so with it alone the suite stayed green against mutation `sync-mongo-stamp-app-clock` | the containers above |

The two client suites share one protocol implementation (`tests/clients/sync-client.mjs`) and one scenario list
(`tests/helpers/sync-client-scenarios.ts`); `tests/unit/sync-client-scenarios.spec.ts` fails when a suite misses a
scenario, and `tests/unit/sync-client.spec.ts` checks the client against an in-memory server, so a client bug does not
cost an e2e run. Both run on MongoDB (`e2e`) and PostgreSQL (`postgres`) like every suite. The clock-skew suite starts
its servers through the framework's SWC loader (`tests/helpers/sync-server.process.ts`, relative imports with `.js`)
with `tests/helpers/skewed-clock.mjs` preloaded, because two Nest applications in one process share the persistence
registry; it brings its own databases and is excluded from the `postgres` project. The skewed `Date` keeps the name
`Date` and `prototype.constructor`: Mongoose resolves a schema type by the constructor's name, and `@UnifiedField`
tells a class from a type factory by `prototype.constructor` — without both the server does not boot.

### A cell is EXECUTED, IMPOSSIBLE, or DIFFERENT-BY-DESIGN — never merely absent

Omitting a case for one implementation and declaring it impossible there produce the same artefact
in a report: nothing. That is how a gap hides, so the three states are declared and the guard fails
on anything else:

- **EXECUTED** — the case lists the driver; the executor registers a real `it()` via `parityIt()`.
- **IMPOSSIBLE:** — the behaviour has no equivalent primitive in that store. No `provenBy`, nothing
  registered; there is nothing to assert instead.
- **DIFFERENT-BY-DESIGN:** — the driver behaves differently on purpose. MUST name a `provenBy` case
  that runs for that driver, and MUST register a `parityComplement()` asserting what happens
  instead. A design difference nobody asserts is indistinguishable from a bug nobody noticed.

An exclusion is a claim about the PRODUCT. If you are adding one to get green, you are writing down
a bug.

### Consolidating suites requires a receipt

Folding a per-implementation suite into the matrix must not trade breadth for tidiness. Each case
the old suite asserted gets an entry in `FOLDED_IN` (`from`, `was`, `into`), and the guard asserts
every `into` still names a live case, that the folded-in cases cover **all** drivers, and that the
origin files are gone rather than left behind to drift.

## Regression tests must carry their evidence

**Rule: a test that claims to pin a defect declares `@regression` AND `@seen-failing`, and the
`@seen-failing` line names a mutation registered in `tests/regression-mutations.json`.**

### Why — two vacuous tests, in the session that was fixing the bug

While fixing 11.33.1, two tests written specifically to pin the defect **passed with the defect
fully restored**:

1. The `deleteFileByName()` ownership case drove a rule that read a missing `currentUser` as
   "internal, allow". The broken, context-less inner lookup therefore succeeded too, and the whole
   assertion held with the bug present. It only detects anything because the rule now **fails
   closed**.
2. A by-name lookup case asserted around the defect rather than on it.

Both were caught only because somebody re-broke the source by hand and re-ran them. A green test
looks identical whether it is checking something or nothing; the single thing that separates the two
is having watched it go red — and that observation used to live in terminal scrollback.

### The convention

```typescript
/**
 * @regression   11.33.1 — deleteFileByName() re-resolved the file with an EMPTY context, so an
 *   overridden checkRights() was asked two different questions about one request.
 * @seen-failing Drop `serviceOptions` from the getFileInfoByName() call in
 *   src/core/modules/file/core-file.service.ts — registered as mutation
 *   `delete-by-name-drops-context` in tests/regression-mutations.json.
 */
```

```bash
pnpm run check:mutations                    # apply every registered mutation, require its specs to go RED
pnpm run check:mutations -- --id=<id>       # one mutation
pnpm run check:mutations -- --list          # the registry, without running anything
pnpm run check:mutations -- --allow-dirty   # when the fix and its evidence share a working tree
pnpm run check:mutations -- --jobs=4        # N mutations at a time (default: 2, or 4 on >=12 cores)
pnpm run check:mutations -- --no-infra      # only the 696 that need no MongoDB
pnpm run check:mutations -- --since=<ref>   # only mutations touching files changed since <ref>
pnpm run check:mutations -- --shard=2/5     # this job's fifth of the selection (CI splits the full run)
```

`--no-infra` and `--since` narrow the run for LOCAL work and are deliberately not wired into the
publish path. Both print how many mutations they did NOT check, because a narrowed run that reports
only what it ran reads exactly like a full pass. An empty selection exits **2**, not 0 — the message
alone would not stop a `&&` chain or a hook from reading "nothing ran" as "everything passed".

`--since` is a **heuristic**: it matches a mutation's own target file and spec files, and does NOT
follow what those specs transitively import or read at runtime (`email-templates.spec.ts` reads
`.ejs` files that appear in no import graph). A refactor three modules away can hollow out a test it
will happily skip — the precise failure this tool exists to catch. It falls back to the full set
when the registry, a vitest config or a setup file changed, since those can move any verdict.

**Why the gate does not cache per-mutation verdicts instead.** It runs ONCE PER RELEASE, not per
commit, and in CI alongside the publish without blocking it. The price of caching is a cache that
has to model each spec's full dependency closure correctly, and getting that wrong produces a stale
PASS for a test that has since gone vacuous — exactly what the gate is there to prevent. Bad trade
at 1002 mutations.

**Decided 2026-10-03 (repo owner): keep the full run.** Measured at 128 mutations, the CI job for
11.41.6 took **14 minutes**. The trigger to revisit is that wall time, not the mutation count —
the count was never the cost: re-evaluate once the "Regression evidence" job in `publish.yml`
exceeds **30 minutes** (`gh run view <id> --json jobs` shows start and end). Below that line,
adding a mutation needs no decision.

**Re-evaluated 2026-10-30 (DEV-3910): the run stays full, it is SPLIT.** The line was crossed by far —
58.5 min for 407 mutations at the 12.1.0 publish, 53 min for 442 at 12.1.1, almost all of it the cold
start below. Both workflows now run the gate as a matrix of jobs (four then, five since 2026-12-23), each `--shard=i/N` of the same
selection: every mutation in exactly one shard, unit and e2e mutations dealt out separately so no shard
collects the slow ones, nothing cached or skipped. The new trigger: **the slowest shard exceeds 30
minutes → raise the shard count** (matrix and `--shard` together, one line per workflow). It did at the
12.20.1 publish (32 min for the slowest of four at 1000 mutations), hence five. What the split
must keep is pinned by `tests/unit/mutation-sharding.spec.ts`:

| Property | Why it is load-bearing |
|----------|------------------------|
| Every mutation in exactly one shard (mutation `mutation-shard-drops-residue`) | a lost mutation is invisible — every shard is green, each honestly reporting what it ran |
| The matrix lists 1..N for the N `--shard` names (mutations `evidence-matrix-misses-a-shard`, and `evidence-plan-lists-fewer-shards` for the on-demand plan job) | a shorter matrix never starts the missing shards |
| `fail-fast: false` in both workflows | GitHub cancels the rest of a matrix on the first failure, and with it their verdicts |
| One issue per red run, from the `regression-evidence-report` job after the matrix | two red shards each looking for an open issue at once both create one |

A shard that holds none of a non-empty selection (`--id=<x>` with five shards) ends 0 and says so; an
empty SELECTION still fails before sharding (2 for `--since` / `--no-infra`, 1 for an unmatched
`--id`). `regression-evidence.yml` takes a `shards` input (default 5) so a single `--id` run can use
one job. `/lt-dev:publish` reads the workflow run's conclusion, which any red shard turns red.

**More shards stop helping at the slowest single mutation.** A mutation that makes tests HANG costs
retries × timeout per red test — 3 attempts × 60 s in low-resource mode. At 12.1.1 four such mutations
took 44 % of all lane time, the largest (`gridfs-upload-source-error-unhandled`) ~18 minutes on its
own, so no shard count brings a shard below that. When the slowest shard is one such mutation, shorten
the spec's failure path (a tighter per-test timeout, a fail-fast assertion), not the split.

Not part of `pnpm run check` — it edits source and re-runs whole e2e suites. It belongs in review
and on the publish path. It is also reachable on demand, without cutting a release:

```
gh workflow run regression-evidence.yml --ref develop                      # the full registry
gh workflow run regression-evidence.yml --ref develop -f args="--no-infra" # the unit subset
```

**Why that matters, and what it cost to learn (11.36.3).** The gate lived only in `publish.yml`,
which triggers on `release: released`. So the only way to observe it on a CI runner was to cut a
release — and when it reported `0/51 mutations confirmed`, diagnosing that required cutting another
one. A gate you cannot run without shipping is a gate you cannot debug.

**A verdict must carry its reason.** `INCONCLUSIVE` exists so a crashed, timed-out or starved run is
not counted as evidence — but the first version reported the verdict and discarded the output that
explained it. `classifyRun()` now attaches the last 25 lines (`tailOf`) and names the exit code.

**The parser must strip ANSI, and this is the load-bearing part.** vitest COLOURS its summary on a CI
runner, so the line carries escape sequences between `Tests` and the number; `\s+` matches whitespace,
never an escape. The count therefore did not parse in CI — and it never had. The *previous* verdict
was `failedCount ?? 'some'` with `ok: true` on any non-zero exit, so it never needed the count: on the
publish path the gate had been accepting a crash, a timeout or a collection error as "went red".

Two consequences worth stating plainly:

1. Requiring a real failure count is what makes the gate a check rather than a rubber stamp. Do not
   relax it back to "non-zero exit is enough" — that is the defect, not a convenience.
2. **Mutation confirmations from CI runs before 11.36.3 are not evidence.** They were verified
   locally (where output is colourless) and stamped in CI. The first trustworthy full-registry run on
   a runner is the `51/51` from the 11.36.3 retag.

Anything that PARSES a spawned run's output belongs behind `stripAnsi()`: the same command is
colourless on a pipe and colourised on a runner, so a regex tested locally can be reliably wrong in
exactly the environment where the answer matters.

### The cost is vitest's cold start, not the tests

Worth knowing before optimising the wrong thing: the specs behind all 306 e2e mutations add up to
**~40 seconds**. The step takes ~740s. The remaining ~700s is paying vitest's startup — process
spawn, transform, module graph, mongod connect, DB create and drop — once per mutation, 1002 times.
That work is largely single-threaded I/O and barely scales with cores: the full registry measures
**744s on a 12-core laptop and 777s on a 4-vCPU CI runner**.

So it parallelises well, and `--jobs` does exactly that: **744s → 399s (1.87×) at 4 jobs**. Verified
by diffing all 49 verdicts against a sequential run (measured at the 49-mutation registry) — a
parallel mode that changes a verdict is not
an optimisation, it is a broken safety net.

**A mutation writes into the source tree**, which is why N cannot simply run at once: two mutations
in one tree would see each other's edits and the specs would answer about a source state nobody
registered. Each worker therefore gets its own `git worktree`, with `node_modules` symlinked from
the main checkout (pnpm's internal links are relative, so one symlink serves every worktree).

That isolation has a consequence: a worktree is at **HEAD**, so parallel mode tests COMMITTED code.
When `src/` or `tests/` is dirty — or `--allow-dirty` is passed — the run says so and falls back to
sequential. A fast answer about the wrong source is worse than a slow answer about the right one.
`tests/unit/mutation-jobs-planning.spec.ts` pins that decision. Between runs the registry is kept from rotting by
`tests/unit/regression-evidence.spec.ts`, which asserts every `find` still matches its target
**exactly once**: a stale mutation would silently become a no-op, and a no-op "confirms" evidence
that was never checked.

`tests/unit/regression-evidence.spec.ts` also enforces the other direction — every registered
mutation must be referenced by some `@regression` block, and each referenced mutation must actually
run the file the tag lives in.

Free prose ("Regression guard: …") is untouched by any of this. It predates the convention and often
sits on tests whose defect has no reachable mutation any more; retro-fitting it would produce
ceremony, not evidence. **The tag is the promise.**

### What a reviewer must ask for

When a change adds or edits a test that claims to fix or pin a bug:

1. **"Show me it red."** Either the `@seen-failing` line with a registered mutation id, or the
   pasted output of `pnpm run check:mutations -- --id=<id>`.
2. **"Which cases went red, and under which driver/configuration?"** One red case where you expected
   four means the mutation is not the defect, or the coverage is narrower than claimed.
3. **"Would a permissive fixture also make this pass?"** For anything driving an authorization hook,
   the paired refusal case is mandatory — without it, a rule that has silently gone permissive
   explains the green just as well as the fix does.
4. **"Is the mutation the defect, or a proxy for it?"** A mutation that breaks everything proves
   nothing about the specific behaviour.

## `disableConsoleIntercept` — why both runners set it

**Rule: both vitest configs in THIS repo set `disableConsoleIntercept: true`, because both were
measured and both showed exposure. Do not remove it to get per-file console attribution back
without reading this first — and do not copy it into another repo without measuring there.**

It is the fix for an `EnvironmentTeardownError` that failed `pnpm run check` roughly **1 run in
10**, with every test green:

```
EnvironmentTeardownError: [vitest-worker]: Closing rpc while "onUserConsoleLog" was pending
 Test Files  108 passed (108)
      Tests  2300 passed | 1 skipped (2301)
     Errors  1 error
```

### The mechanism

vitest normally replaces `globalThis.console` in every worker (`setupConsoleLogSpy()`) and
forwards each write to the main thread as an `onUserConsoleLog` RPC. At worker teardown
`execute()` does **not** await those calls — it rejects whatever is still in flight:

```js
rpc.$rejectPendingCalls(({ method, reject }) =>
  reject(new EnvironmentTeardownError(`Closing rpc while "${method}" was pending`)))
```

The rejection surfaces as an unhandled error and fails the run. So a console write from the last
test of a file can lose a race against its own cleanup.

`disableConsoleIntercept: true` skips `setupConsoleLogSpy()` entirely, so the custom console is
never installed. Worker-side, `rpc.onUserConsoleLog` has exactly ONE caller — `sendLog()` inside
that console (`vitest/dist/chunks/console.*.js`); every other reference is main-process reporter
code. No spy, no caller, nothing that can be pending. **That is a structural fix, not a reduced
probability** — which matters, because the rate is load-dependent and no number of green runs
would have proved it.

### The cost, and why it is not what it looks like

The obvious reading — "you lose the `stdout | <file>` prefix" — is wrong, and both configs said so
until it was measured. With the intercept ON, the default reporter **swallows console output from
PASSING tests entirely** in a piped run (which is how CI and every piped `check` runs). Removing it
does not strip a prefix; it makes previously invisible output appear:

```
nest-server unit    disableConsoleIntercept: false -> 0 visible lines
                    disableConsoleIntercept: true  -> 8-9 visible lines
```

The range is not sloppiness: three of those lines are the rate-limit-store capacity warning, whose
count depends on how many counters a run happens to create, so the total moves between runs. Quote a
range when a measurement varies — a single number invites the next reader to treat a normal 8 as a
regression from 9 and go looking for it.

**And count the writes, not one phrasing of them.** A first attempt at re-measuring this grepped for
`Configured for|No local config` and reported **1**, because the other seven lines are a hub-buffer
warning, a ConfigService merge notice, three rate-limit warnings and two dev auth URLs — none of
which match those words. That reads as "no exposure" and is the same artefact as counting reporter
output, arrived at from a different direction. Diff a flag-off run against a flag-on run instead;
the difference IS the answer, and it cannot be narrowed by a pattern.

Measure by flipping the value IN THE CONFIG. A CLI override does not win against a config value —
a first attempt at this measurement was worthless for exactly that reason.

**And it does not point the same way in every suite.** In an e2e config, where the reporter DOES
print passing-test output, the intercept adds a header line per write, so removing it roughly
halves the volume. Same flag, opposite ledger.

That direction is the finding; do not quote a figure for it. The `57 → 37` this line used to carry
came from a comment in the starter's own config (`vitest-e2e.config.ts:96`, "this run went from 57
visible lines to 37") that nobody here has re-run, and whose scope is ambiguous — the paragraph
above it discusses a single-spec run, so the numbers may describe one file or the whole suite.
**Where a number has not been measured, state the direction and stop.** The claim that matters —
that the ledger flips in an e2e config, because that reporter does print passing-test output — needs
no figure at all, and a figure nobody can source invites the next reader to treat it as a baseline.

### Not a rule to apply blindly — measure both sides

`nest-server` sets it in both runners because both showed exposure. That is a finding here, not a
default. `nest-server-starter` deliberately sets it ONLY in the e2e config, `nuxt-base-starter`
and `offers` set it nowhere — each after measuring.

The trap is the measurement itself. Counting `grep -cE '^(stdout|stderr) \| '` reports what the
REPORTER PRINTS, not the RPC traffic — so a suite with 114 suppressed writes measures 0 and looks
immune. That artefact produced a wrong "zero exposure" verdict in the starter before
`nuxt-base-starter` caught it. The honest procedure is:

1. Exposure — does the suite make `console.*` calls at all? (Nest `Logger` output does not count;
   it bypasses the intercept.)
2. Cost — visible lines with the flag versus without, flipped in the config.
3. Does it actually flake? Write COUNT does not predict the race; write TIMING relative to the end
   of a file does. The starter's unit suite makes 114 writes and did not flake in 15 runs;
   nest-server's makes 9 and flaked about 1 in 10.

Where a suite flakes AND the noise cost is high, the better fix is neither option: silence the
writes at the source. `nuxt-base-starter` measures 0 writes and 0 noise because its
`tests/unit/setup.ts` mocks `console.debug`/`console.info` globally.

### Three things that made this expensive to diagnose

1. **It is a race, not a late log.** Every spec involved `await`s correctly. Hunting for an
   unawaited promise finds nothing and sends you the wrong way.
2. **The reported file is not the cause.** vitest attributes the unhandled rejection to whichever
   file's worker was running ("It doesn't mean the error was thrown inside the file itself").
   The file it named logs nothing of its own.
3. **A wrong explanation survives five green runs.** The first diagnosis here — a keep-alive
   socket holding a handle — was plausible, fitted the observation, and was WRONG; a bisect with
   the suspected file excluded still reproduced it. At ~1 in 10, a handful of green runs is not
   evidence of anything. Bisect, or do not claim a cause.

### Where the output actually came from

Worth recording, because `tests/setup.ts` looks like it already handles this and does not — and
because the obvious remedy is the wrong one.

**Only raw `console.*` calls feed the RPC. Nest `Logger` output does not.** vitest replaces
`globalThis.console` and nothing else; it does not patch `process.stdout`/`stderr`. Nest's
`ConsoleLogger` writes straight to those streams, so its output reaches the terminal without ever
becoming an `onUserConsoleLog` call. Verified both ways: a `[Nest] … DEBUG …` line carries no
`stdout | <file>` prefix, while every attributed line traces to a bare `console.*`.

The consequence is the useful part: **silencing the Nest logger does nothing for this flake.**
`Logger.overrideLogger(['error','fatal'])` — and any per-spec capture of `logger.error` — is noise
reduction, not a fix. Reaching for it because the loud lines look like the culprit is a dead end.

The writes that actually fed the RPC:

| Source | Call |
|--------|------|
| `common/helpers/config.helper.ts` | `console.info` — "Configured for: …" (filtered in `tests/setup.ts` since 12.0.0), the local-config notice |
| `common/services/config.service.ts` | `console.warn` from `mergeConfig` — since 12.0.0 only when `warn: true` is passed (the constructor used to default to it and dumped the whole config) |
| `common/services/rate-limit-store.ts` | `console.warn` from `InMemoryRateLimitStore.hit` — a Nest `Logger` since 12.0.0, so no longer an RPC source |
| `modules/hub/hub-buffer.ts` | `console.debug` from `readShared` |
| `modules/better-auth/…-email-verification.service.ts` | `console.log` from `logAuthUrlForDevelopment` |

### Separately: capture the error output a spec EXPECTS

Independent of the flake, and still worth doing — `captureExpectedLogs()` in
`tests/helpers/expected-log-output.ts`. A spec that deliberately drives a failure path (SMTP down,
Redis refused, GridFS chunks missing) otherwise prints `logger.error` plus stack traces on a GREEN
run. That is the same "output that is always there is output nobody reads" argument the rest of
this file makes, and the helper RETURNS what was logged so the message becomes an assertion rather
than noise. Four specs use it; three gained a real assertion in the process, and one —
`'re-throws a send failure after logging it'` — had never asserted the half of its name after the
comma.

Do not reach for a global silence instead: `Logger.overrideLogger([])` would also silence the
failing run, removing the diagnostics you need exactly when something breaks.

## A catch that asserts nothing makes its test pass on every outcome

**Rule: a `catch` block in a test either asserts something that could be false, or rethrows. Never
`expect(error).toBeDefined()`, and never an empty body.**

The shape, which reads as careful error handling and is the opposite:

```typescript
try {
  const response = await testHelper.rest('/iam/two-factor/enable', { statusCode: 200 });
  expect(response).toBeDefined();
} catch (error) {
  expect(error).toBeDefined();   // ← both branches assert "something happened"
}
```

`testHelper.rest()` throws when the status does not match — that is what passing `statusCode` is
for. The catch swallows exactly that throw. The case is green whether the endpoint works, answers
404, 500s, or is not routed at all.

### What it was hiding, measured

Removing the swallow from `better-auth-plugins.story.test.ts` turns **17 of its 45 cases red**. All
are status-code mismatches — `404` where `200` was declared, `400` where `401` was, and the reverse.
None describes a broken user path. They are expectations written against assumptions nobody could
check, because the catch hid the answer for the whole life of the test.

### Why they were not simply fixed

Writing down what each endpoint currently answers would be **worse than leaving them**: it turns a
test that checks nothing into one that certifies possibly-wrong behaviour, and freezes it. Deciding
what each endpoint *should* answer is real investigation — 40 blocks across 6 suites — and belongs
in its own change.

`tests/unit/swallowing-catch-baseline.spec.ts` therefore locks the count at its current value
instead. It may fall, never rise; a new suite gaining the pattern fails separately from the total,
because a flat total can still hide a migration into a fresh file. When you fix a batch, lower the
baseline in the same commit — the failure message tells you the number.

### The sibling shape: a guard that is never false

```typescript
it('should build the frontend URL', () => {
  if (config.callbackURL) {      // ← set in NO environment of this repo
    expect(url).toContain('token=');
  }
});
```

Two such cases lived in `better-auth-email-verification.story.test.ts` and asserted nothing for
their entire life. They were deleted once `tests/unit/verification-link.spec.ts` covered the
behaviour unconditionally. **A guard that depends on configuration must be checked against the
configuration that actually exists** — `grep` for the key in `config.env.ts` before trusting one.

## Known coverage gap: no load-test baseline for the auth endpoints

`tests/k6/` holds a health-check load script and a memory soak test (`memory-test.sh`), but nothing
for the auth endpoints — no endpoint scripts, no baselines for them. That is recorded here rather than
quietly absent, because one specific question is unanswered and a reader should not have to infer it
from silence:

> Under concurrent password-reset load, at what request rate does the added key-derivation work
> saturate the libuv threadpool?

The shape of the concern, for whoever picks this up: `crypto.scrypt` and node `bcrypt` both dispatch
to the libuv threadpool (default size **4**, shared with `fs`, `dns`, `zlib` and every other crypto
consumer in the process). Since 11.38.0 a single password reset occupies a slot for **two**
derivations rather than one — measured locally at ~76 ms (scrypt, N=16384/r=16) plus ~86 ms (bcrypt
cost 10). `/iam/request-password-reset` is unauthenticated, and the IP-axis `betterAuth.rateLimit`
is off unless configured. Threadpool exhaustion also does not present locally: four concurrent
resets stall every other threadpool consumer in the process, so the symptom appears far from the
cause.

The vector predates 11.38.0 — Better-Auth already hashed on reset — so this is an amplification
factor roughly doubling, not a new exposure. It is not scaffolded here because a load profile
belongs with a running API and an agreed traffic shape, not bolted onto a static review.

## A test that reads `CI` answers differently on a runner

**Rule: when a spec drives behaviour that depends on the `CI` environment variable, it must PIN the
variable — never inherit it.** Otherwise the assertion means one thing on a laptop and another on a
runner, and the laptop is where it gets written.

`scripts/check-overrides.mjs` is the case: an unverified suppression is TOLERATED locally and
ESCALATED to a hard failure under `CI`, deliberately, because a skip nobody reads is
indistinguishable from a check that ran. `tests/unit/check-overrides.guard.spec.ts` spawns that
guard, so every case it runs inherits whatever `CI` the surrounding process has.

One case did not pin it, asserted `status === 0`, and passed locally for its whole life. It failed
the release CI run for 11.40.0 — the first time it had ever executed on a runner. The fix is one
line (`env: { CI: '' }`); the point is that nothing would have found it earlier, because the
environment that breaks it is the one nobody runs tests in by hand.

**Before a release, run the unit suite the way a runner sees it:**

```bash
CI=true npx vitest run --config vitest.config.mts --reporter=dot
```

Deliberately NOT wired into `check`. It would run all 2381 unit tests a second time — about 40s on
every local check — to protect against a class that currently has exactly one member, and CI itself
already catches it at the cost of one failed PR run. Revisit that trade if a second env-dependent
spec appears; the balance is about how many, not about principle.

## Consumer gate: the starter runs BEFORE publish, not after

`pnpm run check:consumer` builds the tarball (`pnpm pack`), installs it into a **throwaway copy** of
`nest-server-starter`, and runs the consumer's own checks against it.

```bash
pnpm run check:consumer                            # full: the starter's own `check`
pnpm run check:consumer -- --fast                  # typecheck + build + tests (~5 min)
pnpm run check:consumer -- --starter=<path>        # else ../nest-server-starter, or NEST_SERVER_STARTER_PATH
pnpm run check:consumer -- --keep                  # keep the workspace for inspection
```

It is not a duplicate of `pnpm run check`. This repo's suite exercises `src/server` — a consumer
that, by construction, tracks every framework change in the same commit and imports `src/` by
relative path. The starter does neither: it subclasses the shipped `Core*` classes and consumes
`dist/` through the package's public entry points. It therefore catches what nothing else can: a
`files`/`exports` mistake that drops something from the tarball, a signature change only a
**subclass** notices, a `devDependency` used at runtime by framework code, and behaviour that
differs under the starter's configuration.

**The copy is updated the way a consumer updates, not merely re-pointed (11.41.4).** Before the
checks, `alignConsumerPins()` applies the starter's own `pnpm run update` rule
(`extras/sync-packages.mjs`, rule in `extras/align-package-versions.mjs`) to the tarball's manifest:
a pin the starter already declares is raised to the framework's version when that is newer, in the
section the starter keeps it — never lowered, added or moved to another section. Without it the gate
tested a state no documented path produces, and refused 11.41.4 although the tarball was sound: the
starter still pinned `@nestjs/common` 11.2.1 against the tarball's 11.2.6, `@nestjs/schedule` was
installed twice and `CronJobs extends CoreCronJobs` stopped type-checking. Every release that raises
a shared exact pin would hit the same wall, because the starter is bumped only AFTER the npm publish.
The gate prints each raised pin — those are the pins every consumer has to raise too, so the
migration guide must list them. Pinned by `tests/unit/check-consumer-align.spec.ts` (mutation
`consumer-gate-skips-pin-alignment`).

**What the framework ships follows across sections; what it only develops with does not (11.42.15).**
Until then both the gate and the starter's script matched sections. nest-server keeps `mongodb` in
`dependencies`, the starter in `devDependencies` — and Better-Auth's MongoDB adapter resolves its
`mongodb` peer from that pin. Raising mongoose to 9.11, which needs mongodb ~7.7, therefore left the
starter on 7.6.0: two bson copies, the adapter's `instanceof ObjectId` failed, sign-in answered 401,
and the gate broke on 2026-10-06 (74/119 red). So a framework `dependencies` version now raises the
consumer's pin in either section (mutation `consumer-gate-same-section-only`).

The reverse direction stays closed on purpose: a framework `devDependencies` version raises only the
consumer's `devDependencies`, never a runtime pin. The better-auth trio is the reason — nest-server
holds it as devDependencies (its own test versions; the peer range is the contract), a project holds
it as dependencies and owns that version, because its api and app must resolve the same better-auth.
Letting the framework's test pin drive it would move the api on the next `pnpm run update` and leave
the app behind (mutation `consumer-gate-devdeps-drive-runtime-pins`).

One exception since 12.1.0: an **optional** framework peer (`peerDependenciesMeta.<name>.optional`).
mongoose, @nestjs/mongoose and mongodb arrive that way — pinned only as framework devDependencies,
kept by a MongoDB project as dependencies — so their runtime pin follows the framework's
devDependency, or `pnpm run update` would never raise them again. better-auth is a REQUIRED peer and
stays the project's call (mutations `consumer-gate-ignores-optional-peers`,
`consumer-gate-required-peer-as-optional`). `raiseSources()` in `scripts/check-consumer.mjs` and in the
starter's `extras/align-package-versions.mjs` encode all of this; the two must stay identical — a gate
that is more generous than the consumer's script certifies an update path nobody has, and one that is
narrower never tests the pins projects get.

Wired into `.github/workflows/publish.yml` before the publish step, with `--fast`. Deliberately not
on every push (~5 minutes), and deliberately not the starter's full `check` in CI: that also runs
the starter's own `pnpm audit` / `format:check` / `lint`, none of which say anything about our
tarball — a fresh advisory in one of the starter's own dependencies would otherwise block an
unrelated release.

## Consumer contracts: exercise the extension points, in executed code

**Rule: an overridable seam that only `src/server`'s defaults ever touch is an untested seam.**
`src/server` IS a consumer of `src/core`, but for a long time it was a consumer that took every
default — and a `@Restricted`/`checkRights()`/`securityCheck()` override documented only in a JSDoc
`@example` is never compiled, never type-checked and never run.

| Seam | Contract suite |
|------|----------------|
| `CoreFileService.checkRights()` | `tests/file-ownership.e2e-spec.ts` (+ the parity matrix, per driver) |
| `CoreModel.securityCheck()` | `tests/security-check-contract.e2e-spec.ts` |

A contract suite tests the SEAM, not one consumer of it. `security-check-contract` is the shape to
copy: its models' `securityCheck()` **records its own invocation** (`checkedFor`) as well as
narrowing fields, so "the response looks redacted" — which a `@Restricted` rule, `prepareOutput` or
a typo in the fixture would produce too — becomes "the hook ran, with this user, on this object".

## Mail: one real SMTP round trip

Every other mail test runs on `jsonTransport`, so the mail library could change its wire behaviour and
every suite would stay green. That stopped being acceptable when 11.41.5 moved nodemailer across a
major (9 → 10, a TypeScript rewrite) with no test that had ever sent a message through a real
handshake. `tests/unit/email-smtp-roundtrip.spec.ts` closes that: an in-process `smtp-server`
(devDependency, no Docker, hence the unit runner) on 127.0.0.1 with STARTTLS and AUTH-over-TLS-only,
and `EmailService.sendMail()` against it — delivered, upgraded, authenticated, attachment intact,
paired with refusals (wrong password; `requireTLS` against a server that cannot do STARTTLS).

One trap worth knowing before you extend it: `smtp-server`'s `hideSTARTTLS` only removes the
capability from the EHLO reply — the command still works, and nodemailer with `requireTLS` issues it
anyway and upgrades. So `hideSTARTTLS` simulates a STRIPPED capability line (and the spec asserts the
upgrade there), while a server that genuinely cannot encrypt needs `disabledCommands: ['STARTTLS']`.
A refusal test written against `hideSTARTTLS` fails for the right reason: the mail went out encrypted.

## Structural invariants over `src/`

Some properties cannot be observed by running the code, only by reading it — and a runtime guard
catches the *failure*, never the *disarming* of the safety property.

| Invariant | Guard |
|-----------|-------|
| DI tokens live in import-free leaves (SWC/TDZ) | `tests/unit/import-cycle-invariants.spec.ts` |
| Internal calls forward the caller's `ServiceOptions` | `tests/unit/service-options-forwarding.spec.ts` |
| The parity matrix is complete and honest | `tests/unit/file-storage-parity-matrix.spec.ts`, `tests/unit/persistence-parity-matrix.spec.ts`, `tests/unit/core-module-parity-matrix.spec.ts` |
| Regression tests carry re-runnable evidence | `tests/unit/regression-evidence.spec.ts` |
| The core is valid as CommonJS AND ESM (no `require()`, `__dirname`, `import x = require()`, `import.meta`, relative dynamic `import()`) | `tests/unit/module-format-invariants.spec.ts`; `pnpm run check:esm` proves the loading half |
| The ESM package stays loadable by `require()` (no import from a CommonJS directory into the graph, no top-level `await`) and its CommonJS islands (`bin/`, `migrate/helpers/`) load in place | `tests/unit/module-format-invariants.spec.ts`, `tests/unit/package-format-contracts.spec.ts`; `pnpm run check:manifest` repeats it against the packed build |
| Type-aware lint is armed (flag, `oxlint-tsgolint`, `no-floating-promises: error`) | `tests/unit/lint-type-aware.spec.ts` |
| The core lints clean with nest-server-starter's oxlint configuration, in the vendor layout (what every vendor project's `lint` sees) | `pnpm run check:vendor-lint`; `tests/unit/check-vendor-lint.spec.ts` (mutations `vendor-lint-*`) |
| The core needs no MongoDB library (12.1.0+): no static value import of `mongoose` / `@nestjs/mongoose` / `mongodb`, both model-description sources agree | `pnpm run check:without-mongodb` (dist, packages unresolvable; `:package` installs the tarball without them); `tests/unit/persistence-model-descriptor.spec.ts`; `tests/unit/import-cycle-invariants.spec.ts` (the compat leaf) |

`service-options-forwarding` is 11.33.1 generalised: inside `src/core/`, a method that HAS the
caller's context must pass it to every internal call that accepts one. Passing a local derived from
it counts (`const config = { ...serviceOptions, … }`). A call that must genuinely run context-free
says so at the call site — the opt-out is a claim about authorization, so it belongs in the diff:

```typescript
// serviceOptions-forwarding: <why this call must not carry the caller's context>
```

## Test Best Practices

1. **Always run tests before completing changes**: `pnpm test`
2. **Production-ready = all tests pass** without errors
3. **Use TestHelper** for GraphQL and REST API testing
4. **Clean up test data** in `afterAll` hooks
5. **Unique test data** - Use timestamps/random strings to avoid conflicts
6. **One contract, one matrix** — see "Behaviour matrices" above before writing a second suite for
   the same contract with a different implementation
7. **A regression test carries `@regression` + `@seen-failing`** — see "Regression tests must carry
   their evidence"

## Test File Structure

```typescript
import { Test, TestingModule } from '@nestjs/testing';
import { TestHelper } from '../../src';

describe('Feature Name', () => {
  let testHelper: TestHelper;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [ServerModule],
    }).compile();

    const app = moduleFixture.createNestApplication();
    await app.init();
    testHelper = new TestHelper(app);
  });

  afterAll(async () => {
    // Cleanup test data
    await app.close();
  });

  it('should do something', async () => {
    const result = await testHelper.graphQl({
      name: 'someQuery',
      type: TestGraphQLType.QUERY,
      fields: ['id', 'name'],
    });
    expect(result.data.someQuery).toBeDefined();
  });
});
```

## WebSocket/Subscription Tests

When testing GraphQL subscriptions, use `httpServer.listen(0)` instead of `app.listen()`:

```typescript
// CORRECT: No startup log, dynamic port
await app.init();
const httpServer = app.getHttpServer();
await new Promise<void>((resolve) => {
  httpServer.listen(0, '127.0.0.1', () => resolve());
});
const port = httpServer.address().port;
testHelper = new TestHelper(app, `ws://127.0.0.1:${port}/graphql`);

// Cleanup in afterAll
if (httpServer) {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
}
await app.close();
```

```typescript
// WRONG: Produces "Nest application successfully started" log
await app.init();
await app.listen(3030);
```

**Why:**
- `app.listen()` triggers NestJS startup log -> noisy test output
- Dynamic port (`0`) avoids port conflicts between parallel tests
- Explicit `httpServer.close()` prevents open handle warnings

## TestHelper Reference

Full documentation for TestHelper (REST, GraphQL, Cookie support):
`src/test/README.md` (also available in `node_modules/@lenne.tech/nest-server/src/test/README.md`)

## Common Test Issues

- **Tests timeout**: Ensure MongoDB is running
- **Open handles**: Run vitest with `--reporter=hanging-process` to debug
- **Data conflicts**: Use unique identifiers per test
- **"NestApplication successfully started" log**: Use `httpServer.listen()` instead of `app.listen()`
