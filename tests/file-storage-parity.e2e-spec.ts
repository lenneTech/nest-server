/**
 * FILE-STORAGE PARITY — the SERVICE contract, executed against all three drivers.
 *
 * The matrix itself (what must hold, and which cells are declared impossible or different by
 * design) lives in `tests/helpers/file-storage-matrix.ts`; the per-driver plumbing in
 * `tests/helpers/file-storage-drivers.ts`. This file is only the executor, and it holds no
 * behaviour list of its own on purpose — a case that exists here but not in the matrix would be
 * coverage nobody can see, and a driver missing from a case would look exactly like a driver that
 * cannot support it.
 *
 * It replaces `tests/file-storage-driver.e2e-spec.ts` (filesystem dispatch) and
 * `tests/file-storage-s3.e2e-spec.ts` (S3 dispatch). Every case those two asserted is re-homed via
 * `FOLDED_IN` in the matrix, and `tests/unit/file-storage-parity-matrix.spec.ts` fails if any of
 * those entries stops naming a real case — so the consolidation cannot quietly lose coverage.
 * `tests/filesystem-storage.e2e-spec.ts` stays: it covers `FilesystemFileHelper` in isolation
 * (on-disk layout, index creation, failed-write cleanup), which is below this contract, not part
 * of it.
 *
 * WHY A SERVICE-LEVEL LAYER AT ALL, given the HTTP one exists: the two fail differently. Most of
 * the contract (`getBufferByName`, `deleteFileByName`, `findFileInfo` paging, the raw lookups a
 * consumer's `checkRights()` reads) has no route in front of it, and the 11.33.1 defect lived in
 * exactly such a method.
 */
import { createHash } from 'crypto';
import mongoose, { Connection } from 'mongoose';
import { Readable } from 'stream';
import { afterAll, beforeAll, describe, expect } from 'vitest';

import envConfig from '../src/config.env';
import { FilterArgs } from '../src/core/common/args/filter.args';
import { ComparisonOperatorEnum } from '../src/core/common/enums/comparison-operator.enum';
import { SortOrderEnum } from '../src/core/common/enums/sort-order.emum';
import { IServerOptions } from '../src/core/common/interfaces/server-options.interface';
import { ConfigService } from '../src/core/common/services/config.service';
import {
  applyParityConfig,
  createParityEnvironment,
  ownerOnlyRule,
  ParityEnvironment,
  ParityFileService,
  restoreConfig,
  upload,
} from './helpers/file-storage-drivers';
import {
  columnRuns,
  expectExactlyOnce,
  failMissingInfrastructure,
  PARITY_COLUMNS,
  PARITY_DATABASES,
  PARITY_DRIVERS,
  ParityDatabase,
  ParityDriver,
  parityComplement,
  parityIt,
  splitColumn,
} from './helpers/file-storage-matrix';
import { dropS3Buckets } from './helpers/s3-test-cleanup';

const OWNER = { hasRole: () => false, id: '5f0f8c3b1c9d440000a1b2c3' };
const STRANGER = { hasRole: () => false, id: '5f0f8c3b1c9d440000d4e5f6' };

/** Read a stream to a string, so stream and buffer reads can be compared directly. */
async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString();
}

/**
 * 12 MiB plus a remainder: on S3 the unknown-length path uploads this as three 5 MiB-ish parts with
 * a final part that is not full — the shapes a part-boundary bug would get wrong. Patterned rather
 * than zero-filled, so a misplaced or repeated part changes the hash.
 */
const LARGE_FILE = (() => {
  const buffer = Buffer.alloc(12 * 1024 * 1024 + 4321);
  for (let i = 0; i < buffer.length; i++) {
    buffer[i] = (i * 31 + 7) % 251;
  }
  return buffer;
})();
const LARGE_FILE_SHA = createHash('sha256').update(LARGE_FILE).digest('hex');

/** The large file as a stream of 64 KiB chunks — what an upload looks like, length unannounced. */
function largeFileStream(): Readable {
  return Readable.from(
    (function* () {
      for (let offset = 0; offset < LARGE_FILE.length; offset += 64 * 1024) {
        yield LARGE_FILE.subarray(offset, offset + 64 * 1024);
      }
    })(),
  );
}

/** GridFS's default chunk size: the ranges below cross it, the first byte of a range is found by skipping chunks */
const GRIDFS_CHUNK = 255 * 1024;

/** A little over two GridFS chunks, patterned so a range shifted by one byte reads different bytes */
const RANGE_FILE = (() => {
  const buffer = Buffer.alloc(2 * GRIDFS_CHUNK + 7777);
  for (let i = 0; i < buffer.length; i++) {
    buffer[i] = (i * 17 + 3) % 253;
  }
  return buffer;
})();

/** Read a stream to a Buffer */
async function readBytes(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function filterArgs(partial: Partial<FilterArgs>): FilterArgs {
  return partial as FilterArgs;
}

describe('File storage parity — service contract (e2e)', () => {
  /** The environment of the column that is running — each column takes its own in its `beforeAll`. */
  let connection: Connection;
  let configService: ConfigService;
  let env: ParityEnvironment;
  /** One environment per metadata database: the PostgreSQL one routes the metadata of its own connection. */
  const environments: Partial<
    Record<ParityDatabase, { configService: ConfigService; connection: Connection; env: ParityEnvironment; teardown: () => Promise<void> }>
  > = {};
  let previousConfig: Partial<IServerOptions> | undefined;
  /**
   * What every driver's config is built on top of.
   *
   * `configFastButReadOnly` is undefined in a worker that never booted an app — this executor
   * drives the service directly, so it is that worker. Falling back to the real `config.env.ts`
   * keeps the environment realistic (`filter.maxLimit`, `security.*`) instead of running the
   * contract against an empty object nothing in production resembles.
   */
  let base: Partial<IServerOptions>;

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly as Partial<IServerOptions> | undefined;
    base = previousConfig ?? (envConfig as Partial<IServerOptions>);
    for (const database of PARITY_DATABASES) {
      const own = mongoose.createConnection(envConfig.mongoose.uri);
      await own.asPromise();
      try {
        environments[database] = {
          connection: own,
          ...(await createParityEnvironment({
            base,
            connection: own,
            database,
            label: database === 'mongodb' ? 'parity-svc' : 'parity-svc-pg',
          })),
        };
      } catch (error) {
        await own.close();
        failMissingInfrastructure(database === 'mongodb' ? 's3' : 's3@postgres', error);
      }
    }
  }, 120_000);

  afterAll(async () => {
    for (const environment of Object.values(environments)) {
      await environment.teardown();
      await dropS3Buckets(environment.env.s3Service?.getClient(), [environment.env.bucket]);
      await environment.env.s3Service?.onApplicationShutdown();
      await environment.connection.close();
    }
    restoreConfig(previousConfig);
  }, 120_000);

  for (const column of PARITY_COLUMNS) {
    const { database, driver } = splitColumn(column);
    if (!columnRuns(column, 'service')) {
      // gridfs@postgres: declared IMPOSSIBLE case by case in the matrix
      continue;
    }
    describe(`driver: ${column}`, () => {
      let service: ParityFileService;
      /** The two stores that are NOT the active driver — the "before the switch" fixtures. */
      const others = PARITY_DRIVERS.filter(other => other !== driver);
      let n = 0;
      /** Unique per case, so a retry cannot collide with its own first attempt. */
      const name = (label: string) => `${env.testId}-${driver}-${label}-${++n}.txt`;

      beforeAll(() => {
        ({ configService, connection, env } = environments[database]);
        applyParityConfig({ base, bucket: env.bucket, directory: env.directory, driver });
        service = new ParityFileService(connection, env.s3Service, configService);
      });

      // ---------------------------------------------------------------------------------------
      // Resolution + write placement
      // ---------------------------------------------------------------------------------------

      parityIt('service.driverResolution', column, () => {
        expect(service.driver).toBe(driver);
        // `explicit` distinguishes "the project asked for this" from "we derived it". A derived
        // driver that happens to match would make this case pass while `file.storage` is ignored.
        expect(service.resolution.explicit).toBe(true);
      });

      /**
       * @regression   DEV-3832 (db-agnostic phase 4) — the S3 and filesystem metadata went to MongoDB's collections
       *   while `database` routed it to PostgreSQL: the file service wrote and read where no other reader looks.
       * @seen-failing Let fileMetadataCollection() ignore the routed store in
       *   src/core/modules/file/file-metadata.store.ts — registered as mutation `file-metadata-routing-ignored` in
       *   tests/regression-mutations.json.
       */
      parityIt('service.writesToActiveStoreOnly', column, async () => {
        const filename = name('placement');
        const info = await service.createFile(upload('placed', filename));

        expect(info.id).toBeTruthy();
        expect(await env.holdsBytes(driver, info.id)).toBe(true);
        expect((await env.metadataDoc(driver, info.id))?.filename).toBe(filename);

        // …and nothing landed in either other store. Writes go to the active driver ONLY; it is
        // reads that span all three.
        for (const other of others) {
          expect(await env.metadataDoc(other, info.id), `${other} must not hold ${filename}`).toBeNull();
        }
      });

      // ---------------------------------------------------------------------------------------
      // Round trips
      // ---------------------------------------------------------------------------------------

      parityIt('service.readByIdRoundTrip', column, async () => {
        const filename = name('by-id');
        const content = `bytes for ${filename}`;
        const info = await service.createFile(upload(content, filename));

        expect((await service.getFileInfo(info.id)).filename).toBe(filename);
        expect((await service.getBuffer(info.id)).toString()).toBe(content);
        expect(await readStream(await service.getFileStream(info.id))).toBe(content);

        // resolveFile answers metadata AND store in one pass; the store it reports is what the
        // controller hands to getFileStream(), so a wrong answer reads bytes out of the wrong place.
        const resolved = await service.resolveFile(info.id);
        expect(resolved?.store).toBe(driver);
        expect(resolved?.info.filename).toBe(filename);
      });

      parityIt('service.unknownLengthStreamRoundTrip', column, async () => {
        const filename = name('unknown-length');
        const info = await service.createFile({
          createReadStream: largeFileStream,
          filename,
          mimetype: 'application/octet-stream',
        });

        // The recorded size is what was stored — on S3 nobody could have known it up front.
        expect(info.length).toBe(LARGE_FILE.length);
        expect((await service.getFileInfo(info.id)).length).toBe(LARGE_FILE.length);
        expect(createHash('sha256').update(await service.getBuffer(info.id)).digest('hex')).toBe(LARGE_FILE_SHA);
      });

      parityIt('service.knownSizeStreamRoundTrip', column, async () => {
        const filename = name('known-size');
        const info = await service.createFile({
          createReadStream: largeFileStream,
          filename,
          mimetype: 'application/octet-stream',
          size: LARGE_FILE.length,
        });

        expect(info.length).toBe(LARGE_FILE.length);
        expect((await service.getFileInfo(info.id)).length).toBe(LARGE_FILE.length);
        expect(createHash('sha256').update(await service.getBuffer(info.id)).digest('hex')).toBe(LARGE_FILE_SHA);
      });

      parityIt('service.readByNameRoundTrip', column, async () => {
        const filename = name('by-name');
        const content = `bytes for ${filename}`;
        const info = await service.createFile(upload(content, filename));

        expect((await service.getFileInfoByName(filename)).id).toBe(info.id);
        expect((await service.getBufferByName(filename)).toString()).toBe(content);
        expect(await readStream(await service.getFileStreamByName(filename))).toBe(content);
      });

      /**
       * Filenames are UNIQUE IN NO STORE, and they are client-supplied on both the multer and the
       * tus path. So the question is not "which of the two files wins" — that is inherently
       * ambiguous and the docs say to prefer the id route — but whether the ONE document a by-name
       * rights check inspects is the one whose bytes come back.
       *
       * Under GridFS it was not: `bucket.find({ filename })` returns natural order (the OLDEST
       * document first) while `openDownloadStreamByName()` defaults to `revision: -1` (the NEWEST).
       * So `getFileInfoByName()` / `getRawFileInfoByName()` authorized against one file and
       * `getFileStreamByName()` / `getBufferByName()` streamed another — a per-file ownership rule
       * therefore approved the caller's own file and handed over somebody else's bytes. The S3 and
       * filesystem drivers resolve an id first and never had the split, which is exactly why one
       * suite per driver could not see it.
       *
       * The fix has two halves. Only one of them is independently observable, and this docblock says
       * so rather than implying a mutation exists for both:
       *
       *  - DETERMINISTIC PICK (mutation below): every store's by-name lookup resolves the MOST
       *    RECENT file of that name, which is GridFS's own by-name revision semantics — so the bytes
       *    a caller already receives do not move, and the three drivers answer alike.
       *  - STRUCTURAL (no mutation): the by-name read paths resolve a document and then read by its
       *    ID. With the sort in place both halves happen to agree, so reverting this one alone
       *    cannot be seen — it is defense in depth against the two pickers drifting apart again
       *    (a tie in `uploadDate` already leaves the driver's own choice undefined).
       *
       * @regression   11.35.0 — GridFS by-name authorize/serve split (see above).
       * @seen-failing Drop the `sort` option from `findFileByName()` in
       *   `src/core/common/helpers/gridfs.helper.ts`, so the lookup falls back to natural order and
       *   answers a different document than the stream — registered as mutation
       *   `by-name-lookup-unsorted` in `tests/regression-mutations.json`.
       */
      parityIt('service.byNameAuthorizesWhatItServes', column, async () => {
        const filename = name('reused');
        // Two files, one name — the shape a second uploader produces, deliberately or not.
        const first = await service.createFile(upload('FIRST bytes', filename));
        const second = await service.createFile(upload('SECOND bytes', filename));
        expect(first.id).not.toBe(second.id);

        // 1) The pick is the most recent file, in every store.
        const authorized = await service.getFileInfoByName(filename);
        expect(authorized.id, 'by-name resolves the most recent file of that name').toBe(second.id);

        // 2) The rights check reads the SAME document the response describes.
        const raw = await service.rawByName(filename);
        expect(String(raw?._id)).toBe(authorized.id);

        // 3) …and the bytes belong to that document, not to the other one.
        expect(await readStream(await service.getFileStreamByName(filename))).toBe('SECOND bytes');
        expect((await service.getBufferByName(filename)).toString()).toBe('SECOND bytes');

        // A duplicate is a by-name READ plus a WRITE, so it inherits the same property: the copy
        // must hold the bytes of the document that was authorized.
        const copyName = name('reused-copy');
        await service.duplicateByName(filename, copyName);
        expect(await readStream(await service.getFileStreamByName(copyName))).toBe('SECOND bytes');
      });

      /**
       * @regression 11.33.0 — `getRawFileInfoByName()` consulted S3 and GridFS but NOT the
       *   filesystem store, so a by-name ownership rule authorized against a different file set
       *   than the download route served. It failed CLOSED for the documented `!!raw && …` shape
       *   and OPEN for the equally natural `if (!raw) return true`.
       * @seen-failing Delete the `findFilesystemFileByName` line from `getRawFileInfoByName()` in
       *   `src/core/modules/file/core-file.service.ts` — registered as mutation
       *   `raw-by-name-skips-filesystem` in `tests/regression-mutations.json`, verified red by
       *   `pnpm run check:mutations`.
       */
      parityIt('service.metadataRoundTrip', column, async () => {
        const filename = name('owned');
        const info = await service.createFile(upload('owned bytes', filename), {
          metadata: { ownerId: OWNER.id },
        });

        // BOTH raw lookups. They are separate code paths over separate helpers, and the by-name one
        // is the half that shipped broken — a passing by-id assertion says nothing about it.
        expect((await service.rawById(info.id))?.metadata?.ownerId).toBe(OWNER.id);
        expect((await service.rawByName(filename))?.metadata?.ownerId).toBe(OWNER.id);
      });

      // ---------------------------------------------------------------------------------------
      // Deletes
      // ---------------------------------------------------------------------------------------

      parityIt('service.deleteById', column, async () => {
        const filename = name('delete-by-id');
        const info = await service.createFile(upload('doomed', filename));
        expect(await env.holdsBytes(driver, info.id)).toBe(true);

        await service.deleteFile(info.id);

        expect(await service.getFileInfo(info.id)).toBeNull();
        expect(await env.metadataDoc(driver, info.id)).toBeNull();
        // Bookkeeping AND bytes: a metadata-only delete leaves an orphan nothing can ever find.
        expect(await env.holdsBytes(driver, info.id)).toBe(false);
      });

      parityIt('service.deleteByName', column, async () => {
        const filename = name('delete-by-name');
        const info = await service.createFile(upload('doomed', filename));

        const deleted = await service.deleteFileByName(filename);

        expect(deleted?.id).toBe(info.id);
        expect(await service.getFileInfoByName(filename)).toBeNull();
        expect(await env.metadataDoc(driver, info.id)).toBeNull();
        expect(await env.holdsBytes(driver, info.id)).toBe(false);
      });

      /**
       * @regression 11.33.1 — `deleteFileByName()` authorized the caller and then re-resolved the
       *   file via `getFileInfoByName(filename)` WITHOUT forwarding `serviceOptions`, so an
       *   overridden `checkRights()` was asked two different questions about one request. The owner
       *   was cleared by the outer check, the inner lookup denied with an empty context, and the
       *   caller got `File not found` for a file that exists and that they were just authorized for.
       * @seen-failing Drop `serviceOptions` from the `getFileInfoByName()` call in
       *   `src/core/modules/file/core-file.service.ts` — registered as mutation
       *   `delete-by-name-drops-context` in `tests/regression-mutations.json`, verified red by
       *   `pnpm run check:mutations`.
       *
       * This can only detect the defect because the rule FAILS CLOSED on a missing user. An
       * `if (!options.currentUser) return true` shortcut makes the context-less inner lookup
       * succeed too, and the assertion passes with the bug fully present — which is precisely how
       * it shipped. The refusal half below is what keeps the pair honest: without it, a rule that
       * had gone permissive would explain the green just as well.
       */
      parityIt('service.deleteByNameForwardsContext', column, async () => {
        const filename = name('delete-context');
        const info = await service.createFile(upload('owned bytes', filename), {
          metadata: { ownerId: OWNER.id },
        });
        service.useRule(ownerOnlyRule(service));

        try {
          // A stranger is refused, and the file survives.
          expect(await service.deleteFileByName(filename, { currentUser: STRANGER })).toBeNull();
          expect(await env.metadataDoc(driver, info.id)).not.toBeNull();

          // The owner deletes with the very context the outer check granted them.
          const deleted = await service.deleteFileByName(filename, { currentUser: OWNER });
          expect(deleted?.id).toBe(info.id);
          expect(await env.metadataDoc(driver, info.id)).toBeNull();
          expect(await env.holdsBytes(driver, info.id)).toBe(false);
        } finally {
          service.useRule(undefined);
        }
      });

      // ---------------------------------------------------------------------------------------
      // Refusal shape
      // ---------------------------------------------------------------------------------------

      parityIt('service.checkRightsRefusalIsUniform', column, async () => {
        const filename = name('refused');
        const info = await service.createFile(upload('secret bytes', filename), {
          metadata: { ownerId: OWNER.id },
        });
        service.useRule(ownerOnlyRule(service));

        try {
          const as = { currentUser: STRANGER };
          // Every read path answers the "no file" value for its own return type. A path that
          // answered something else — a throw, a stream, an empty buffer — would either leak that
          // the id is real or crash the route instead of 404-ing it.
          expect(await service.getFileInfo(info.id, as)).toBeNull();
          expect(await service.getFileInfoByName(filename, as)).toBeNull();
          expect(await service.getBuffer(info.id, as)).toBeNull();
          expect(await service.getBufferByName(filename, as)).toBeNull();
          expect(await service.getFileStream(info.id, as)).toBeNull();
          expect(await service.getFileStreamByName(filename, as)).toBeNull();
          expect(await service.resolveFile(info.id, as)).toBeNull();
          expect(await service.getDownloadUrl(info.id, as)).toBeUndefined();
          expect(await service.deleteFile(info.id, as)).toBeNull();
          expect(await service.deleteFileByName(filename, as)).toBeNull();

          // …and the refusal genuinely refused: nothing was deleted along the way.
          expect(await env.metadataDoc(driver, info.id)).not.toBeNull();
        } finally {
          service.useRule(undefined);
        }
      });

      /**
       * The WRITE half of the refusal contract, which `checkRightsRefusalIsUniform` above does not
       * reach: that case installs the canonical ownership rule, and an ownership rule has nothing to
       * say about a file that does not exist yet — it returns `true` for every input type other than
       * `'id'` / `'filename'`. So `createFile()`'s own gate (`checkInputType: 'file'`) was exercised by
       * nothing, in a module where the read gate had already produced three separate defects.
       *
       * Two properties, and the second is the one that needs a store-by-store check: a refusal must
       * answer `null` rather than throw, AND it must leave nothing behind. An upload that streamed
       * bytes before consulting the gate would leave an orphan in whichever store is active — bytes no
       * metadata names, which no lookup can find and no API call can clean up.
       *
       * `createFiles()` is included because it gates TWICE (once on `'files'`, then once per file on
       * `'file'`), and a rule that refuses only the inner one must still write nothing.
       *
       * @regression   NOT a shipped defect — a COVERAGE gap. The gate was correct on arrival; what was
       *   missing was any test of it, in the one module where the read gate had already produced three
       *   separate defects. The tag is here because the mutation below is reachable and therefore worth
       *   registering: it is what makes this case demonstrably non-vacuous.
       * @seen-failing Delete the `checkRights(file, { …, checkInputType: 'file' })` guard clause from
       *   `createFile()` in `src/core/modules/file/core-file.service.ts` — registered as mutation
       *   `create-file-skips-write-gate` in `tests/regression-mutations.json`.
       */
      parityIt('service.writeRefusalWritesNothing', column, async () => {
        const single = name('write-refused');
        const batch = name('write-refused-batch');
        // Refuses exactly the write gates and nothing else, so a `null` here can only come from them.
        service.useRule((_input, options) => options.checkInputType !== 'file' && options.checkInputType !== 'files');

        try {
          expect(await service.createFile(upload('refused bytes', single)), 'a refused upload').toBeNull();
          expect(await service.createFiles([upload('refused bytes', batch)]), 'a refused batch upload').toBeNull();
        } finally {
          service.useRule(undefined);
        }

        // Nothing landed — in the active store or in either other one. Checked through the raw
        // lookups (which bypass `checkRights`), so the assertion cannot be satisfied by the rule
        // merely hiding a file that WAS written.
        for (const candidate of [single, batch]) {
          expect(await service.rawByName(candidate), `${candidate} must not exist anywhere`).toBeNull();
        }
        const listed = (await service.findFileInfo(undefined, { force: true })).map(entry => entry.filename);
        expect(listed).not.toContain(single);
        expect(listed).not.toContain(batch);
      });

      // ---------------------------------------------------------------------------------------
      // Listing: filter, sort, page
      // ---------------------------------------------------------------------------------------

      parityIt('service.findFilterByName', column, async () => {
        const wanted = name('filter-hit');
        const other = name('filter-miss');
        await service.createFile(upload('a', wanted));
        await service.createFile(upload('b', other));

        const found = await service.findFileInfo(
          filterArgs({
            filter: {
              singleFilter: { field: 'filename', operator: ComparisonOperatorEnum.EQ, value: wanted },
            },
          } as any),
        );

        expect(found.map(file => file.filename)).toEqual([wanted]);
      });

      parityIt('service.findSorts', column, async () => {
        // One shared prefix, three names whose alphabetical order is NOT their insertion order —
        // so a result that merely preserves write order cannot pass.
        const prefix = `${env.testId}-${driver}-sort-${++n}`;
        const names = [`${prefix}-c.txt`, `${prefix}-a.txt`, `${prefix}-b.txt`];
        for (const filename of names) {
          await service.createFile(upload('x', filename));
        }

        const query = (order: SortOrderEnum) =>
          service.findFileInfo(
            filterArgs({
              filter: {
                singleFilter: {
                  field: 'filename',
                  operator: ComparisonOperatorEnum.REGEX,
                  value: prefix,
                },
              },
              sort: [{ field: 'filename', order }],
            } as any),
          );

        // Both orders are DERIVED, never hard-coded, so a result that merely preserves write
        // order cannot pass. `toReversed()` is deliberate: it is exactly what `oxlint --fix`
        // rewrites `.reverse()` into, and `tsconfig.tests.json` raises `lib` to ES2023 so that
        // rewrite compiles. Until it did, lint (which `check` runs first) and typecheck
        // disagreed, and `pnpm run check` could turn itself red on a file nobody had edited.
        const ascending = [...names].sort();
        const descending = ascending.toReversed();

        expect((await query(SortOrderEnum.ASC)).map(file => file.filename)).toEqual(ascending);
        expect((await query(SortOrderEnum.DESC)).map(file => file.filename)).toEqual(descending);
      });

      parityIt('service.findPages', column, async () => {
        const prefix = `${env.testId}-${driver}-page-${++n}`;
        const names = ['a', 'b', 'c', 'd'].map(letter => `${prefix}-${letter}.txt`);
        for (const filename of names) {
          await service.createFile(upload('x', filename));
        }

        const page = (limit: number, skip: number) =>
          service.findFileInfo(
            filterArgs({
              filter: {
                singleFilter: {
                  field: 'filename',
                  operator: ComparisonOperatorEnum.REGEX,
                  value: prefix,
                },
              },
              limit,
              skip,
              sort: [{ field: 'filename', order: SortOrderEnum.ASC }],
            } as any),
          );

        const first = (await page(2, 0)).map(file => file.filename);
        const second = (await page(2, 2)).map(file => file.filename);

        expect(first).toEqual(names.slice(0, 2));
        expect(second).toEqual(names.slice(2, 4));
        // The property the merge path gets wrong when `limit`/`skip` are applied PER STORE and the
        // results concatenated: rows come back twice AND others are dropped. Containment cannot see
        // that; disjointness plus the exact slices can.
        expect(first.filter(filename => second.includes(filename))).toEqual([]);
      });

      // ---------------------------------------------------------------------------------------
      // Cross-driver — the "switching drivers is forward-only, no migration" promise
      // ---------------------------------------------------------------------------------------

      /**
       * @regression 11.33.0 — `findS3FileById/ByName` were gated on the ACTIVE driver rather than
       *   on whether S3 is usable, so adopting S3 kept GridFS readable while switching BACK turned
       *   every S3-stored file into a 404. Running this case for all three drivers covers all six
       *   ordered (written-under, read-under) pairs.
       * @seen-failing Re-gate `findS3FileById()` on `this.storageDriver === 's3'` in
       *   `src/core/modules/file/core-file.service.ts` — registered as mutation
       *   `s3-lookup-gated-on-active-driver` in `tests/regression-mutations.json`.
       */
      parityIt('service.crossDriverRead', column, async () => {
        for (const other of others) {
          const filename = name(`legacy-${other}`);
          const content = `written under ${other}, read under ${driver}`;
          const planted = await env.plant(other, { content, filename, metadata: { ownerId: OWNER.id } });

          expect((await service.getFileInfo(planted.id)).filename).toBe(filename);
          expect((await service.getBuffer(planted.id)).toString()).toBe(content);
          expect((await service.getFileInfoByName(filename)).id).toBe(planted.id);
          expect((await service.getBufferByName(filename)).toString()).toBe(content);
          // resolveFile must report the store the bytes are ACTUALLY in — it is derived from the
          // collection that answered, never from what the document says about itself.
          expect((await service.resolveFile(planted.id))?.store).toBe(other);
          // …and the authorization read sees the same file, or a per-file rule would decide about
          // a document the download does not serve.
          expect((await service.rawByName(filename))?.metadata?.ownerId).toBe(OWNER.id);
        }
      });

      parityIt('service.crossDriverDelete', column, async () => {
        for (const other of others) {
          const filename = name(`legacy-delete-${other}`);
          const planted = await env.plant(other, { content: 'to be deleted', filename });

          await service.deleteFile(planted.id);

          expect(await service.getFileInfo(planted.id)).toBeNull();
          expect(await env.metadataDoc(other, planted.id)).toBeNull();
          expect(await env.holdsBytes(other, planted.id)).toBe(false);
        }
      });

      /**
       * @regression   12.15.1 — deleteFile() removed only the copy it found first, so a file kept in two stores under
       *   one id (the GridFS source of importGridFsFilesToS3() before `removeSource`) stayed readable through the
       *   other copy after it was deleted, by id and by name.
       * @seen-failing Return after the S3 delete again in CoreFileService.deleteFile()
       *   (src/core/modules/file/core-file.service.ts) — registered as mutation `delete-file-first-copy-only` in
       *   tests/regression-mutations.json.
       */
      parityIt('service.deleteRemovesEveryCopy', column, async () => {
        for (const how of ['id', 'name'] as const) {
          const filename = name(`two-copies-by-${how}`);
          const planted = await env.plant('gridfs', { content: 'kept twice', filename });
          const imported = await service.importGridFsFilesToS3({
            filter: { _id: new mongoose.Types.ObjectId(planted.id) },
          });
          expect(imported).toMatchObject({ failed: [], imported: 1, removed: 0 });
          expect(await env.holdsBytes('s3', planted.id)).toBe(true);
          expect(await env.holdsBytes('gridfs', planted.id)).toBe(true);

          if (how === 'id') {
            expect(String((await service.deleteFile(planted.id)).id)).toBe(planted.id);
          } else {
            expect(String((await service.deleteFileByName(filename)).id)).toBe(planted.id);
          }

          expect(await service.getFileInfo(planted.id)).toBeNull();
          expect(await service.getFileInfoByName(filename)).toBeNull();
          for (const store of ['s3', 'gridfs'] as const) {
            expect(await env.metadataDoc(store, planted.id)).toBeNull();
            expect(await env.holdsBytes(store, planted.id)).toBe(false);
          }
        }
      });

      // ---------------------------------------------------------------------------------------
      // Listing across stores — executed for filesystem/s3, complemented for gridfs
      // ---------------------------------------------------------------------------------------

      if (column === 'gridfs') {
        parityComplement('service.findMergesOtherStores', 'gridfs', async () => {
          const marker = `${env.testId}-gridfs-single-store-${++n}`;
          const own = `${marker}-gridfs.txt`;
          const foreign = `${marker}-filesystem.txt`;
          await service.createFile(upload('gridfs side', own));
          const planted = await env.plant('filesystem', { content: 'filesystem side', filename: foreign });

          const names = (
            await service.findFileInfo(
              filterArgs({
                filter: {
                  singleFilter: {
                    field: 'filename',
                    operator: ComparisonOperatorEnum.REGEX,
                    value: marker,
                  },
                },
              } as any),
            )
          ).map(file => file.filename);

          // The LISTING is deliberately single-store under this driver…
          expect(names).toEqual([own]);
          // …while the row stays fully reachable by id and by name, which is what keeps a driver
          // switch forward-only. Both halves matter: the first alone would also pass if reads had
          // silently become single-store too.
          expect((await service.getFileInfo(planted.id)).filename).toBe(foreign);
          expect((await service.getFileInfoByName(foreign)).id).toBe(planted.id);
        });
      } else {
        parityIt('service.findMergesOtherStores', column, async () => {
          const marker = `${env.testId}-${driver}-merged-${++n}`;
          const own = `${marker}-active.txt`;
          await service.createFile(upload('active side', own));
          const planted: string[] = [own];
          for (const other of others) {
            const filename = `${marker}-${other}.txt`;
            await env.plant(other, { content: `${other} side`, filename });
            planted.push(filename);
          }

          const names = (
            await service.findFileInfo(
              filterArgs({
                filter: {
                  singleFilter: {
                    field: 'filename',
                    operator: ComparisonOperatorEnum.REGEX,
                    value: marker,
                  },
                },
              } as any),
            )
          ).map(file => file.filename);

          for (const filename of planted) {
            expect(names, `${filename} must appear in the merged page`).toContain(filename);
            expectExactlyOnce(names, filename);
          }
        });
      }

      // ---------------------------------------------------------------------------------------
      // Presigned downloads (off in this configuration)
      // ---------------------------------------------------------------------------------------

      /**
       * @regression   12.9.3 — the core could not read a byte range from any store, so a route had to answer every
       *   `Range` request with 200 and the whole file, which Safari refuses for video. Each store reads a range with its
       *   own primitive and counts the end differently (GridFS exclusive, HTTP and `createReadStream()` inclusive).
       * @seen-failing Drop the `+ 1` in GridFSHelper.streamRange() (src/core/common/helpers/gridfs.helper.ts) —
       *   registered as mutation `gridfs-range-end-exclusive` in tests/regression-mutations.json; drop the Range from
       *   CoreS3Service.getObject() — mutation `s3-get-object-ignores-range`; drop the range from
       *   FilesystemFileHelper.getStream() — mutation `filesystem-range-ignored`.
       */
      parityIt('service.rangedRead', column, async () => {
        const filename = name('ranged');
        const info = await service.createFile({
          createReadStream: () => Readable.from([RANGE_FILE]),
          filename,
          mimetype: 'application/octet-stream',
          size: RANGE_FILE.length,
        });
        const last = RANGE_FILE.length - 1;
        const ranges = [
          { end: 0, start: 0 },
          { end: 1, start: 1 },
          // Across the first chunk boundary, and starting exactly on the second
          { end: GRIDFS_CHUNK + 2, start: GRIDFS_CHUNK - 3 },
          { end: GRIDFS_CHUNK * 2 + 10, start: GRIDFS_CHUNK },
          // Several chunks, then the tail and the very last byte
          { end: GRIDFS_CHUNK * 2 + 5000, start: 1000 },
          { end: last, start: GRIDFS_CHUNK * 2 + 1 },
          { end: last, start: last },
          { end: last, start: 0 },
        ];
        for (const range of ranges) {
          const expected = RANGE_FILE.subarray(range.start, range.end + 1);
          const byId = await readBytes(await service.getFileStream(info.id, { range }));
          expect(byId.length, `${range.start}-${range.end} by id`).toBe(expected.length);
          expect(byId.equals(expected), `${range.start}-${range.end} by id`).toBe(true);
          const byName = await readBytes(await service.getFileStreamByName(filename, { range }));
          expect(byName.equals(expected), `${range.start}-${range.end} by name`).toBe(true);
        }
        // With the store already known — the controller's path
        const resolved = await service.resolveFile(info.id);
        const known = await readBytes(
          await service.getFileStream(info.id, { range: { end: 9, start: 5 } }, resolved.store),
        );
        expect(known.equals(RANGE_FILE.subarray(5, 10))).toBe(true);

        // A malformed range is refused the same way by every store, before any of them is asked
        for (const range of [
          { end: 2, start: 5 },
          { end: 3, start: -1 },
          { end: 2, start: 0.5 },
        ]) {
          await expect(service.getFileStream(info.id, { range }), JSON.stringify(range)).rejects.toThrow(RangeError);
          await expect(service.getFileStreamByName(filename, { range })).rejects.toThrow(RangeError);
        }

        // A range does not get past the rights check
        service.useRule(ownerOnlyRule(service));
        try {
          expect(await service.getFileStream(info.id, { currentUser: STRANGER, range: { end: 1, start: 0 } })).toBeNull();
          expect(
            await service.getFileStreamByName(filename, { currentUser: STRANGER, range: { end: 1, start: 0 } }),
          ).toBeNull();
        } finally {
          service.useRule(undefined);
        }
      });

      parityIt('service.downloadUrlWithoutPresigning', column, async () => {
        // The property is "answers, never throws". Under gridfs/filesystem the S3 branch must not
        // be entered at all; under s3 it is entered and must fall through because
        // `s3.presignedDownloads` is off. Both end at `undefined`, so the controller streams —
        // which is what makes the presigned path a pure optimization rather than a second
        // authorization surface.
        const filename = name('download-url');
        const info = await service.createFile(upload('x', filename));

        expect(await service.getDownloadUrl(info.id)).toBeUndefined();
        // …and for an unknown id too, rather than throwing on a missing metadata row.
        expect(await service.getDownloadUrl(new mongoose.Types.ObjectId().toHexString())).toBeUndefined();
      });
    });
  }
});
