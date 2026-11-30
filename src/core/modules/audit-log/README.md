# Audit log

Records who created, changed, deleted or restored which record, and which fields a change touched — **by name only,
never a value**. Nothing a value carries (a password hash, an e-mail address, an IBAN, a health record) can reach the
log: the entry model has no field for it, and `CrudService` hands over names only.

## Switching it on

```typescript
// config.env.ts
auditLog: {
  models: ['Institution', 'Event'], // and/or @Audited() on the model classes
  retentionDays: 365,               // default; false keeps entries for good
},
```

```typescript
import { Audited } from '@lenne.tech/nest-server';

@Audited()
@ObjectType()
@Schema({ timestamps: true })
export class Institution extends CorePersistenceModel { … }
```

Absent `auditLog`: no model, no collection or table, no route, and no listener `CrudService` reports to — every write
costs one `undefined` check. `{ enabled: false }` pre-configures.

## What is logged

| Write                                                                                     | Entry                                                                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `CrudService.create()` (also `createForce` / `createRaw`, and `CoreUserService.create()`) | `create`, the fields the input set                                                        |
| `CrudService.update()` (and variants)                                                     | `update`, the fields whose value changed — an update that changed nothing leaves no entry |
| `CrudService.delete()` (and variants; a synchronized model's tombstone too)               | `delete`, no fields                                                                       |
| `CoreAuditLogService.record({ action, model, recordId, fields? })`                        | anything a project does itself — a restore, an export                                     |

Each entry: `action`, `model` (the registered model name), `recordId`, `fields` (sorted names), `userId` (the current
user; absent for system work — cron, migration, seed) and `at`. Bookkeeping fields (`updatedAt`, `updatedBy`, `id`,
`version`, …) never count as changed.

**Not logged:** writes past `CrudService` — direct Mongoose calls, the data store (`this.dataStore.*`, `@InjectStore()`),
`pushToArray()` / `pullFromArray()`, native and raw access, migrations. A project that writes a logged model that way
calls `record()` itself.

A failed audit write is logged as an error and never fails the user's write, which has already happened.

```typescript
// A project's restore of a soft-deleted record
constructor(@Optional() protected readonly auditLog?: CoreAuditLogService) { … }

await this.auditLog?.record({ action: 'restore', fields: ['deletedAt'], model: 'Institution', recordId: id });
```

## Storage

The framework model `CoreAuditLogEntry` — collection `auditLogEntries` on MongoDB, table `audit_log_entries` on SQL —
follows `database` like every other model (MongoDB, PostgreSQL, MySQL, MariaDB). It is not tenant-scoped: the log
spans tenants and is read by platform administrators.

## Reading

`GET /audit-log` (path: `auditLog.path`) — filters `model`, `recordId`, `userId`, `action`, `from` (inclusive), `to`
(exclusive; ISO date or ms timestamp), paging `limit` (default 50, at most 500) and `offset`. Newest first.
Answers `{ items, total }`.

Readable by `ADMIN`; `auditLog.roles` adds roles. The roles are global roles (`user.roles`), the route carries
`@SkipTenantCheck()`. REST only. In code: `CoreAuditLogService.find(query)`.

## Retention

Entries older than `retentionDays` (default 365) are removed every hour, on one replica per run (a lease: Redis, else
the lease table of the default SQL source, else `cron-locks` in MongoDB), 1000 at a time. `false` keeps entries for
good; an invalid value falls back to 365, never to "for good". `purgeExpired(before?)` runs it by hand.

## Importing entries of another system

```typescript
await auditLogService.importEntries([
  { action: 'update', at: '2025-03-01T10:00:00Z', fields: ['name'], model: 'Institution', recordId: id, userId },
]);
```

Every entry keeps its `at`. Only the entry fields are taken — anything else an entry carries (old or new values) is
dropped. An entry without action, model, record id or a valid time is refused with its index.

## Extending

`CoreModule.forRoot(env, { auditLog: { service, controller } })` — `service` extends `CoreAuditLogService` (e.g.
`isAudited(model, modelClass)` to decide at runtime), `controller` extends `CoreAuditLogController`.

## Tests

`tests/audit-log.e2e-spec.ts` — the reference `/users` routes on MongoDB and PostgreSQL: entries per write, no values,
admin-only reading, retention, import, and nothing registered without the configuration.