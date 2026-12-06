# Persistence Rules (MongoDB, PostgreSQL, MySQL and MariaDB)

These rules apply to every model, service and query — in `src/core/` and in projects. The design and its
reasoning are in the db-agnostic design plan (internal, not part of this repository); which database a project uses is decided by
`docs/choosing-a-database.md`; the configuration reference is the "Data Sources" row of
`.claude/rules/configurable-features.md`.

## One pipeline, one store per model

`CrudService` runs every call through the same security pipeline (`process()`) and hands the database work to the
model's **data store** (`DataStore<T>`, `common/persistence/data-store.interface.ts`): `MongooseDataStore` on MongoDB,
`SqlDataStore` on PostgreSQL, `MysqlDataStore` (the same policies, MySQL's statements) on MySQL and MariaDB. What else
differs per SQL database — schema, role check, leases — is the source's `SqlDialect` (`sql/sql-dialect.ts`). A model
reaches its store by being registered with
`CorePersistenceModule.forFeature([{ name, schema, model }])`; `database` routes it to a source.

| Do | Never |
|---|---|
| Register a model with `CorePersistenceModule.forFeature()` | `MongooseModule.forFeature()` for a model that may live in SQL — it stays on MongoDB and nothing routes it |
| Declare models with the framework's `Schema`, `Prop`, `SchemaFactory`, `InjectModel` (from `@lenne.tech/nest-server`, or `common/persistence/mongo/mongoose-compat.js` inside the core) | Import them from `@nestjs/mongoose` in the core — the core must load where MongoDB's libraries are not installed (`pnpm run check:without-mongodb`) |
| Reach a model through `this.dataStore` in a `CrudService`, or `@InjectStore(Model)` elsewhere | Call `this.mainDbModel.find(…)` — on a model routed to SQL the Mongoose model refuses every data method (`routed-model.guard.ts`) |
| Write ids as 24-hex strings (`generateId()`, `newObjectId()`, `isObjectIdLike()`) | `new Types.ObjectId()` / `instanceof Types.ObjectId` in the core — Mongoose may not be installed |
| Query with the Mongo-operator subset the SQL compiler supports (`$eq $ne $gt $gte $lt $lte $in $nin $exists $type $regex $not $and $or $nor $elemMatch $all $size`, dotted paths) | Build an aggregation pipeline for something the port offers (`count`, `sum`, `distinct`, `find` with `sort` / `skip` / `limit` / `sample`) |

## MongoDB's libraries are optional peers (12.1.0+)

`mongoose`, `@nestjs/mongoose` and `mongodb` are loaded through `common/persistence/mongo/mongo-packages.ts` — never by
a static value import in `src/core/`. `import type` is fine (erased), and so is the compat module, which records each
declaration and applies the real decorator where Mongoose is installed.

| Need | Use |
|---|---|
| The packages, where a feature cannot work without them (GridFS, a MongoDB migration) | `requireMongoPackages('<feature, in configuration words>')` — throws `MongoPackagesMissingError` naming what to install |
| Whether they are there | `optionalMongoPackages()` / `hasMongoPackages()` |
| A GridFS bucket | `createGridFsBucket(db, { bucketName })` |
| A Mongoose query check | `isMongooseQuery(value)` |
| An inline schema (no class) | `createSchema(definition, options)`; free-form fields `{ type: Object }` |
| An ObjectId field type in a decorator | `objectIdType()` |

Where Mongoose is not installed, a model's descriptor comes from what its decorators recorded
(`mongo/model-declarations.ts`), read through `mongo/declared-schema.view.ts`, which builds paths and indexes exactly
as Mongoose would. `tests/unit/persistence-model-descriptor.spec.ts` proves both sources agree for every shipped
model — **a new model the framework ships goes into `SHIPPED_MODELS` there.**

`CoreModule` connects MongoDB only when a source uses it (`usesMongoDb()`); otherwise `NoMongoConnectionModule`
provides `null` for the connection token, and `@InjectConnection()` receives `null`. A service that uses the connection
on its MongoDB path checks it.

## Native access in three tiers

| Tier | API | What still protects the data |
|---|---|---|
| 1 | `CrudService` / `DataStore` | everything: before-layer policies, database layer (RLS on PostgreSQL), tenant row check, output pipeline |
| 2 | `store.native(reason)` — the engine's own API, bound to the store's transaction | MongoDB: the Mongoose plugins. PostgreSQL: row-level security (same connection). MySQL / MariaDB: **nothing in the database**. HTTP interceptors |
| 3 | `store.raw(reason)` / `getNativeConnection(reason)` | PostgreSQL: row-level security. HTTP interceptors. Nothing else |

`reason` is mandatory and logged. Parameters only — an identifier (table, column) never comes from user input.

**MySQL and MariaDB: tenant isolation is the application's.** Neither database has row-level security, and a trigger
guard was measured and rejected (plan, phase 6). On these sources a tier-2/3 query on a tenant-scoped table MUST filter
by `tenantId` (and a write MUST set it) itself — a review treats a missing filter there as a cross-tenant leak, not a
style issue. The boot warns once per source.

## High-frequency paths

The "use direct Mongoose in system-internal hot paths" advice in `CLAUDE.md` applies to MongoDB, where the Mongoose
plugins still fire on `Model.create()` / `findByIdAndUpdate()`. The database-neutral form of the same advice is the
data store: `this.dataStore.insert()`, `updateById()`, `findById()`, `pushToArray()` skip `process()` (no cloning, no
output pipeline) and keep every policy — on MongoDB through the plugins, on PostgreSQL in the store. Prefer the store in
new code; it is the fast path on both databases.

## Schema on SQL

The framework creates and evolves tables from the model descriptors when a store is created, as the **owner** role:
new tables, columns, indexes and grants are applied; anything that could lose or reject data (type change, new unique
index, a rename collision, a table losing tenant isolation) stops the boot with the suggested statements — write a
migration (`migrate create <name> --sql`, `runSqlMigration()`). Declare a renamed field with
`@UnifiedField({ renamedFrom: 'oldName' })`. Never enable an engine's own `synchronize` or migration generator.

On MySQL / MariaDB a text field that is part of an index is `varchar(255)` (a longer value: 400), every other text
`longtext` — so adding an index to an existing text field is a type change. An index over more than 3072 bytes indexes a
prefix when it is a lookup index and is refused when unique. DDL commits on its own there: a run is serialized by
`GET_LOCK`, not a transaction, and a failed change leaves the statements before it applied.

## Connections to MySQL without TLS (12.15.0)

MySQL 8.4 signs accounts in with `caching_sha2_password`. While the server caches the account a scrambled proof
suffices; the first login after a restart (or `FLUSH PRIVILEGES`, a password change) needs the password, which a client
without TLS encrypts with the server's RSA key. mysql2 3.26+ fetches that key only when allowed
(GHSA-cc6q-ch5m-cffx) and otherwise fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED` — after the next MySQL restart, not
when it is tested. Every pool the framework opens goes through `createMysqlExecutor()`, which asks
`mysqlKeyRetrievalOption()` (`sql/mysql/mysql-transport.ts`):

| The URL carries … | Result |
|---|---|
| `ssl`, `socketPath`, `serverPublicKey` or `allowPublicKeyRetrieval` | the URL decides, in every environment |
| nothing, `local` / `ci` / `e2e` | the framework adds `allowPublicKeyRetrieval: true` (nobody sits in that network path) |
| nothing, any other environment, `mysql://` | boot refused with `MysqlTransportUndecidedError` naming the ways out |
| nothing, any other environment, `mariadb://` | left alone (`mysql_native_password` by default, no RSA key) |

| Do | Never |
|---|---|
| Open MySQL connections through `createSqlExecutor()` / the data store | A pool of your own without the same decision — it boots and fails after the next MySQL restart |
| Let the URL decide (`?ssl={"rejectUnauthorized":true,"verifyIdentity":true}`, `?allowPublicKeyRetrieval=false` for an account without RSA) | Set `allowPublicKeyRetrieval` in the options object next to a URL: mysql2 keeps the object's value over the URL's, so the project's `false` would turn into `true` |
| Recommend TLS with `verifyIdentity` | `{"rejectUnauthorized":true}` alone: mysql2 checks the host name only with `verifyIdentity`, so any certificate a trusted CA issued for any domain passes, and the password goes to whoever presents one. For an IP host it skips the name check altogether: only a private `ca` protects that connection |
| Open direct test connections to MySQL with `allowPublicKeyRetrieval: true` (`tests/helpers/mysql-test-db.ts`) | Rely on a warm server cache in a test — the e2e case flushes privileges first (mutation `mysql-pool-key-retrieval-dropped`) |

## Updates on MySQL / MariaDB

Two operators on one path, or on a path and a path inside it, are refused (`Updating the path … would create a
conflict`) — MongoDB's own rule; PostgreSQL chains them. Write such an update as one operator per path.

On every SQL database a path segment `__proto__`, `constructor` or `prototype` is refused: a compiler that builds an
object from path segments would otherwise reach `Object.prototype` — on MySQL that switched tenant isolation off for the
whole process. Never build an update path from request data without validating it against the model.

## Synchronized models (offline sync, 12.x)

`@PersistedModel({ sync: true | { idFormat, scope } })` makes a model synchronizable (`common/persistence/sync-model.ts`,
offline-sync plan §3.3). Only a model registered with `CorePersistenceModule.forFeature()`; a
model without `sync` keeps every behaviour bit for bit.

| Rule | Why |
|---|---|
| `version`, `deletedAt` and the change position (`syncSeq` on SQL, `syncAt` on MongoDB) are written by the store only — never put them in an input or update | they are stripped anyway; a version the caller could set would defeat the conditional change, a `deletedAt` would delete with update rights |
| Every framework delete of such a model leaves a tombstone (`CrudService.delete()`, `deleteById/One/Many`); `hardDelete` with `includeTombstones` is the purge's | a hard delete through a normal route reaches no client — the record stays on every device |
| Reads leave tombstones out; only the sync module passes `includeTombstones` (`ServiceOptions` or the port's options) | counts, distinct values and populated references must not show deleted records |
| A conditional change is `ServiceOptions.expectedVersion` on `CrudService.update()` / `delete()` — one statement with the version as its condition, `VersionConflictError` (409) on another version | read-then-write lets two clients both apply their change |
| A unique index applies to live records only, also for a missing value (MongoDB partial index, PostgreSQL `NULLS NOT DISTINCT … WHERE deleted_at IS NULL`, MySQL / MariaDB virtual `lt_lk_*` columns); a unique index inside an embedded object is refused | delete-then-recreate with the same value must work; tombstones keep no content, so their missing values must not collide |
| Making an EXISTING model synchronized is a migration on every database. SQL: the boot refuses with the statements (the `deleted_at` column, the live-only index, `DROP` of the full index it replaces); the other columns, the trigger and the numbering of existing rows follow automatically. MongoDB: the boot refuses with `SyncMigrationRequiredError` — drop the old unique indexes and give every document `version`, `deletedAt` and `syncAt` (the error prints both statements); Mongoose then builds the live-only indexes | a full unique index left in place refuses the second tombstone; a document without `syncAt` never reaches a client |
| No TTL on a synchronized model (refused at registration); no `replaceOne` / pipeline update on MongoDB (refused) | an expired record vanishes without a tombstone; a replacement carries no version increment |
| On SQL the database numbers changes: a trigger per table (PostgreSQL: advisory lock + sequence; MySQL / MariaDB: the counter row `lt_sync_counters`); a write that sets `sync_seq` itself is not renumbered. On MySQL / MariaDB every store write takes its number LAST instead (marks the row `-1`, then numbers it before COMMIT) | tier-2/3 writes are numbered too; on MySQL / MariaDB `FOR UPDATE` locks index gaps, and a write that held the counter while it waited for one deadlocked with a multi-row write (measured) — a multi-row write outside the store must lock its rows first and set the numbers last, as `updateRows()` does |
| On MySQL with binary logging, creating the triggers needs `SUPER` or `log_bin_trust_function_creators=1` for the owner account | MySQL refuses `CREATE TRIGGER` otherwise (error 1419); the application account never needs it |
| MongoDB stamps updates with `$currentDate` and inserts with the server clock read through `hello.localTime` — never `Date.now()` | application clocks differ between replicas; the pull's window relies on one clock |
| A model reaches `/sync` only with `@SyncService({ model, createInput, updateInput })` on its CrudService AND `sync.roles` for every operation (`pull`, `create`, `update`, `delete`); without roles an operation is ADMIN only | the roles of a project's own routes never reach the sync routes — a push without its own roles lets any reader overwrite |
| The sync module reads and writes through the model's CrudService only (`find`, `get`, `create`, `update`, `delete` with `expectedVersion`), never `native()` / `raw()` or the driver name; what differs it asks `store.capabilities` and `store.changeClock()` | the security pipeline (`process()`, `securityCheck()`, tenant policy, RLS) is the point; DEV-3819 forbids a lean path |
| A write that moves a synchronized record to another tenant or away from a scope user OUTSIDE `CrudService.update()` (store, native API, migration) calls `CoreSyncService.bumpAccessEpoch()` | only `CrudService.update()` reports such a move; otherwise the clients that lost the record keep their copy until a full resync |
| A write of a synchronized model OUTSIDE the CrudService (store, native API, migration) calls `CoreSyncService.notifyChange(model, tenantIds)` | only `CrudService.create()` / `update()` / `delete()` send a hint; without it online clients learn of the change at their next scheduled pull instead of at once — nothing is lost, it is only later |
| A data migration that changes rows of a synchronized table uses `runSqlMigration()` with `{ syncUpdate: { table, set, where } }`, never a bare `UPDATE` | the helper raises `version` and numbers the rows like a store write; a bare `UPDATE` keeps the old version, so a client's conditional push overwrites the migrated value without a conflict |
| Tombstones are removed only by the purge (`retention.tombstonesDays`), which moves the retention horizon first | a tombstone removed before the horizon passes it is never seen by a client whose cursor is older — the record stays on that device |
| A client id on create goes through `ServiceOptions.createId`, never inside the input | an input class keeps only the fields it declares — mapping it drops an `id` |

## Tests

A suite proves a behaviour on both databases: the `e2e` vitest project runs it on MongoDB, the `postgres` project on
PostgreSQL (`.claude/rules/testing.md`). MySQL and MariaDB are proven through the matrices (persistence, core modules,
where parity) and their own suites, not by a third run of the whole e2e suite. Read and prepare data through `tests/helpers/iam-test-db.ts` or the
application's stores — never through a MongoDB client of the suite's own, which reads the wrong database on
PostgreSQL. A contract with several implementations is a matrix (`tests/helpers/persistence-matrix.ts`).
