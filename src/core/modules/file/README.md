# File Module

File upload and download functionality with MongoDB GridFS storage.

## Endpoints

### Download Endpoints (via CoreFileController)

| Method | Endpoint           | Description               | Gated by        |
| ------ | ------------------ | ------------------------- | --------------- |
| GET    | `/files/id/:id`    | Download file by ID       | `downloadRoles` |
| GET    | `/files/:filename` | Download file by filename | `downloadRoles` |

Both answer a `Range` request with `206 Partial Content` (12.9.3+) — see
[Byte ranges](#byte-ranges-video-audio-resumed-downloads-1293).

### GraphQL members (via CoreFileResolver)

| Member        | Kind     | Gated by        |
| ------------- | -------- | --------------- |
| `getFileInfo` | Query    | `downloadRoles` |
| `uploadFile`  | Mutation | `uploadRoles`   |
| `uploadFiles` | Mutation | `uploadRoles`   |
| `deleteFile`  | Mutation | `deleteRoles`   |

> `CoreFileResolver` is registered by no core module. It only takes effect in a project that
> registers it (or a subclass) itself — enabling GraphQL alone does not.

---

## Configuration

One `file` object configures the module — where the bytes live and who may reach them:

```typescript
file: {
  storage: 'gridfs',                 // 'filesystem' | 'gridfs' | 's3' — omit to derive it
  storageDir: 'uploads/files',       // only for 'filesystem'
  downloadRoles: [RoleEnum.ADMIN],   // GET /files/id/:id, GET /files/:filename, getFileInfo
  uploadRoles:   [RoleEnum.ADMIN],   // uploadFile, uploadFiles
  deleteRoles:   [RoleEnum.ADMIN],   // deleteFile
},
```

`storage` and the role knobs are orthogonal: one picks the driver, the others the access.

Downloads (12.8.9+): `downloadIdleTimeoutMs` (30 000) closes a download stream that makes no read progress, so an
aborted or dropped download releases its file handle or GridFS cursor; `downloadCaching: 'revalidate'` lets the browser
keep a file and revalidate it (`304` after the rights check, no store read). S3 has its own pool settings under `s3`
(`maxSockets`, `connectionTimeoutMs`, `socketTimeoutMs`, `downloadIdleTimeoutMs`) — see
[Delivering a file from your own route](#delivering-a-file-from-your-own-route-1289).

## Storage drivers

Three equivalent options. They differ only in where the bytes end up:

| Driver         | Bytes                     | Survives a restart       | Shared between replicas | Needs                                                                    |
| -------------- | ------------------------- | ------------------------ | ----------------------- | ------------------------------------------------------------------------ |
| `'s3'`         | S3-compatible bucket      | yes                      | **yes**                 | `s3` config + `@aws-sdk/client-s3` (+ `@aws-sdk/lib-storage`, see below) |
| `'gridfs'`     | MongoDB GridFS            | yes                      | yes                     | nothing beyond the database                                              |
| `'filesystem'` | local disk (`storageDir`) | only on a mounted volume | **no**                  | nothing                                                                  |

**Metadata always lives in the database**, whichever driver holds the bytes. Filename, content type,
length and the custom `metadata` a per-file rule reads have to be queryable — `findFileInfo()` filters
and pages over them, `checkRights()` reads them per request. A directory listing answers none of
that, and sidecar files would reinvent an index the database already is. So `'filesystem'` moves the
bytes off the database, not the bookkeeping.

**Which database holds it follows `database`** (db-agnostic phase 4). The S3 and filesystem metadata
are two framework models, `CoreS3File` and `CoreFilesystemFile`: on MongoDB the collections `s3-files`
and `filesystem-files` as before, on a SQL default source (or with `database.models` naming another
source) the tables `s3_files` and `filesystem_files`. Nothing changes in a project's `FileModule`.
Code of your own that reads that metadata uses `fileMetadataCollection(connection, 's3' | 'filesystem')`
— it answers the collection or the table behind the same operations — never `connection.db.collection('s3-files')`,
which would look at MongoDB while the files are in the table. GridFS keeps bytes and metadata in MongoDB
(`fs.files`), so without `file.storage` a project whose file metadata is on SQL gets `'filesystem'`
instead of `'gridfs'`; an explicit `'gridfs'` keeps working while MongoDB is connected.

### How an upload reaches S3

No upload is read into memory on its way to S3. Which request carries it depends on whether its
length is known:

| Length                                                            | Request                                                                             | Memory                   |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------ |
| known, up to 5 GiB — `size` on the upload, a TUS upload, a buffer | one streamed `PutObject`                                                            | constant                 |
| known, above 5 GiB                                                | multipart upload via `@aws-sdk/lib-storage` (AWS S3 refuses larger single requests) | at most four parts       |
| unknown — every GraphQL and streamed REST upload                  | multipart upload via `@aws-sdk/lib-storage`                                         | at most four 5 MiB parts |
| unknown, and `@aws-sdk/lib-storage` not installed                 | one `PutObject` of the whole file, read into memory first                           | **the file's size**      |

Install the optional peer next to `@aws-sdk/client-s3` (`pnpm add @aws-sdk/lib-storage`, same
version). Without it uploads still work, but a large one of unknown length costs its own size in
memory — a multi-GB file then gets the container OOM-killed — and a known length above 5 GiB goes up
as one request, which AWS S3 refuses (MinIO and RustFS accept it). The boot log says so once when
the package is missing.

Pass `size` on a `FileUploadSource` only when it is the file's EXACT length — a `stat()` of a file on
disk. Never pass the `Content-Length` of a multipart/form-data request: it counts the whole envelope
and is always larger than the file, and a wrong length breaks the upload. Leaving `size` out costs
nothing but the multipart round trips, and for data already in memory it is the better choice: the
SDK retries the Buffer parts of a multipart upload after a transient S3 error, but not one streamed
request.

### Choosing the driver

**Set it explicitly and it is enforced.** If the chosen store is not available, the boot **fails**:

```
file.storage is set to 's3', but that storage is not available.
Configure `s3` (bucket, credentials/endpoint) and install `@aws-sdk/client-s3`, …
```

That is deliberate. The previous behaviour fell back to GridFS whenever S3 was selected but
unusable — the application kept working, so nothing looked broken, while files landed in a store the
operator did not believe they were in. Afterwards nobody can tell which file went where.

**Leave it unset and it is derived**, most capable first:

1. `'s3'` — when `s3.bucket` is configured
2. `'filesystem'` — when `database` routes the file metadata to a SQL source (a PostgreSQL default source
   does): GridFS would put bytes and metadata into MongoDB. The directory is pod-local — mount
   `storageDir` as a volume or configure `s3`, or the files are gone after the next restart
3. `'gridfs'` — when a database is configured
4. `'filesystem'` — when none is

A configured-but-**unreachable** database is an error in its own right (Mongoose fails the boot), never
a reason to fall through to the disk. Only a database that is not configured **at all** reaches step 4 —
which today is theoretical, since `CoreModule` always registers Mongoose.

A derived driver is enforced too: `s3.bucket` in the config makes S3 the default, but the bytes still
go nowhere unless your `FileService` forwards the services to `super()`:

```typescript
super(connection, 'fs', { configService, s3Service });
```

### Switching drivers is forward-only

Reads consult **every** store, so files written under a previous driver stay readable and there is no
migration step and no cut-over moment. New files go to the active driver; `findFileInfo()` returns
the union, paged once over the merged result.

That holds per method and in **both** directions — adopting a driver and switching away from one.
The metadata lookups are gated on whether a store is USABLE, never on whether it is the active write
driver, so pinning `file.storage: 'gridfs'` on a deployment that once used S3 keeps the S3 files
readable rather than 404-ing them.

Three consequences worth knowing about the merged read path:

- **Ordering.** Each store answers its own correctly ordered page, and the merge re-establishes a
  global order before it pages (`sortMergedFileInfo()`), including dotted sort fields such as
  `metadata.ownerId`. Without a `sort` the merged page is `uploadDate` descending.
- **`contentType`.** GridFS keeps it inside `metadata`, the other two stores at the document root.
  `GridFSHelper.findFiles()` rewrites the key so a filter or sort on `contentType` behaves the same
  under every driver.
- **Duplication crosses drivers.** `duplicateByName()` / `duplicateById()` read the source from
  whichever store holds it and write the copy to the ACTIVE driver, so duplicating a file that is
  still in GridFS while `file.storage: 's3'` simply moves it forward.

`s3-files` and `filesystem-files` are created on their first WRITE, never on a read — a deployment
that only ever uses GridFS never grows them.

### Moving GridFS files to S3 under their ids (12.13.0)

Forward-only means nothing HAS to move. When the GridFS copies should go (one store to back up, no
MongoDB for bytes), `CoreFileService.importGridFsFilesToS3()` moves them, each under the id it already
has, so links and `{{fileUrl:<id>}}` placeholders in other records keep working. Filename, content type,
upload date and `metadata` (`ownerId`, `tenantId`) are taken over unchanged.

```typescript
// a migration or script with an application context; s3 configured
const result = await app.get(FileService).importGridFsFilesToS3(); // check the result
const done = await app.get(FileService).importGridFsFilesToS3({ removeSource: true }); // then remove the copies
// { imported, skipped, removed, failed: [{ id, error }] }
```

It is idempotent (a file already in S3 is skipped and not read again) and reports a failed file instead
of stopping. `filter` narrows it to a GridFS `files` filter (`{ 'metadata.tenantId': id }`). Finish with
`removeSource: true` once the S3 copies are checked; until then every file exists twice. Reads find the S3
copy first, and `deleteFile()` removes the id from every store (since 12.15.1; before, it removed only the
copy it found first, so a deleted file stayed readable through its GridFS copy). For files from another
system, `S3FileHelper.importFile(s3Service, collection, { _id, body, filename, … })` is the same step for
one file.

The boot log names the driver in use, so it never has to be inferred from where files stopped
appearing:

```
[CoreFileStorage] File storage: s3 (defaulted — s3.bucket is configured)
```

---

## Access control

Two layers, and they answer different questions.

### 1. Roles — _may this caller reach the endpoint at all?_

All three role knobs take **plain role strings**, so your own project roles work exactly as they
would in a hand-written `@Roles()`.

All three default to `[ADMIN]`. That default is restrictive on purpose: the file store is a **single
bucket shared by every feature** of the project — GridFS or S3, whichever `file.storage` selects —
and the ids naming its blobs are not secrets. An id is an ObjectId (4-byte timestamp, 5-byte
per-process random, 3-byte counter), so one upload of your own discloses the per-process value in
full and bounds the counter, collapsing the id space to a brute-forceable range. `/files/:filename`
is weaker still: it resolves the **first** match for a name a caller may be able to guess.

Three properties worth knowing:

- **ADMIN always keeps access.** ADMIN is written next to the configured roles on each handler (12.17.0), and
  both classes carry a class-level `@Roles(ADMIN)`. So `downloadRoles: ['editor']` grants editors _in
  addition to_ admins, whatever `security.routeRoles.combine` says. These knobs cannot exclude admins.
- **`[]` is rejected, not honoured.** An all-empty role set reads to the guards as "no roles
  required" and would OPEN the route. An empty array logs a warning and falls back to the default.
- **Roles are checked against `user.roles`, never `membership.role`.** Both classes carry
  `@SkipTenantCheck()`. No store is reached through Mongoose — GridFS goes through the native driver,
  the S3 and filesystem metadata live in their own `s3-files` / `filesystem-files` collections — so
  `mongooseTenantPlugin` never scopes them. None is tenant-scoped, and a role name alone therefore
  cannot express a per-tenant rule. Use layer 2 for that.

### 2. `checkRights()` — _may this caller have THIS file?_

Roles cannot express "…but only their own". That is what the service hook is for:

```typescript
export class FileService extends CoreFileService {
  protected override async checkRights(
    input: any,
    options?: FileServiceOptions & { checkInputType: FileInputCheckType },
  ): Promise<boolean> {
    // Writes, list queries and forced (system) calls stay on the coarse role gate
    if (options?.force || (options?.checkInputType !== 'filename' && options?.checkInputType !== 'id')) {
      return true;
    }
    if (options.currentUser?.hasRole?.([RoleEnum.ADMIN])) {
      return true;
    }
    const raw =
      options.checkInputType === 'id' ? await this.getRawFileInfo(input) : await this.getRawFileInfoByName(input);
    // Fails closed without a user, and on a file that records no owner.
    return !!raw?.metadata?.ownerId && String(raw.metadata.ownerId) === String(options.currentUser?.id);
  }
}
```

This is not a sketch: it is the rule `src/server/modules/file/file.service.ts` runs, with
`file: { downloadRoles: [RoleEnum.S_USER] }` in `src/config.env.ts` so the coarse gate actually
lets it fire. It used to live here and in that file as a **comment**, on the reasoning that the
`[ADMIN]` default made it unreachable in the reference server anyway — and a commented rule is never
compiled, never type-checked and never run. That is how a `deleteFileByName()` regression on the
`filename` branch shipped through a full green suite.

**Cover the `filename` branch too, not just `id`.** An id-only rule is enough while bytes are
streamed, because the filename route resolves an id and checks it again — but not once
`file.storage: 's3'` with presigned downloads is enabled, where the filename route authorizes on the
by-name lookup alone and then redirects, and not for `deleteFileByName()`, which authorizes by name
only.

**A reused filename resolves to the MOST RECENT file (11.35.0+).** Filenames are unique in no store
and are client-supplied on both the multer and the tus path, so a by-name lookup is inherently
ambiguous — prefer the id routes. What must NOT be ambiguous is which of the candidates each by-name
path picks. Until 11.35.0 the GridFS driver got that wrong in the worst possible way:
`bucket.find({ filename })` answered natural order (the oldest document) while
`openDownloadStreamByName()` defaults to `revision: -1` (the newest), so `getFileInfoByName()` /
`getRawFileInfoByName()` authorized against one document and `getFileStreamByName()` /
`getBufferByName()` / `duplicateByName()` served another. An ownership rule approved the caller's own
file and handed over somebody else's bytes — across tenants, since the file stores carry no tenant
scope. All three drivers now resolve the most recent file (`uploadDate` desc, `_id` as tie-break) and
every by-name read path resolves a document and then reads **by id**.

One consequence worth knowing: `duplicateById()` keeps the source's filename and the copy carries no
`metadata` by design, so the copy WINS the name and an ownership rule keyed on `metadata.ownerId`
refuses it. Give the copy its own metadata or its own name.

### Before you write a rule: `file.access` may already be it

The four common project shapes are presets, so the rule below is only needed for the fifth — a project
whose rights the framework cannot guess.

| `file.access`        | project class                                           | own `checkRights()`? |
| -------------------- | ------------------------------------------------------- | -------------------- |
| `'public'`           | open: anyone may read and write                         | no                   |
| `'authenticated'`    | login-restricted: every signed-in user                  | no                   |
| `'owner'`            | per-user: only the uploader (plus ADMIN)                | no                   |
| `'tenant'`           | per-tenant: only the own validated tenant (plus ADMIN¹) | no                   |
| `'custom'` (default) | anything else — you write the rule                      | yes                  |

`'owner'` and `'tenant'` read `metadata.ownerId` / `metadata.tenantId` and `CoreFileService` **stamps
them as it writes** while the preset is active, so an upload through the service is authorizable without
project code. Files written before you enabled it carry no such metadata and stay ADMIN-only (under
`'tenant'` with `adminBypass: false`: readable by nobody) — the fail-closed direction, fixable with a one-off backfill. Declaring the class never widens the role gate,
and it never overrides an explicit `checkRights()` override: the override IS the rule.

Everything the presets do is also the checklist for a hand-written rule, so read on either way.

¹ Under `multiTenancy.adminBypass: false` an administrator reads a tenant's files only as an active member of
that tenant, as everywhere else (12.13.0; until 12.12.3 the preset ignored the setting).

**Which tenant a file request is in (12.13.0).** The file routes carry `@SkipTenantCheck()` (the role gate
must not read membership roles) and `@ResolveTenantSelection()`: after the guards allowed the request, the
tenant guard establishes the tenant from the tenant header, else from the `multiTenancy.selectionCookie`, else
from the caller's only active membership — each through an active membership; a header naming a foreign
tenant answers 403. Several memberships and no selection: no tenant, so `'tenant'` answers 404 — and an upload
by a signed-in member is refused with 403 `LTNS_0108` (`TENANT_REQUIRED`, 12.15.1; before, it was stored without a
tenant and only administrators could read it). The refusal sits in `CoreFileService.createFile()`
(`assertWriteTenant()`, rule `writeNeedsTenant()`), so it also applies to a project route that uploads through
the service: there only the tenant header sets the tenant unless the route carries `@ResolveTenantSelection()`
too. Exempt: an administrator under `multiTenancy.adminBypass`, an anonymous upload (a public form; both files stay
readable by administrators), a write outside a request, `force`, and `metadata.tenantId` set by the caller. Before
12.13.0 these routes had no tenant at all, so `'tenant'` refused every member and an upload carried no
`tenantId`. An `<img src>` or a download link cannot send the header: switch on
`multiTenancy.selectionCookie`, and the API remembers the last validated header in an HttpOnly cookie on its
own host (`lt-tenant-id`, `__Host-lt-tenant-id` where cookies are `Secure`).

**Cover the `filterArgs` branch, and REFUSE it.** `findFileInfo()` consults the hook once for the whole
query, so no answer can mean "…but only their own files". Returning `true` — which the reference rule
used to do — hands a caller a full inventory of every upload: `CoreFileInfo` carries `filename`,
`length`, `uploadDate` and the `id`, and for medical data the filename frequently IS the content. Core
exposes no listing endpoint, so this only bites once a project surfaces `findFileInfo()`.

A per-user listing is expressed by FORCING the constraint server-side:

```typescript
this.fileService.findFileInfo(
  {
    filter: {
      singleFilter: { field: 'metadata.ownerId', operator: ComparisonOperatorEnum.EQ, value: String(currentUser.id) },
    },
  },
  { force: true },
);
```

Note what that is NOT: it does not inspect the caller's own `filterArgs` to check whether they are
already narrowed. `filterArgs` is **client-controlled**, so approving a filter shape means validating
attacker input — and any such check is one filter shape away from being wrong. Override the filter;
never approve it.

**Never add `if (!options.currentUser) return true`.** It reads as "system-internal call, the guard
already decided" — but "no user in context" is also exactly what an **anonymous** request looks like.
While `downloadRoles` is narrower than `S_EVERYONE` the role gate turns those away first, so the
branch looks harmless; widen the gate, which this very section invites you to do, and it hands every
file to everyone. The ownership rule evaporates precisely when it starts to matter. The same reason
makes `!!raw?.metadata?.ownerId` load-bearing: without it, an owner-less file compares
`String(undefined)` against `String(undefined)` and matches.

Callers that really are internal should say so instead of relying on the omission — `{ force: true }`
where a role decorator already decided (an `@Roles(ADMIN)` admin endpoint), or the real
`{ currentUser }` where the user is in scope, so that call is **covered** by the ownership rule
rather than exempt from it. The reference server does both: `src/server/modules/file/` and
`src/server/modules/user/avatar.controller.ts`. The contract test for the whole rule, covering the
`id` **and** the `filename` branch, lives in `tests/file-ownership.e2e-spec.ts`.

**It covers duplication too (11.34.0+).** `duplicateByName()` / `duplicateById()` authorize a copy as
a READ of the source (`'filename'` / `'id'`) plus a WRITE of the copy (`'file'`), through the same
public methods every other caller uses — so forward the context:

```typescript
await this.fileService.duplicateById(id, { currentUser });
// …and give the COPY its own owner, because it does NOT inherit the source's metadata
await this.fileService.duplicateById(id, { currentUser, metadata: { ownerId: currentUser.id } });
```

Not copying the source's `metadata` is deliberate: doing so would silently hand the duplicate the
source's owner. A copy made without metadata is ADMIN-only under the rule above — fail-closed, not
lost.

Three pieces make this work, and all three are needed:

1. **Write the metadata at upload time** — `createFile(file, { metadata: { ownerId: user.id } })`.
   `CoreFileService.createFile()` passes `serviceOptions.metadata` straight to the storage driver,
   so it works for both GridFS and S3.
2. **Read it back with `getRawFileInfo()`** (or `getRawFileInfoByName()`), not `getFileInfo()`. The
   public getter runs `prepareOutput` → `check()`, which strips fields the caller may not see —
   including the very field the decision rests on. `getRawFileInfo()` consults every metadata store
   in the same order `getFileInfo()` uses, so a rule sees the file the download would actually
   serve — under any driver.
3. **`options.currentUser` is supplied by the core controller and resolver** for every member.

When `checkRights()` refuses, `getFileStream()` returns `null` and the controller answers **404** —
deliberately the same answer as an unknown id, so the endpoint cannot be used to probe which files
exist. Do not turn that into a 403 in an override without accepting that trade-off.

### Serving files to a browser `<img>` / `<a download>`

A markup-driven request cannot send an `Authorization` header, and a CORS preflight sends no
credentials at all. So anything stricter than `S_EVERYONE` only works from markup when the session
travels as a **cookie** on a same-site request.

The same holds for the tenant header under multi-tenancy: with `file.access: 'tenant'`, switch on
`multiTenancy.selectionCookie` so the API knows the tenant of an `<img>` request (see "Which tenant a
file request is in" above).

If some files are genuinely public and others are not, the answer is not a role list — it is a
per-file rule. Record a visibility flag in the metadata at upload time and branch on it in
`checkRights()`, or expose a separate public route for exactly the files that are meant to be
public and leave these two gated.

**Presigned S3 downloads** (`file.storage: 's3'` with presigned downloads enabled) sidestep the
`<img>` problem, because the browser fetches the object directly from S3. Understand what you are
issuing, though: the URL is a **bearer capability** — anyone holding it can fetch the object until
it expires, with no session. Authorization happens once, when the URL is issued (through the
`resolveFile()` call that precedes the redirect on `GET /files/id/:id`, and the
`getFileInfoByName()` call on `GET /files/:filename`; both run the same `checkRights()`). Keep the
expiry short, and do not enable it for files whose audience is narrower than "anyone who was ever
given the link".

### Overriding: read this before you re-declare a member

`CoreFileController` and `CoreFileResolver` are meant to be extended — but role metadata lives on
the **function object**, so an override carries its own and thereby **opts out of `file.*Roles`
entirely**. Two consequences that bite in practice:

```typescript
// WRONG — the route DISAPPEARS. Nest reads PATH_METADATA off the subclass
// function, which has none, so it is never registered: 404 for everyone,
// no error, no warning.
override async getFileById(@Param('id') id: string, @Res() res: Response) {
  return super.getFileById(id, res);
}

// WRONG — pins the policy and silently ignores `file.downloadRoles` forever.
// This exact shape kept generated projects public after the framework default
// had already been closed.
@Get('id/:id')
@Roles(RoleEnum.S_EVERYONE)
override async getFileById(@Param('id') id: string, @Res() res: Response) {
  return super.getFileById(id, res);
}

// RIGHT — don't override at all. Configure it:
//   file: { downloadRoles: [RoleEnum.S_USER] }
// and put per-file rules in checkRights().
```

A class-level `@Roles()` on your subclass cannot relax an inherited member either: the inherited
function carries its own handler-level roles, and the two are unioned rather than overridden.

> **Boot reports this, since 11.35.1 — but it only reports.** `CoreFileAccessAuditInitializer` reads
> the roles off the class you actually registered and warns when a member is open beyond platform
> admins for a reason the configuration cannot explain. So a subclass whose `getFileById()` carries
> `@Roles(RoleEnum.S_EVERYONE)` is now named at startup, with the member and the offending roles.
>
> It does **not** correct anything: your `@Roles()` still wins, because overwriting it would silently
> relax a route you may have pinned on purpose. **If you re-declare a download member, its `@Roles()`
> is your whole audience gate** — the warning tells you so, it does not close it for you. Inherit the
> member instead if you want `file.downloadRoles` to govern it.

### If you override `getFileInfo()`: `GET /files/id/:id` no longer calls it (11.33.0)

Up to 11.32.x, `GET /files/id/:id` called the public `CoreFileService.getFileInfo()` and then let
`getFileStream()` work out on its own which store held the bytes. With three stores to consult
(§ Storage drivers) that resolves the same id up to three times per download, so since 11.33.0 the
route calls **`resolveFile()`** instead, which answers the metadata and the store in one pass.

An override of `getFileInfo()` is therefore **no longer on that route's path**. It is still honoured
by every other caller it ever had — `deleteFile()`, `duplicateById()` and any project code that
calls it, such as the `GET /files/info/:id` endpoint projects usually add — which is exactly what
makes the gap easy to miss: the behaviour disappears on one route while everything else keeps it.
(The GraphQL `getFileInfo(filename:)` member resolves by NAME and has always gone through
`getFileInfoByName()`, so it is unaffected either way.)

This does **not** weaken authorization. `resolveFile()` runs the same `checkRights()` with the same
`serviceOptions`, and answers `null` on refusal, which the controller turns into the same 404. Only
work you added **on top** of the base `getFileInfo()` — a decorated field, a counter, a log line —
stops happening on the id route.

The remedy is to override `resolveFile()` as well, keeping the two consistent:

```typescript
export class FileService extends CoreFileService {
  override async getFileInfo(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions) {
    return this.decorate(await super.getFileInfo(id, serviceOptions));
  }

  // Same treatment for the download route. `store` must be passed through
  // untouched — the controller hands it to getFileStream() to pick the store.
  override async resolveFile(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions) {
    const resolved = await super.resolveFile(id, serviceOptions);
    return resolved && { ...resolved, info: this.decorate(resolved.info) };
  }
}
```

Per-file **authorization** needs none of this: it belongs in `checkRights()`, which both methods
call.

### Admin Endpoints (project-specific)

Projects typically add admin-only endpoints like:

| Method | Endpoint          | Description                       |
| ------ | ----------------- | --------------------------------- |
| POST   | `/files/upload`   | Upload file (multipart/form-data) |
| GET    | `/files/info/:id` | Get file metadata                 |
| DELETE | `/files/:id`      | Delete file                       |

---

## Usage in Projects

### Basic Setup (Extend CoreFileController)

```typescript
// src/server/modules/file/file.controller.ts
import { Controller } from '@nestjs/common';
import { CoreFileController, Roles, RoleEnum } from '@lenne.tech/nest-server';
import { FileService } from './file.service';

@Controller('files')
@Roles(RoleEnum.ADMIN)
export class FileController extends CoreFileController {
  constructor(protected override readonly fileService: FileService) {
    super(fileService);
  }

  // Add admin-only endpoints here (upload, delete, etc.)
}
```

### Error responses

| Situation                                                                                             | Status | Body                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unknown id / filename, or `checkRights()` refused                                                     | `404`  | `NotFoundException` with `ErrorCode.FILE_NOT_FOUND`                                                                                                                                                                                                                                                     |
| An id that is not 24 hex characters (e.g. a TUS upload id taken for the file id)                      | `404`  | Same as an unknown id — the service answers `null` / `NotFoundException` before any lookup. Up to 11.42.12 `new ObjectId()` threw and the route answered `500`                                                                                                                                          |
| `deleteFile()` / `deleteFileByName()` / `duplicate*()` on a file that is not there                    | `404`  | `NotFoundException`. Both halves of each id/name pair answer identically — up to 11.33.1 the by-id delete surfaced the driver's `MongoRuntimeError` as a `500`                                                                                                                                          |
| Missing id / filename in the route                                                                    | `400`  | `BadRequestException` with `ErrorCode.REQUIRED_FIELD_MISSING`                                                                                                                                                                                                                                           |
| An upload's SOURCE stream fails (client aborts, staged read drops)                                    | `500`  | The promise rejects with the cause — under **every** driver. It used to be an uncaught exception (i.e. a process exit) on GridFS, and on the S3 streaming path tus finalization uses                                                                                                                    |
| GridFS / filesystem read fails **before** any byte was sent (metadata exists, chunks / file are gone) | `404`  | `{ "error": "Not Found", "message": "<FILE_NOT_FOUND>", "statusCode": 404 }`, plus an ERROR log. A GridFS file without any chunk answered `200` with an empty body up to 12.15.2: the driver ends such a stream without an error; since 12.15.3 the service counts the bytes against the files document |
| S3 object is gone while its metadata exists (deleted in the bucket, a failed import)                  | `404`  | `NotFoundException` with `ErrorCode.FILE_NOT_FOUND`, plus an ERROR log naming the file id (data defect). Since 12.15.3; up to 12.15.2 the SDK's `NoSuchKey` answered `500`                                                                                                                              |
| GridFS read fails **after** streaming started                                                         | —      | The connection is closed; a truncated transfer is the only signal left once the status is on the wire                                                                                                                                                                                                   |

The mid-stream failure case is handled by `pipeFileToResponse()`. Without it the stream error would
go unhandled, Node would destroy the socket, and a reverse proxy would report **502 Bad Gateway** —
i.e. "the server is down", while every other route keeps answering. On the error path the headers
describing the file (`Content-Type`, `Content-Disposition`, `Cache-Control`, `ETag`, and since 12.9.3 `Content-Range`
and `Accept-Ranges`) are removed, so
the JSON body is not labelled as the image it failed to deliver. The error itself is logged
server-side even though the client answer stays deliberately generic.

To change the status, the body or the logging, override the `protected pipeFileToResponse()` method
on the controller rather than the exported function of the same name.

| Situation (12.8.9+)                                                                         | Status | Body / headers                                                                 |
| ------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| `If-None-Match` names the file's weak `ETag` (`W/"<id>"`), after the rights check           | `304`  | No body; the store is not read                                                 |
| The store hands out no connection within 3 attempts of `s3.connectionTimeoutMs` (pool busy) | `503`  | `Retry-After: 5`; the store is busy, not broken                                |
| The client left before the stream was handed over                                           | —      | Nothing is sent; the stream is destroyed at once, a pending S3 request aborted |
| The client left mid-transfer and the store reports the abort (S3: `aborted`) (12.9.4+)      | —      | Nothing is sent; logged at debug, never as ERROR                               |
| `Range` names one range inside the file (12.9.3+)                                           | `206`  | `Content-Range: bytes <start>-<end>/<length>`, only those bytes                |
| `Range` starts at or past the end of the file (12.9.3+)                                     | `416`  | `Content-Range: bytes */<length>`, `ErrorCode.FILE_RANGE_NOT_SATISFIABLE`      |

### Delivering a file from your own route (12.8.9)

**Use `pipeFileToResponse(stream, res)` for every download route of your own — never `stream.pipe(res)`.**
When the client aborts, `pipe()` only unpipes: the source stays open and keeps what it holds — for S3 a socket of the
client's pool. Enough aborted downloads and the pool is full; every S3 request then waits forever while the health
check stays green. A production outage had exactly this cause. `pipeFileToResponse()` destroys the source when the
client goes — on the response's `close`, the request's `close` before its end or the socket's `end`/`close`, and at once when the client
had already gone before the call — and answers a store error before the first byte with `404`.

**Open the stream with `openDownloadStream(res, open)` (12.9.2+)**, the function the framework's own routes use. It
does not ask the store when the client has already gone, destroys a stream that arrives after the client left, and
answers `503` with `Retry-After` when the store hands out no connection in time. It also turns a store request that
failed BECAUSE the client left into `RESPONSE_GONE`: an S3 request aborted through `downloadAbortSignal(res)` rejects
with `AbortError`, and without it every aborted download is an ERROR with a stack trace in the log and a `500` sent
into a closed response — under the load the `S3 socket pool exhausted:` line has to stand out in.

```typescript
import { downloadAbortSignal, openDownloadStream, pipeFileToResponse, RESPONSE_GONE } from '@lenne.tech/nest-server';

const stream = await openDownloadStream(res, () =>
  this.fileService.getFileStream(id, { abortSignal: downloadAbortSignal(res), currentUser }),
);
if (stream === RESPONSE_GONE) {
  return res; // nobody left to deliver to
}
if (!stream) {
  throw new NotFoundException();
}
return pipeFileToResponse(stream, res);
```

Layers below it, each effective on its own:

- Every stream from `CoreFileService.getFileStream()` / `getFileStreamByName()` and `CoreS3Service.getObject()` closes
  itself after `downloadIdleTimeoutMs` (30 s) without read progress. A slow reader that keeps reading is never cut off.
  **Read a stream right after obtaining it**: code that collects streams and reads them later (a ZIP export appending
  every file first) breaks — the closed stream ends without `end`. Open each stream right before it is read, or opt out
  for that call with `downloadIdleTimeoutMs: false` (`getObject(key, { idleTimeoutMs: false })`) when the code is
  certain to read it to the end or destroy it.
- The S3 client runs with its own agents: `s3.maxSockets` (200 instead of the SDK's 50), `s3.connectionTimeoutMs`
  (15 s per attempt — the bound for waiting for a socket, too; the SDK makes 3 attempts, so a download that gets no
  socket answers `503` after about 46 s, below the common 60 s proxy timeout), `s3.socketTimeoutMs` (120 s inactivity
  backstop).
- An exhausted pool is logged as an ERROR once per minute with numbers (`S3 socket pool exhausted: …`) — alert on it.
  Downloads closed for lack of progress are one WARN line per minute, never an ERROR per download.
  `CoreS3Service.getSocketPoolStats()` gives the same numbers to a project's monitoring. It is deliberately not a
  health-check failure: a short S3 disturbance would take the whole API out of the load balancer.
- Pass `abortSignal` (aborted when the response closes) so an S3 request whose client has gone is dropped while it
  waits for a socket instead of taking one later. The framework's routes do this.
- `s3.presignedDownloads` moves the bytes off the API entirely (a `302` to S3) — consider it for public files.

### Byte ranges: video, audio, resumed downloads (12.9.3)

Safari refuses to play a video — and stalls audio — from a server that answers a `Range` request with `200` and the
whole file. Chrome plays it anyway, so the problem does not show locally or in a Chromium-based Playwright run. Media
players seek with ranges, download managers resume with them.

The framework's download routes answer ranges on every store. For a route of your own, three pieces:

| Piece                                         | What it does                                                                                                                                                                                                                                                               |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveDownloadRange(res, length)`           | Reads `Range` from the request. Returns the range (`{ start, end }`, both inclusive) or `undefined` for the whole file; THROWS `416` with `Content-Range: bytes */<length>` for a range past the end. Call it after the rights check — a 416 confirms that the file exists |
| `getFileStream(id, { range })`                | Reads only those bytes: S3 with a ranged `GetObject`, GridFS from the chunk holding the first byte, the filesystem from that offset. Same idle guard and abort signal as a whole file; `getFileStreamByName()` and `CoreS3Service.getObject(key, { range })` take it too   |
| `setDownloadRangeHeaders(res, range, length)` | `Accept-Ranges: bytes`; for a range `206`, `Content-Range`, the range's `Content-Length` and `no-transform` in `Cache-Control`. Call it after your own headers, right before `pipeFileToResponse()`                                                                        |

```typescript
import {
  downloadAbortSignal,
  openDownloadStream,
  pipeFileToResponse,
  resolveDownloadRange,
  RESPONSE_GONE,
  setDownloadRangeHeaders,
} from '@lenne.tech/nest-server';

@Get('video/:id')
async video(@Param('id') id: string, @Res() res: Response, @CurrentUser() currentUser) {
  const serviceOptions = { abortSignal: downloadAbortSignal(res), currentUser };
  const resolved = await this.fileService.resolveFile(id, serviceOptions); // rights check, length, store
  if (!resolved) {
    throw new NotFoundException();
  }
  const range = resolveDownloadRange(res, resolved.info.length); // throws 416 past the end
  const stream = await openDownloadStream(res, () =>
    this.fileService.getFileStream(id, { ...serviceOptions, range }, resolved.store),
  );
  if (stream === RESPONSE_GONE) {
    return res;
  }
  if (!stream) {
    throw new NotFoundException();
  }
  res.header('Content-Type', resolved.info.contentType || 'video/mp4');
  res.header('Cache-Control', 'private, no-store');
  setDownloadRangeHeaders(res, range, resolved.info.length);
  return pipeFileToResponse(stream, res);
}
```

What is served, and why:

- **One range per request.** Several ranges (`bytes=0-1,5-9`) get the whole file with `200` — a `multipart/byteranges`
  answer is not built, the way Express's `send` handles it. Every media player asks for one range at a time.
- **A range past the end is cut at the last byte** (`bytes=0-999999999` is the whole file), a suffix longer than the
  file is the whole file. Only a range STARTING at or past the end is `416`, and every range of an empty file.
- **An invalid header** (`bytes=5-2`, another unit) is ignored: the whole file with `200`, which every client can use.
- **`If-Range` gets the whole file.** The routes' validator is a weak `ETag`, which `If-Range` never matches
  (RFC 9110 §13.1.5). A route with a strong validator can decide `If-Range` itself and call `parseRangeHeader()`.
- **`no-transform` on a `206`** keeps `compression` away: a gzipped partial body would no longer match the offsets in
  its `Content-Range`. A whole file is compressed as before (when its type is compressible).
- **`range` on the service must lie inside the file** — `resolveDownloadRange()` guarantees it. A malformed range
  (negative, not an integer, `start > end`) throws a `RangeError` before any store is asked; a range reaching past the
  end of the file is not checked by the service and fails per store (GridFS: an error on the stream, S3: `InvalidRange`
  for a start past the end).
- **Presigned downloads** (`s3.presignedDownloads`) redirect before any of this: the browser sends its `Range` to S3,
  which answers it itself.

### Images in the size a page shows them: `?w=` (12.24.1)

Photos and logos are usually stored far larger than a page shows them. With `file.imageVariants` both download routes
answer `?w=<width>` with the image as WebP, at most that many pixels wide and never enlarged:

```typescript
// config.env.ts
file: {
  downloadCaching: 'revalidate', // lets the browser keep images, see above
  imageVariants: true, // or { widths: [400, 800], quality: 75 }
},
```

```bash
pnpm add sharp # optional peer; prebuilt for Alpine (musl) and glibc
```

```html
<img
  src="/files/id/<id>?w=640"
  srcset="/files/id/<id>?w=320 320w, /files/id/<id>?w=640 640w"
  width="1200"
  height="462"
/>
```

| Request                                                                                                                                              | Answer                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `w` from the list (default `160, 320, 640, 960, 1280, 1920`)                                                                                         | the image as `image/webp`, with an `ETag` of its own |
| `w` not in the list                                                                                                                                  | 400                                                  |
| no `w`, or the feature is off                                                                                                                        | the stored file, as before                           |
| a GIF, an SVG, an animated image, a file that is no image; an image over a limit, broken, or already smaller; the server is busy; `sharp` is missing | the stored file                                      |

- **Rights:** the role gate and `checkRights()` decide first and on every request, also when the variant is in memory.
- **Presigned downloads:** the variant comes from the API; only the stored file is answered with a redirect.
- **EXIF:** photos are turned upright, and the metadata (camera, place) is not part of the variant. It stays in the
  original.
- **Resources:** one image at a time per process, at most 40 waiting and none longer than 5 seconds. Images that would need
  too much memory are delivered as stored: over 50 million pixels, a row over 64 KB, a variant over 5 million pixels (a
  very tall image, or a width above about 2700 for a photo), and progressive, interlaced, rotated or WebP images over
  48 MB decoded. Variants live in memory (32 MB per process), each
  replica makes its own, and nothing is written to the store. The limits are options of `file.imageVariants`; an invalid
  value takes its default, never "no limit".
- `sharp` is configured for the whole process: no operation cache, one thread per image. A project that uses `sharp`
  itself shares that setting.

**Dimensions**, so that a page can reserve the space before the image is loaded and does not jump:

```typescript
@UnifiedField({ isOptional: true, type: () => CoreImageSize })
logoSize?: CoreImageSize;

// in the service
partner.logoSize = await this.fileService.getImageSizeInTime(partner.logo, serviceOptions);
```

`getImageSizeInTime()` never throws and waits 1.5 s at most; `null` means unknown. Pass the `serviceOptions` of the
request: the rights check refuses without a user under most rules.

An overridden `getFileStream()` that returns different bytes per user must not be combined with this feature, because a
variant is shared by everybody who may read the file. A project's own download route calls
`fileService.getImageVariant(id, width, serviceOptions)`, or `sendImageVariant()` in a subclass of `CoreFileController`.

### Upload filtering

Upload endpoints are project-specific, but the filter they install comes from the framework
(`multerOptionsForImageUpload()` / `multerFileFilter()` in `common/helpers/file.helper.ts`). Name what
the endpoint accepts as an `UploadAllowList` — both the mimetype and the extension are compared as
WHOLE values:

```typescript
@UseInterceptors(FileInterceptor('file', multerOptionsForImageUpload({
  allowList: {
    extensions: ['.jpeg', '.jpg', '.pdf', '.png'],
    mimeTypes: ['application/pdf', 'image/jpeg', 'image/png'],
  },
})))
```

The two conditions are **independent**: either one alone rejects the file, while a pair that is odd
yet individually allowed (`report.txt` announced as `application/pdf`) passes. An extension→mimetype
MAPPING is deliberately not enforced, because user agents genuinely disagree about office and audio
types (macOS reports `.csv` as `text/plain`) and a mapping would reject legitimate uploads.

The legacy `fileTypeRegex` option still works and keeps precedence, but is **deprecated**: one
expression is `.test()`ed against both the mimetype and the extension, so every alternative matches
as a SUBSTRING — an allow-list containing `te?xt` also accepts `text/html`.

Types a browser may execute as script (`text/html`, `image/svg+xml`, `application/xhtml+xml`, XML and
JavaScript types, plus the matching extensions) are rejected **before** the allow-list is consulted,
on both forms. A stored upload served back from the API origin with one of these content types runs
in that origin, with the victim's session. Opt out only when the file never reaches an origin that
carries a session:

```typescript
multerFileFilter({ extensions: ['.svg'], mimeTypes: ['image/svg+xml'] }, { allowScriptableTypes: true });
```

---

## GraphQL Support

File operations are also available via GraphQL through `CoreFileResolver` — in a project that
registers it. See [Access control](#access-control) for which knob gates which member.

```graphql
# Read file info by filename (downloadRoles)
query {
  getFileInfo(filename: "...") {
    id
    filename
    contentType
    length
  }
}

# Upload a file via the GraphQL Upload scalar (uploadRoles)
mutation {
  uploadFile(file: Upload!) {
    id
    filename
  }
}

# Upload several files (uploadRoles)
mutation {
  uploadFiles(files: [Upload!]!) {
    id
    filename
  }
}

# Delete by filename (deleteRoles)
mutation {
  deleteFile(filename: "...") {
    id
  }
}
```

> Earlier revisions of this file documented `file(id:)` and `fileByFilename(filename:)`. Neither has
> ever existed on `CoreFileResolver`; the query is `getFileInfo(filename:)`.

---

## Integration with TUS

Files uploaded via TUS land in the same GridFS bucket and are read back through the same endpoints —
which means the same `downloadRoles` gate applies:

```bash
# After the TUS upload completes, download by ID (requires downloadRoles)
GET /files/id/<gridfs-file-id>

# Or by filename, if unique (requires downloadRoles)
GET /files/<original-filename>
```

**Recommendation:** use ID-based downloads for TUS uploads, since filenames may not be unique.

**Watch the pairing.** TUS uploads are gated separately by `tus.roles` (default `S_USER`). The
common "user uploads their own file, then views it" flow therefore needs both sides to line up: a
signed-in user may upload, but with the default `downloadRoles: [ADMIN]` they cannot read the result
back. Either widen `downloadRoles`, or — better — write an owner into the metadata at upload time
and authorize per file in `checkRights()`. TUS uploads already carry `metadata.tusUploadId` and the
original TUS metadata, so there is a natural place to add one.

---

## GridFS Storage

Files are stored in MongoDB GridFS with the following structure:

**fs.files collection:**

```json
{
  "_id": ObjectId,
  "filename": "example.pdf",
  "length": 1048576,
  "uploadDate": ISODate,
  "metadata": {
    "contentType": "application/pdf",
    "tusUploadId": "...",  // If uploaded via TUS
    "uploadedAt": ISODate
  }
}
```

**fs.chunks collection:**

- Binary file data split into 255KB chunks
- Automatically managed by GridFS

---

## Related Documentation

- [TUS Module](../tus/README.md) - Resumable upload protocol
- [CoreFileService](./core-file.service.ts) - File service implementation