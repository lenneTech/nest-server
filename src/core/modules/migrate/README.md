# MongoDB State Store for Migrations

This module provides a MongoDB-based state storage for migration frameworks, offering a modern TypeScript implementation that is fully compatible with `@nodepit/migrate-state-store-mongodb`.

## Features

- ✅ **Full Backward Compatibility**: Drop-in replacement for `@nodepit/migrate-state-store-mongodb`
- ✅ **MongoDB 6+ Support**: Works with MongoDB 6.x, 7.x and newer versions
- ✅ **Modern TypeScript**: Written in modern TypeScript with full type safety
- ✅ **Cluster Support**: Built-in locking mechanism for clustered environments
- ✅ **Dual API**: Supports both callback-based and Promise-based APIs
- ✅ **No External Dependencies**: Uses only MongoDB driver already included in nest-server
- ✅ **Fully Tested**: Comprehensive E2E test suite with 25+ test cases

## Migration from @nodepit/migrate-state-store-mongodb

If you're currently using `@nodepit/migrate-state-store-mongodb`, you can migrate seamlessly:

### 1. Remove the old package

```bash
npm uninstall @nodepit/migrate-state-store-mongodb
```

### 2. Update your imports

**Before:**

```typescript
import { MongoStateStore, synchronizedUp } from '@nodepit/migrate-state-store-mongodb';
```

**After:**

```typescript
import { MongoStateStore, synchronizedUp } from '@lenne.tech/nest-server';
```

That's it! Your existing migrations will continue to work without any changes.

## Installation

If you're using `@lenne.tech/nest-server`, the migration functionality is already included:

```bash
npm install @lenne.tech/nest-server
```

## Usage

### Basic Usage

```typescript
import { MongoStateStore } from '@lenne.tech/nest-server';

// Simple string URI
const stateStore = new MongoStateStore('mongodb://localhost/mydb');

// Or with options
const stateStore = new MongoStateStore({
  uri: 'mongodb://localhost/mydb',
  collectionName: 'custom_migrations', // optional, defaults to 'migrations'
  lockCollectionName: 'migration_lock', // optional, for cluster environments
});
```

### With Callback API

```typescript
// Load migration state
stateStore.load((err, state) => {
  if (err) {
    console.error('Failed to load migration state:', err);
    return;
  }
  console.log('Current migration state:', state);
});

// Save migration state
const migrationState = {
  migrations: [{ title: '1234-my-migration.js', timestamp: Date.now() }],
  lastRun: '1234-my-migration.js',
};

stateStore.save(migrationState, (err) => {
  if (err) {
    console.error('Failed to save migration state:', err);
    return;
  }
  console.log('Migration state saved successfully');
});
```

### With Promise/Async API

```typescript
// Load migration state
try {
  const state = await stateStore.loadAsync();
  console.log('Current migration state:', state);
} catch (err) {
  console.error('Failed to load migration state:', err);
}

// Save migration state
try {
  await stateStore.saveAsync(migrationState);
  console.log('Migration state saved successfully');
} catch (err) {
  console.error('Failed to save migration state:', err);
}
```

### Synchronized Migrations (Cluster Support)

For clustered environments where multiple instances might try to run migrations simultaneously:

```typescript
import { MongoStateStore, synchronizedMigration, synchronizedUp } from '@lenne.tech/nest-server';

const migrationOptions = {
  stateStore: new MongoStateStore({
    uri: 'mongodb://localhost/mydb',
    lockCollectionName: 'migration_lock', // Required for synchronized migrations
  }),
  migrationsDirectory: './migrations',
};

// Run all pending migrations: a MigrationRunner under the lock
await synchronizedUp(migrationOptions);

// Or custom logic under the same lock. `migrationSet` is the loaded state (`lastRun`, `migrations`), not something
// that runs migrations
await synchronizedMigration(migrationOptions, async (migrationSet) => {
  // Only one instance at a time will execute this code
  // `migrations` is absent until the first migration was recorded
  console.log(`${migrationSet.migrations?.length ?? 0} migration(s) recorded`);
});
```

`synchronizedUp()` threw on every call until 12.1.0 (it called `up` on the loaded state, which has none). Since 12.1.1
it runs the `MigrationRunner` — the same runner as `migrate up` — under the lock.

### SQL migrations (PostgreSQL data sources)

On a PostgreSQL source the framework migrates the schema itself at boot (new tables, columns, declared renames,
non-unique indexes, row-level security, grants). Changes that can reject or rewrite stored rows — a changed column
type, a new unique index, a rename whose old and new column both exist — are never applied automatically: the boot
stops with `SchemaMigrationRequiredError`, listing each change with a **suggested** statement.

```bash
migrate create widen-budget --sql
```

writes a migration whose `up` / `down` call `runSqlMigration(ownerUrl, statements)`. Paste the suggested statements,
review them, add the reverse to `down`. They run as the table owner (`NSC__DATABASE__OWNER_URL`, i.e.
`database.ownerUrl`), in one transaction, under the advisory lock the boot's schema migration takes — so a replica
booting meanwhile waits and then finds nothing left to do. In a vendor-mode project the import points at the vendored
core automatically.

`NSC__DATABASE__OWNER_URL` in the server's environment needs the URL beside it: a `database` written as a URL string
is REPLACED by the variable (the environment merge turns it into `{ ownerUrl }`), so the boot refuses that
combination. Write `database: { url: … }` in the configuration, or set `NSC__DATABASE__URL` as well.

### Migration state on PostgreSQL (`SqlStateStore`)

A project whose default source is PostgreSQL keeps its migration state there instead of in MongoDB. Pass the OWNER's
URL to `createMigrationStore()` — it picks the store by the URL's scheme:

```javascript
// migrations-utils/migrate.js
const { createMigrationStore } = require('@lenne.tech/nest-server');

module.exports = createMigrationStore(process.env.NSC__DATABASE__OWNER_URL);
```

|                     | MongoDB (`MongoStateStore`)                                                            | PostgreSQL (`SqlStateStore`)                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| State               | one document in `migrations`                                                           | one row in `lt_migrations` (created on first use)                                                                                            |
| Run lock            | a document in `migrations_lock`, renewed every 15 s, broken after 60 s without renewal | a transaction-scoped advisory lock held for the whole run — it ends with the connection, so a replica killed mid-run leaves nothing to break |
| Opt out of the lock | `lockCollectionName: ''`                                                               | `lockCollectionName: ''` (or `new SqlStateStore({ url, lock: false })`)                                                                      |
| Connection          | the MongoDB URI                                                                        | the table owner (`database.ownerUrl`): migrations change the schema and every tenant's data                                                  |

The connection uses the first SQL engine the project has installed (`typeorm`, `kysely`, `drizzle`): the CLI runs
outside the application and cannot read `database.sqlEngine`. To pin one, export your own class:
`class Store extends SqlStateStore { constructor() { super({ engine: 'kysely', url: process.env.NSC__DATABASE__OWNER_URL }) } }`.

**Move the state when you switch.** A project that had MongoDB as its default source has its applied migrations in the
`migrations` collection. Pointed at the owner URL, `createMigrationStore()` starts from an empty `lt_migrations`, and the
next `migrate up` applies every migration again. Copy the state document's `lastRun` and `migrations` into the table
first (`await new SqlStateStore(ownerUrl).saveAsync(state)` with the document `MongoStateStore.loadAsync()` returns).
The Hub's Migrations panel refuses to run while the table is empty and the collection is not.

`MigrationRunner`, `synchronizedMigration()` and the `migrate` CLI accept either store. The advisory lock is held by an
open transaction for the length of the run: a server-side `idle_in_transaction_session_timeout` shorter than your
longest migration would end it early — leave that setting off (the default) for the owner role.

## API Reference

### MongoStateStore

#### Constructor

```typescript
new MongoStateStore(options: string | MongoStateStoreOptions)
```

**Parameters:**

- `options`: MongoDB URI string or configuration object
  - `uri`: MongoDB connection URI (required)
  - `collectionName`: Name of the collection to store migration state (default: 'migrations')
  - `lockCollectionName`: Collection name for locking mechanism (optional)

#### Methods

##### load(callback)

Loads the migration state from MongoDB (callback-based).

```typescript
load(fn: (err?: Error, set?: MigrationSet) => void): void
```

##### loadAsync()

Loads the migration state from MongoDB (promise-based).

```typescript
loadAsync(): Promise<MigrationSet>
```

##### save(set, callback)

Saves the migration state to MongoDB (callback-based).

```typescript
save(set: MigrationSet, fn: (err?: Error) => void): void
```

##### saveAsync(set)

Saves the migration state to MongoDB (promise-based).

```typescript
saveAsync(set: MigrationSet): Promise<void>
```

### Helper Functions

#### synchronizedMigration

Wraps migrations with a lock to prevent simultaneous execution in clustered environments.

```typescript
async function synchronizedMigration(
  opts: MigrationOptions,
  callback: (set: MigrationSet) => Promise<void>,
): Promise<void>;
```

#### synchronizedUp

Executes all pending migrations in a synchronized manner: a `MigrationRunner` under the state store's lock. Refuses a
`MongoStateStore` without `lockCollectionName` instead of running unsynchronized.

```typescript
interface SynchronizedUpOptions extends MigrationOptions {
  migrationsDirectory?: string; // default: `migrations` in the working directory, as for the `migrate` CLI
  pattern?: RegExp; // default: `*.ts` and `*.js`, never `*.d.ts`
}

async function synchronizedUp(opts: SynchronizedUpOptions): Promise<void>;
```

## How It Works

### State Storage

The migration state is stored in a MongoDB collection (default: `migrations`) as a single document containing:

```typescript
{
  migrations: [
    {
      title: 'migration-name.js',
      timestamp: 1234567890,
      description: 'Migration description'
    }
  ],
  lastRun: 'last-migration-name.js'
}
```

### Locking Mechanism

How the lock works, regardless of which entry point uses it:

1. A unique index is created on the lock collection
2. The migration process attempts to insert a lock document
3. Only one instance can successfully insert (others wait)
4. After migration completes, the lock is released
5. Waiting instances can then proceed

This ensures that in a cluster with multiple nodes, migrations run on only one machine at a time.

**Active by default for `migrate up` and `migrate down`.** Stores built by `createMigrationStore()` use the
lock collection `migrations_lock` unless another name is given, and `MigrationRunner.up()` / `.down()`
(the CLI's `up` / `down` commands) acquire that lock around the whole run. `down` joined later (DEV-2728): a
rollback is typically run while a deploy is failing, i.e. while replicas restart and each boots into
`migrate up` — outside the lock the two rewrote the migration state concurrently. `migrate list` only
reads and stays unlocked. This matters because the
container entrypoint runs migrations on **every** boot: without the lock, N replicas
starting together each read the same empty state and apply the same pending migration N
times. A replica that waited re-reads the state inside the lock and finds nothing pending.

With a single replica nothing changes — the lock is acquired and released uncontended.

Opt out by passing an empty lock collection name:

```javascript
module.exports = createMigrationStore(uri, 'migrations', ''); // no locking
```

A `MongoStateStore` constructed **directly** still locks only when you pass
`lockCollectionName` yourself; the default lives in `createMigrationStore()`.

The legacy `synchronizedMigration` / `synchronizedUp` helpers use the same lock and still
require `lockCollectionName` to be set explicitly (they throw otherwise).

## Examples

### Example: Migration File

Create a migration file in your migrations directory:

```javascript
// migrations/1234567890-add-user-email.js

'use strict';

const { MongoClient } = require('mongodb');
const { promisify } = require('util');
const { callbackify } = require('util');

const mongoUrl = process.env.MONGODB_URL;

module.exports.up = function (next) {
  callbackify(async () => {
    const client = await MongoClient.connect(mongoUrl);
    try {
      await client
        .db()
        .collection('users')
        .updateMany({ email: { $exists: false } }, { $set: { email: '' } });
    } finally {
      await client.close();
    }
  })(next);
};

module.exports.down = function (next) {
  callbackify(async () => {
    const client = await MongoClient.connect(mongoUrl);
    try {
      await client
        .db()
        .collection('users')
        .updateMany({}, { $unset: { email: '' } });
    } finally {
      await client.close();
    }
  })(next);
};
```

### Example: Running Migrations in Your Application

```typescript
import { MongoStateStore, synchronizedUp } from '@lenne.tech/nest-server';
import path from 'path';

async function runMigrations() {
  const migrationOptions = {
    stateStore: new MongoStateStore({
      uri: process.env.MONGODB_URL || 'mongodb://localhost/mydb',
      lockCollectionName: 'migration_lock',
    }),
    migrationsDirectory: path.join(__dirname, 'migrations'),
  };

  try {
    await synchronizedUp(migrationOptions);
    console.log('Migrations completed successfully');
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  }
}

// Run migrations on application startup
runMigrations().catch(console.error);
```

## Differences from @nodepit/migrate-state-store-mongodb

While maintaining full API compatibility, this implementation offers:

1. **Better TypeScript Support**: Full type definitions and modern TypeScript syntax
2. **MongoDB 7.x Support**: Works with latest MongoDB versions
3. **Async/Await**: Modern async patterns instead of callback-heavy code
4. **Better Error Handling**: More descriptive error messages
5. **No Additional Dependencies**: Uses only what's already in nest-server

## Testing

The module includes a comprehensive test suite with 25+ test cases covering:

- Initialization and configuration
- Error handling
- Loading and saving state
- Callback and Promise APIs
- Locking mechanism
- Parallel execution
- Backward compatibility
- MongoDB 7.x features

Run the tests:

```bash
npm test -- tests/migrate/mongo-state-store.e2e-spec.ts
```

## Migration Utilities

In addition to the state store, this module provides helpful utilities for managing migrations:

### createMigrationStore()

Factory function to create a migration store class for use with the migrate CLI:

```javascript
// migrations-utils/migrate.js
const { createMigrationStore } = require('@lenne.tech/nest-server');
const config = require('../src/config.env');

module.exports = createMigrationStore(config.default.mongoose.uri);
```

**Locking is on by default.** The third parameter defaults to `'migrations_lock'`, so
`migrate up` is serialized across replicas without any project change (see
[Locking Mechanism](#locking-mechanism)):

```javascript
createMigrationStore(uri); // collection 'migrations', lock 'migrations_lock'
createMigrationStore(uri, 'migrations', 'custom_lock'); // custom lock collection
createMigrationStore(uri, 'migrations', ''); // opt out: no locking
```

### getDb()

Helper function to get a database connection in your migrations:

```typescript
import { getDb } from '@lenne.tech/nest-server';

const db = await getDb('mongodb://localhost/mydb');
await db.collection('users').updateMany(...);
```

### uploadFileToGridFS()

Helper function to upload files to GridFS during migrations:

```typescript
import { uploadFileToGridFS } from '@lenne.tech/nest-server';

const fileId = await uploadFileToGridFS('mongodb://localhost/mydb', '../assets/image.png', {
  bucketName: 'images',
  filename: 'logo.png',
});
```

Since 12.0.0 a relative `relativePath` is resolved against the directory of the **migration** that calls the
helper (`../assets/image.png` above: an `assets` folder next to `migrations/`). Until then it was resolved against the
helper module's own directory — inside `node_modules/@lenne.tech/nest-server/dist` in npm mode; that location is still
tried when the file does not exist next to the migration, so paths written for it keep working.

The returned promise settles only after three guarantees hold:

| Guarantee                       | Behaviour                                                                                                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The bytes are stored            | Chunk completeness is verified before resolving (see `assertGridFsFileComplete()` below). An incomplete upload **rejects** and the incomplete file is removed, rather than returning an id that points at nothing |
| An unreadable source fails fast | A missing or unreadable file **rejects** with the underlying `ENOENT`. It used to hang forever, because `pipe()` does not forward read-stream errors                                                              |
| The connection is released      | The MongoClient it opens is always closed, on the success and the failure path alike. A leaked connection keeps the Node event loop alive and `migrate up` never exits                                            |

Since these are hard failures, a seed migration whose asset is missing or only partially stored now
fails the migration — and with the default `MIGRATE_FAILURE_POLICY=abort` in `docker-entrypoint.sh`,
the container refuses to start rather than booting with broken data. That is intentional: the point
of running migrations before the server is to find exactly this.

### assertGridFsFileComplete()

Verifies that every chunk of an already-stored GridFS file is present. `uploadFileToGridFS()` calls
it for you; call it directly to check files written by something else (a restored dump, another
service, a manual upload):

```typescript
import { assertGridFsFileComplete, getDb } from '@lenne.tech/nest-server';

const db = await getDb('mongodb://localhost/mydb');
await assertGridFsFileComplete(db, 'images', fileId, 'logo.png'); // throws if incomplete
```

Throws when the files document is missing entirely, or when fewer chunks are stored than its
`length` implies. It counts chunk documents rather than reading bytes back, so a chunk that was
written but truncated is **not** detected — the check targets the failure that actually occurs, a
connection lost mid-upload. Empty files are valid and pass: GridFS stores a zero-byte file with no
chunk documents at all.

### Migration Templates

Ready-to-use template for nest-server projects:

**Project Template**: `dist/core/modules/migrate/templates/migration-project.template.ts`

This template automatically imports `getDb()` and `uploadFileToGridFS()` from nest-server, along with your project's config. It's ready to use with zero configuration.

**Vendor mode (12.0.0+):** a project with the core vendored into `src/core/` has no `@lenne.tech/nest-server` package, so
`migrate create` rewrites the template's `'@lenne.tech/nest-server'` import to the relative path from the migrations
directory to the vendored core (e.g. `'../src/core'`). It does so only when the package does not resolve from the
project and the core it runs from has its own `index`; in npm mode the template is written unchanged. In an ES module
project (`"type": "module"` in the package scope of the migrations directory) the path names the entry file,
`'../src/core/index.js'`, because ESM resolves no directory (12.12.0; before, `migrate up` stopped with
`ERR_UNSUPPORTED_DIR_IMPORT`). The same applies to `migrate create --sql`. The path always names the source core, also
while a build lies in `dist/`: `bin/migrate.js` then runs the compiled CLI, and until 12.12.1 the path was computed from
its location, so such a migration imported `'../dist/src/core/index.js'` (`'../dist/core/index.js'` with
`rootDir: 'src'`).

### TypeScript Loader

`helpers/ts-compiler.js` lets the migrate CLI load TypeScript migrations and `config.env.ts`:

```bash
migrate up --compiler="ts:./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/helpers/ts-compiler.js"
```

Since 12.0.0 it compiles `.ts` / `.cts` / `.mts` with **SWC** (`@swc/core`) instead of ts-node. It strips types and
lowers decorators with the options of the `tsc` build (target `es2022`, legacy decorators with metadata, define
semantics for class fields), and type-checks nothing — `tsc` and the IDE do that. It needs `@swc/core` in the project
(`pnpm add -D @swc/core`; starter-based projects have it), resolved from the working directory. The same file runs
the dev server from source: `node -r <path>/ts-compiler.js src/main.ts`.

It covers both module systems: a `require` hook for CommonJS, and Node module hooks, registered on load, for ES
modules — an ESM project's entry and everything it imports. Both map a `./x.js` specifier to `./x.ts` when only the
source exists. The module hooks run through `module.registerHooks()` on Node 24.12+ and 26+, so Node 26 prints no
`module.register()` deprecation (DEP0205) on every start and migration (12.8.3); Node 22, 24.0–24.11 and 25 keep
`module.register()` with `ts-compiler-hooks.mjs`, which none of them deprecates. The implementation is `ts-compiler.cjs`; `ts-compiler.js` is the established
entry path and forwards to it. `helpers/package.json` declares `"type": "commonjs"`, so that path works in CommonJS and
ESM projects, in npm and vendor mode.

Production images do not use it: migrations are compiled with the build and run as `.js` (see
[Extension-agnostic identity](#extension-agnostic-identity-safe-source--compiled-js-transition)).

## Complete Setup Guide

For a complete step-by-step guide on migrating from @nodepit/migrate-state-store-mongodb, see [MIGRATION_FROM_NODEPIT.md](./MIGRATION_FROM_NODEPIT.md).

### Quick Setup (No External Dependencies!) 🚀

**No need to install the `migrate` package!** nest-server now includes a built-in migration CLI.

1. Make sure `@swc/core` is a dev dependency (`pnpm add -D @swc/core`) — the `--compiler ts:…` loader
   below compiles TypeScript migrations with it (since 12.0.0; ts-node before, see
   [TypeScript Loader](#typescript-loader))
2. Create `migrations-utils/migrate.js` using `createMigrationStore()`
3. Add migration scripts to your `package.json`
4. Run migrations using the built-in CLI

**Example package.json scripts:**

```json
{
  "scripts": {
    "migrate:create": "migrate create --template-file ./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/templates/migration-project.template.ts --migrations-dir ./migrations --compiler ts:./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/helpers/ts-compiler.js",
    "migrate:up": "migrate up --store ./migrations-utils/migrate.js --migrations-dir ./migrations --compiler ts:./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/helpers/ts-compiler.js",
    "migrate:down": "migrate down --store ./migrations-utils/migrate.js --migrations-dir ./migrations --compiler ts:./node_modules/@lenne.tech/nest-server/dist/core/modules/migrate/helpers/ts-compiler.js"
  }
}
```

The `migrate` command comes from `@lenne.tech/nest-server` - no external package needed!

See the [Migration Guide](./MIGRATION_FROM_NODEPIT.md) for detailed migration instructions from @nodepit.

## Migration Identity & Strict Mode

### Extension-agnostic identity (safe source → compiled-JS transition)

A migration's identity is its timestamped file stem **without** the `.ts`/`.js` extension
(`migrationId('1699-foo.ts') === migrationId('1699-foo.js') === '1699-foo'`). `up`, `down`,
and `list`/`status` all compare identities, not raw filenames.

This makes the recommended production setup — running compiled `.js` migrations in the image
while the state was recorded under `.ts` names by source runs — safe: already-applied migrations
are **not** re-run after the switch, and no state rewrite is needed. If both `foo.ts` and
`foo.js` are present in the migrations directory (e.g. an overlapping `outDir`), they count
as ONE migration: only the `.js` file is loaded and executed, and a warning is emitted.

Identity normalization applies to every path that runs migrations: the `MigrationRunner`, the CLI and, since 12.1.1,
`synchronizedUp()`, which runs the `MigrationRunner`.

### Missing migration files & strict mode

Old, already-applied migration files can be deleted (they live in git and can be restored).
By default the runner **tolerates** a recorded migration whose file is gone:

- `migrate up` warns (`[migrate] N recorded migration file(s) missing — tolerated`) and continues, so the server still boots.
- `migrate list` marks the entry with `(file missing)`.
- `migrate down` **always fails hard** on a missing rollback file — independent of strict mode. Rollback is an explicit operator action, never a boot path; exiting 0 without rolling anything back would mislead scripts. Restore the file from git, then retry.

Strict mode turns the tolerated drift into a hard error (`up` throws, `list` exits non-zero).
Enable it via any of:

| Activation path                              | Scope                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------- |
| `--strict` CLI flag                          | single invocation                                                                |
| `NSC__MIGRATE__STRICT=1\|true\|yes` env var  | CLI **and** programmatic runners (resolved in the `MigrationRunner` constructor) |
| `new MigrationRunner({ strict: true, ... })` | programmatic                                                                     |

**Off by default, on only when a project explicitly wants it.** Deleting migration files that
ran everywhere is a normal practice — a new instance never needs them, and git history restores
them if ever needed — and under strict mode every such deletion would refuse the boot. Turn it on
for images that must carry the FULL migration history. Where the history is complete by
design, a recorded-but-missing file can only mean a broken build (empty/miscopied
`migrations/` directory) or a state-store mismatch (wrong database), and refusing to boot is
correct. This is independent of the entrypoint's failure policy: a migration that RAN AND
FAILED aborts the container start by default (`MIGRATIONS_ALLOW_FAILURE=true` opts out per
deploy), whatever `strict` says.

### Waiting for the database (`migrate up`, 12.25.3+)

A container often starts together with its database, or while that one restarts or fails over. `migrate up` therefore
waits up to 90 seconds for the first connection, before it takes the run lock, and logs one line per attempt. Before,
PostgreSQL and MySQL failed the start at once and MongoDB after the driver's 30 seconds.

| `NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS` | Effect                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------ |
| unset                                   | 90 seconds                                                                                 |
| a positive number                       | that many seconds; an attempt already running may end later (30 s with the MongoDB driver) |
| `0`                                     | no waiting, the first error ends the run                                                   |
| anything else                           | 90 seconds, with a warning                                                                 |

Only an unreachable database is waited for. A refused login or a missing database fails at once, and an error inside a
migration is never repeated. A wrong host name cannot be told from a database that is still starting, so it fails only
after the wait. `down`, `list` and `MigrationRunner` do not wait; a program calls `waitForMigrationDatabase(stateStore)`
before `runner.up()`. A state store of your own takes part when it implements `ping()`.

### Programmatic usage (MigrationRunner)

```typescript
import { MigrationRunner, MongoStateStore } from '@lenne.tech/nest-server';

const runner = new MigrationRunner({
  migrationsDirectory: './migrations',
  stateStore: new MongoStateStore(process.env.NSC__MONGOOSE__URI),
  strict: true, // optional; defaults to NSC__MIGRATE__STRICT, else false
});

await runner.up();
const { completed, missing, pending } = await runner.status();
```

## Project Integration

The migration utilities are designed to minimize boilerplate in your projects. Instead of copying multiple utility files, you can:

1. Use `createMigrationStore()` for your store configuration
2. Use the built-in TypeScript compiler
3. Optionally use the provided templates
4. Only maintain project-specific migration files

This significantly reduces the amount of migration-related code in each project.

## License

MIT

## Support

For issues and questions:

- GitHub: https://github.com/lenneTech/nest-server/issues
- Documentation: https://nest-server.lenne.tech