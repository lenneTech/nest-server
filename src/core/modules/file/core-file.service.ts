import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import type { Connection } from 'mongoose';
import type { mongo, Types } from 'mongoose';
import { pipeline, Readable, Transform } from 'stream';

import { FilterArgs } from '../../common/args/filter.args.js';
import { assertByteRange } from '../../common/helpers/byte-range.helper.js';
import { accessDeniedException } from '../../common/exceptions/access-denied.exception.js';
import { getObjectIds, getStringIds } from '../../common/helpers/db.helper.js';
import { convertFilterArgsToQuery } from '../../common/helpers/filter.helper.js';
import { GridFSHelper } from '../../common/helpers/gridfs.helper.js';
import { guardIdleStream } from '../../common/helpers/idle-stream.helper.js';
import { check } from '../../common/helpers/input.helper.js';
import { prepareOutput } from '../../common/helpers/service.helper.js';
import { isWellFormedId } from '../../common/persistence/id-format.js';
import { ConfigService } from '../../common/services/config.service.js';
import { RequestContext } from '../../common/services/request-context.service.js';
import { CoreS3Service } from '../../common/services/core-s3.service.js';
import { MaybePromise } from '../../common/types/maybe-promise.type.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { CoreFileInfo } from './core-file-info.model.js';
import type { CoreImageSize } from './core-image-size.model.js';
import {
  CoreImageVariantService,
  type ImageVariantSource,
  resolveImageVariantsConfig,
} from './core-image-variant.service.js';
import {
  decideFileAccess,
  fileAccessNeedsRawDocument,
  resolveFileAccessPreset,
  writeNeedsTenant,
} from './file-access.helper.js';
import { warnOnUndecidedFileAccess } from './file-roles.config.js';
import { FileServiceOptions } from './interfaces/file-service-options.interface.js';
import { FileUploadSource } from './interfaces/file-upload.interface.js';
import {
  assertFileStorageAvailable,
  FileStorageDriver,
  FileStorageResolution,
  logFileStorage,
  resolveFileStorage,
} from './file-storage.helper.js';
import type { FileCollection } from './file-metadata.helper.js';
import { fileMetadataCollection } from './file-metadata.store.js';
import { DEFAULT_FILESYSTEM_DIR, FilesystemFileHelper, FilesystemFileInfo } from './filesystem-file.helper.js';
import { S3FileHelper, S3FileInfo } from './s3-file.helper.js';
import { createGridFsBucket } from '../../common/persistence/mongo/mongoose-compat.js';

/**
 * Type for checking input
 */
export type FileInputCheckType = 'file' | 'filename' | 'files' | 'filterArgs' | 'id';

/**
 * Optional dependencies of CoreFileService.
 *
 * Both are required for the S3 storage driver (`file.storage: 's3'`); without
 * them the service behaves exactly as before and stores everything in GridFS.
 */
export interface CoreFileServiceOptions {
  configService?: ConfigService;
  s3Service?: CoreS3Service;
}

/**
 * Abstract core file service
 */
export abstract class CoreFileService {
  // Use the native MongoDB driver's types (accessed via Mongoose's exports) to avoid BSON version conflicts
  files: mongo.GridFSBucket;

  /**
   * Metadata of the files stored in S3: the `s3-files` collection, or the table of its model when `database` routes it
   * to a SQL source (`fileMetadataCollection()`)
   */
  protected get s3Files(): FileCollection {
    return fileMetadataCollection(this.connection, 's3');
  }

  /** Metadata of the files stored on the local filesystem: `filesystem-files`, or its table on a SQL source */
  protected get filesystemFiles(): FileCollection {
    return fileMetadataCollection(this.connection, 'filesystem');
  }

  protected readonly logger = new Logger(CoreFileService.name);

  /** Which driver new files are written to, and why */
  protected readonly storageResolution: FileStorageResolution;

  /**
   * Include MongoDB connection and create File bucket
   */
  protected constructor(
    protected readonly connection: Connection,
    bucketName = 'fs',
    protected readonly options?: CoreFileServiceOptions,
  ) {
    // GridFS needs MongoDB: without a connection (a project on PostgreSQL alone) there is no bucket, the GridFS reads
    // find nothing, and `file.storage: 'gridfs'` fails the boot below as unavailable
    this.files = connection?.db ? createGridFsBucket(connection.db, { bucketName }) : undefined;

    // Resolve from the global config rather than the optional injected
    // ConfigService: a project on the pre-11.33 constructor (`super(connection)`)
    // forwards no services, and must still get a correctly derived driver.
    this.storageResolution = resolveFileStorage(ConfigService.configFastButReadOnly);
    assertFileStorageAvailable(this.storageResolution, this.isStorageAvailable(this.storageResolution.driver));
    logFileStorage(this.storageResolution);

    // Warn when the gate is open and nothing declares the per-file policy — see the helper for why
    // the conditions are this narrow and why it is not gated on multi-tenancy. Checked here rather than in `CoreModule.forRoot()` because only
    // an instance can answer whether `checkRights()` was overridden: the base implementation is a
    // fixed function, so an identity comparison against it is exact and needs no naming convention.
    const config = ConfigService.configFastButReadOnly;
    warnOnUndecidedFileAccess({
      fileConfig: config?.file,
      hasPerFileRule: this.checkRights !== CoreFileService.prototype.checkRights,
      multiTenancyEnabled: !!config?.multiTenancy && config.multiTenancy.enabled !== false,
    });
  }

  /** `file.imageVariants`: undefined while it is off, null until it is asked for the first time */
  private imageVariantService: CoreImageVariantService | null | undefined = null;

  /** Makes the smaller versions of images, undefined while `file.imageVariants` is off */
  protected get imageVariants(): CoreImageVariantService | undefined {
    if (this.imageVariantService === null) {
      const config = resolveImageVariantsConfig(ConfigService.configFastButReadOnly?.file?.imageVariants);
      this.imageVariantService = config && new CoreImageVariantService(config);
    }
    return this.imageVariantService;
  }

  /**
   * The driver new files are written to.
   *
   * Reads are not restricted to it: every store is consulted, so files written
   * before a driver change stay readable and switching is forward-only with no
   * migration step.
   */
  protected get storageDriver(): FileStorageDriver {
    return this.storageResolution.driver;
  }

  /** Directory used by the `'filesystem'` driver */
  protected get filesystemDir(): string {
    return ConfigService.configFastButReadOnly?.file?.storageDir || DEFAULT_FILESYSTEM_DIR;
  }

  /**
   * Whether a driver can actually be used right now.
   *
   * GridFS and the filesystem need nothing beyond what the constructor already
   * has (a database connection, a writable directory). S3 needs both the client
   * library and the service wired through `super()`.
   */
  protected isStorageAvailable(driver: FileStorageDriver): boolean {
    if (driver === 'gridfs') {
      return !!this.files;
    }
    return driver === 's3' ? !!this.options?.s3Service?.enabled : true;
  }

  /**
   * @deprecated Use `storageDriver === 's3'`. Kept so an override or a project
   * that read this keeps compiling.
   */
  protected get s3Storage(): boolean {
    return this.storageDriver === 's3';
  }

  /** Whether new files go to the local filesystem */
  protected get filesystemStorage(): boolean {
    return this.storageDriver === 'filesystem';
  }

  /**
   * Whether `id` is a string that cannot name a stored file at all.
   *
   * Every store keys files by an ObjectId, so a string that is not 24 hex characters — a TUS upload
   * id (which clients took for the file id), a filename, a typo in a URL — names no file. It is
   * answered exactly like an unknown id. Handed to `new Types.ObjectId()` it threw a BSONError instead,
   * and `GET /files/id/<tus-upload-id>` answered 500 where an unknown id gets 404.
   *
   * Only strings are judged: anything else keeps its previous path, so an ObjectId from a second
   * copy of `bson` (where `instanceof` fails) is not suddenly reported as missing.
   */
  protected isMalformedFileId(id: unknown): boolean {
    return typeof id === 'string' && !isWellFormedId(id);
  }

  /**
   * Find the filesystem metadata of a file by ID (null when it is stored elsewhere)
   */
  protected async findFilesystemFileById(id: string | Types.ObjectId): Promise<FilesystemFileInfo | null> {
    return FilesystemFileHelper.findFileById(this.filesystemFiles, getObjectIds(id));
  }

  /**
   * Find the filesystem metadata of a file by filename (null when it is stored elsewhere)
   */
  protected async findFilesystemFileByName(filename: string): Promise<FilesystemFileInfo | null> {
    return FilesystemFileHelper.findFileByName(this.filesystemFiles, filename);
  }

  /**
   * Save file in DB
   */
  async createFile(file: MaybePromise<FileUploadSource>, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    if (!(await this.checkRights(file, { ...serviceOptions, checkInputType: 'file' }))) {
      return null;
    }
    // Resolved ONCE for all three driver branches: under an `'owner'` / `'tenant'` preset this adds
    // the very fields the preset decides on, so an upload through this service is authorizable
    // without any project code. Under the default preset it is `serviceOptions.metadata` verbatim.
    const metadata = this.accessMetadata(serviceOptions);
    // Before the stream is opened: a refused write reads nothing (12.15.1)
    this.assertWriteTenant(metadata, serviceOptions);
    const { createReadStream, filename, mimetype, size } = await file;
    const readStream = createReadStream();
    if (this.filesystemStorage) {
      const fsFileInfo = await FilesystemFileHelper.writeFile(this.filesystemDir, this.filesystemFiles, {
        body: readStream,
        contentType: mimetype,
        filename,
        ...(metadata ? { metadata } : {}),
      });
      return this.prepareOutput(fsFileInfo as unknown as CoreFileInfo, serviceOptions);
    }
    if (this.storageDriver === 's3') {
      // The stream is handed to S3 as it is, never read into memory here. With a `size` the object
      // goes up as one streamed PutObject; without one, `CoreS3Service.putObject()` uses a multipart
      // upload, which needs no total up front (and only buffers when its optional peer dependency
      // is missing). Reading the stream into a Buffer at this point — what this branch used to do
      // for every upload — materialised the whole file in one process: a multi-GB upload then
      // threw "Array buffer allocation failed" or got the container OOM-killed at 100 % progress,
      // taking every other in-flight request with it.
      //
      // A GraphQL or streamed REST upload carries no trustworthy length (a multipart request's
      // `Content-Length` counts the whole envelope), so the unknown-length case is the common one,
      // not a fallback.
      const s3FileInfo = await S3FileHelper.writeFile(this.options.s3Service, this.s3Files, {
        body: readStream,
        contentLength: size, // validated in writeFile(): anything but a positive integer counts as unknown
        contentType: mimetype,
        filename,
        ...(metadata ? { metadata } : {}),
      });
      return this.prepareOutput(s3FileInfo as unknown as CoreFileInfo, serviceOptions);
    }
    const fileInfo = await GridFSHelper.writeFileFromStream(this.files, readStream, {
      contentType: mimetype,
      filename,
      ...(metadata ? { metadata } : {}),
    });
    return this.prepareOutput(fileInfo as unknown as CoreFileInfo, serviceOptions);
  }

  /**
   * Save files in DB
   */
  async createFiles(
    files: MaybePromise<FileUploadSource>[],
    serviceOptions?: FileServiceOptions,
  ): Promise<CoreFileInfo[]> {
    if (!(await this.checkRights(files, { ...serviceOptions, checkInputType: 'files' }))) {
      return null;
    }
    const promises: Promise<CoreFileInfo>[] = [];
    for (const file of files) {
      promises.push(this.createFile(file, serviceOptions));
    }
    return await Promise.all(promises);
  }

  /**
   * Duplicate file by name
   *
   * A duplicate is a READ of the source plus a WRITE of the copy, and it is
   * authorized as exactly that: the source goes through `getFileInfoByName()` +
   * `getFileStreamByName()` (`checkInputType: 'filename'`) and the copy through
   * `createFile()` (`checkInputType: 'file'`) — the same public methods, with the
   * same `checkRights()` hook, that every other caller uses.
   *
   * `serviceOptions` is OPTIONAL and additive. Omitting it keeps the pre-11.34.0
   * behaviour for the framework default `checkRights()` (which returns `true`),
   * and turns what used to be a crash into a clean refusal for a project that
   * overrides it fail-closed: the GridFS branch used to bypass the hook
   * altogether and copy the file unchecked, while the S3 / filesystem branches
   * died inside a storage helper. System-internal callers say `{ force: true }`,
   * the same idiom the rest of this service uses.
   *
   * The copy does NOT inherit the source's `metadata`. Copying it would silently
   * hand the duplicate the source's owner, which is the one thing an ownership
   * rule must not do behind the caller's back — pass `serviceOptions.metadata`
   * to state the copy's own.
   *
   * @returns the file info of the COPY. Up to 11.33.1 the GridFS branch resolved
   *   the raw `GridFSBucketWriteStream` instead, so a project reading anything
   *   beyond `.id` / `.filename` off it has to adjust.
   */
  async duplicateByName(name: string, newName: string, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    const source = await this.getFileInfoByName(name, serviceOptions);
    if (!source) {
      throw new NotFoundException(`File not found with filename ${name}`);
    }
    return this.duplicateFile(source, newName, () => this.getFileStreamByName(name, serviceOptions), serviceOptions);
  }

  /**
   * Duplicate file by ID
   *
   * See {@link duplicateByName} for the authorization model and for why
   * `serviceOptions` matters. The copy keeps the source's filename.
   *
   * @returns the id of the copy
   */
  async duplicateById(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<string> {
    if (this.isMalformedFileId(id)) {
      throw new NotFoundException(`File not found with id ${id}`);
    }
    const objectId = getObjectIds(id);
    const source = await this.getFileInfo(objectId, serviceOptions);
    if (!source) {
      // Was a `TypeError` on `file.filename`: the source had been re-resolved with
      // an empty context, so a fail-closed rule answered null and the null was then
      // dereferenced. A refusal must read as a refusal, never as a crash.
      throw new NotFoundException(`File not found with id ${getStringIds(objectId)}`);
    }
    const copy = await this.duplicateFile(
      source,
      source.filename,
      () => this.getFileStream(objectId, serviceOptions),
      serviceOptions,
    );
    return copy.id;
  }

  /**
   * Shared write half of the two duplicate methods.
   *
   * Deliberately driver-agnostic: it opens the source through the public read
   * path (whichever store answers) and writes the copy through `createFile()`
   * (whichever store is active). That is what makes a duplicate work ACROSS a
   * driver change — a file still in GridFS is copied into S3 without a migration
   * step — and what keeps the three drivers from drifting apart again.
   */
  protected async duplicateFile(
    source: CoreFileInfo,
    newName: string,
    openSourceStream: () => Promise<Readable>,
    serviceOptions?: FileServiceOptions,
  ): Promise<CoreFileInfo> {
    const stream = await openSourceStream();
    if (!stream) {
      // The read was refused between the two checks (or the bytes vanished).
      // Same answer as an unknown file: never confirm that it exists.
      throw new NotFoundException(`File not found with filename ${source.filename}`);
    }

    const copy = await this.createFile(
      {
        createReadStream: () => stream,
        filename: newName,
        mimetype: source.contentType || 'application/octet-stream',
      },
      serviceOptions,
    );

    if (!copy) {
      // The WRITE half was refused. Unlike a refused read this is not an
      // existence question — the caller has already been shown the source — so it
      // answers with the framework's 401/403 policy rather than a 404.
      stream.destroy?.();
      throw accessDeniedException(serviceOptions?.currentUser);
    }
    return copy;
  }

  /**
   * Get file infos via filter
   */
  async findFileInfo(filterArgs?: FilterArgs, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo[]> {
    if (!(await this.checkRights(filterArgs, { ...serviceOptions, checkInputType: 'filterArgs' }))) {
      return null;
    }
    const filterQuery = convertFilterArgsToQuery(filterArgs);
    if (this.storageDriver === 'gridfs') {
      // Nothing was ever written to the other stores by this configuration, so the
      // single-store path stays exact: no merging, no over-fetching.
      const docs = await GridFSHelper.findFiles(this.files, filterQuery[0], filterQuery[1]);
      return this.prepareOutput(docs as unknown as CoreFileInfo[], serviceOptions);
    }

    // Several stores, one page. Applying `limit`/`skip` to each and concatenating returns up to
    // N times the page size and advances the offset independently in each store, so rows are both
    // duplicated and skipped — and a project that switched drivers with files already written
    // under the previous one (an explicitly supported state) hits exactly that. So: fetch enough
    // from each to cover skip+limit, merge, then page the merged result once.
    const { limit, skip, ...rest } = (filterQuery[1] ?? {}) as { limit?: number; skip?: number };
    const upperBound = limit === undefined ? undefined : (skip ?? 0) + limit;
    const pageOptions = upperBound === undefined ? rest : { ...rest, limit: upperBound };

    const [s3Docs, fsDocs, docs] = await Promise.all([
      S3FileHelper.findFiles(this.s3Files, filterQuery[0], pageOptions),
      FilesystemFileHelper.findFiles(this.filesystemFiles, filterQuery[0], pageOptions),
      GridFSHelper.findFiles(this.files, filterQuery[0], pageOptions),
    ]);

    // Each store returned its own rows already sorted; concatenating them does NOT
    // preserve that order, so without this re-sort a `sort` in the filter args held
    // only WITHIN a store and the merged page came out interleaved by store. Paging
    // a wrongly-ordered merge also returns the wrong rows, not just the right rows
    // in the wrong order.
    const merged = this.sortMergedFileInfo([...s3Docs, ...fsDocs, ...docs], (rest as { sort?: any }).sort);
    const paged = limit === undefined ? merged.slice(skip ?? 0) : merged.slice(skip ?? 0, (skip ?? 0) + limit);
    return this.prepareOutput(paged as unknown as CoreFileInfo[], serviceOptions);
  }

  /**
   * Re-apply a Mongo-style sort spec to rows merged from several stores.
   *
   * Only used on the multi-store path — the single-store path never merges and
   * keeps the database's own ordering. Falls back to `uploadDate` descending
   * (newest first), which is the order a file listing is expected in and the one
   * each store already returns on its own.
   */
  protected sortMergedFileInfo<T extends Record<string, any>>(docs: T[], sort?: Record<string, any>): T[] {
    const spec = Object.entries(sort ?? {}).filter(([, direction]) => direction === 1 || direction === -1);
    const effective: [string, number][] = spec.length ? (spec as [string, number][]) : [['uploadDate', -1]];
    return [...docs].sort((a, b) => {
      for (const [field, direction] of effective) {
        const left = this.readSortField(a, field);
        const right = this.readSortField(b, field);
        if (left === right) {
          continue;
        }
        // Undefined sorts last regardless of direction — a store that does not
        // carry the field must not win the page just because `undefined < x`.
        if (left === undefined || left === null) {
          return 1;
        }
        if (right === undefined || right === null) {
          return -1;
        }
        return left < right ? -direction : direction;
      }
      return 0;
    });
  }

  /**
   * Read the value a `sort` key names, resolving DOTTED paths.
   *
   * `SortInput.field` is a free string, and MongoDB reads `metadata.ownerId` as a
   * path into the document — so each store sorted correctly on its own while the
   * merge above compared `doc['metadata.ownerId']`, which is `undefined` for every
   * row. Every comparison then tied, the merged page came out grouped by store,
   * and `skip`/`limit` over it returned the WRONG ROWS rather than the right rows
   * in the wrong order.
   *
   * A path segment is only followed through plain objects. Anything else stops the
   * walk and yields `undefined`, which the caller already sorts last.
   */
  protected readSortField(doc: Record<string, any>, field: string): any {
    if (!field.includes('.')) {
      return doc?.[field];
    }
    let current: any = doc;
    for (const segment of field.split('.')) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return undefined;
      }
      current = current[segment];
    }
    return current;
  }

  /**
   * Get info about file via file ID
   */
  async getFileInfo(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    if (this.isMalformedFileId(id)) {
      return null;
    }
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return null;
    }
    // Every store is consulted, newest driver first, so a change of `file.storage`
    // never hides files written under the previous one.
    const fileInfo =
      (await this.findS3FileById(id)) ||
      (await this.findFilesystemFileById(id)) ||
      (await GridFSHelper.findFileById(this.files, getObjectIds(id)));
    return this.prepareOutput(fileInfo as unknown as CoreFileInfo, serviceOptions);
  }

  /**
   * Get info about file via filename
   */
  async getFileInfoByName(filename: string, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    if (!(await this.checkRights(filename, { ...serviceOptions, checkInputType: 'filename' }))) {
      return null;
    }
    const fileInfo =
      (await this.findS3FileByName(filename)) ||
      (await this.findFilesystemFileByName(filename)) ||
      (await GridFSHelper.findFileByName(this.files, filename));
    return this.prepareOutput(fileInfo as unknown as CoreFileInfo, serviceOptions);
  }

  /**
   * Get file stream (for big files) via file ID
   *
   * With `serviceOptions.range`, only those bytes (both inclusive) — from every store: S3 with a ranged
   * `GetObject`, GridFS from the chunk that holds the first byte, the filesystem from that offset. See
   * {@link FileServiceOptions.range} for the contract and `resolveDownloadRange()` for producing one from a request.
   */
  async getFileStream(
    id: string | Types.ObjectId,
    serviceOptions?: FileServiceOptions,
    knownStore?: FileStorageDriver,
  ): Promise<Readable> {
    if (this.isMalformedFileId(id)) {
      return null;
    }
    // Checked before anything is asked: a malformed range is a caller's bug, answered the same for every store
    assertByteRange(serviceOptions?.range);
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return null;
    }
    // `knownStore` is a pure optimization, never an authorization shortcut: the
    // rights check above already ran. A caller that has just resolved the file
    // (the controller does, via resolveFile) can pass which store it came from so
    // the same one-to-three metadata round trips are not repeated per download.
    // Omitting it keeps the previous behaviour exactly.
    const store = knownStore ?? (await this.locateFile(id));
    return this.openStoreStream(store, id, serviceOptions);
  }

  /**
   * Open the download stream of a file in the store that holds it — the whole file, or `serviceOptions.range` —
   * guarded against a caller that stops reading. The rights check is the caller's: this only reads bytes.
   */
  protected async openStoreStream(
    store: FileStorageDriver,
    id: string | Types.ObjectId,
    serviceOptions?: FileServiceOptions,
  ): Promise<Readable> {
    const range = assertByteRange(serviceOptions?.range);
    if (store === 's3') {
      let body: Readable;
      try {
        body = await S3FileHelper.getStream(this.options.s3Service, id, this.s3StreamOptions(serviceOptions));
      } catch (error) {
        // Metadata without its object (deleted in the bucket, a failed import, a lifecycle rule): answered like an
        // unknown file, like a missing file on disk and GridFS without chunks (12.15.3, DEV-4518). Before, the SDK's
        // NoSuchKey left getObject() before any stream existed and every download route answered 500. Logged as an
        // ERROR: it is a data defect, and a miss silently turned into a 404 is one nobody notices.
        if (S3FileHelper.isMissingObjectError(error)) {
          this.logger.error(
            `File ${getStringIds(id)} has metadata but no object in S3 (data defect), answered as not found: ${
              (error as Error)?.message
            }`,
          );
          throw new NotFoundException(ErrorCode.FILE_NOT_FOUND);
        }
        throw error;
      }
      return this.guardDownloadStream(body, serviceOptions);
    }
    if (store === 'filesystem') {
      return this.guardDownloadStream(FilesystemFileHelper.getStream(this.filesystemDir, id, range), serviceOptions);
    }
    return this.guardDownloadStream(
      this.completeGridFsStream(
        GridFSHelper.openDownloadStream(this.files, getObjectIds(id), range) as mongo.GridFSBucketReadStream,
        id,
        range,
      ),
      serviceOptions,
    );
  }

  /**
   * The GridFS stream of a file, ending with an error when it delivers fewer bytes than its files document promises
   * (12.15.3, DEV-4518). The driver raises `ChunkIsMissing` only for a chunk out of order: when every chunk is gone
   * (or the last ones), its stream simply ends early. The route had already set `Content-Length`, so the client got a
   * 200 with a short body and a reset connection instead of an answer. With the error, `pipeFileToResponse()`
   * answers 404 `FILE_NOT_FOUND` before the first byte and logs the data defect as an ERROR (after bytes were sent it
   * can only close the connection).
   */
  protected completeGridFsStream(
    source: Readable,
    id: string | Types.ObjectId,
    range?: FileServiceOptions['range'],
  ): Readable {
    let expected: number | undefined;
    let delivered = 0;
    source.once('file', (doc: { length?: number }) => {
      const length = Number(doc?.length ?? 0);
      expected = range ? Math.max(0, Math.min(range.end + 1, length) - range.start) : length;
    });
    const checked = new Transform({
      flush(callback) {
        if (expected !== undefined && delivered < expected) {
          callback(
            Object.assign(
              new Error(
                `GridFS file ${getStringIds(id)} ended after ${delivered} of ${expected} bytes: chunks are missing (data defect)`,
              ),
              { name: 'GridFSChunksMissing' },
            ),
          );
          return;
        }
        callback();
      },
      transform(chunk: Buffer, _encoding, callback) {
        delivered += chunk.length;
        callback(null, chunk);
      },
    });
    // Errors of either side and an early close (the consumer left) destroy both streams, as the idle guard destroyed
    // the driver stream before
    pipeline(source, checked, () => undefined);
    return checked;
  }

  /**
   * Guard a download stream against a caller that stops reading (see `guardIdleStream()`).
   *
   * Every store holds something finite while its stream is open — S3 a socket of the client's pool, the
   * filesystem a file handle, GridFS a server-side cursor. A stream piped with a bare `stream.pipe(res)` to a
   * client that aborts, or one that is obtained and dropped, would hold it for the life of the process. The
   * guard releases it after `file.downloadIdleTimeoutMs` without read progress (S3 streams are already guarded
   * by `CoreS3Service` with `s3.downloadIdleTimeoutMs`; guarding twice is a no-op). Errors of the store — a
   * GridFS file without chunks, a missing file on disk — reach the returned stream as before.
   */
  protected guardDownloadStream(stream: Readable, serviceOptions?: FileServiceOptions): Readable {
    const idleMs = serviceOptions?.downloadIdleTimeoutMs;
    // `false` keeps the guard without its timer — the error handling and the release on close stay
    return guardIdleStream(stream, {
      idleMs: idleMs === false ? false : (idleMs ?? ConfigService.configFastButReadOnly?.file?.downloadIdleTimeoutMs),
    });
  }

  /** Options for the S3 stream of a download: the caller's abort signal, idle time and byte range. */
  protected s3StreamOptions(serviceOptions?: FileServiceOptions): {
    abortSignal?: AbortSignal;
    idleTimeoutMs?: false | number;
    range?: FileServiceOptions['range'];
  } {
    return {
      abortSignal: serviceOptions?.abortSignal,
      idleTimeoutMs: serviceOptions?.downloadIdleTimeoutMs,
      ...(serviceOptions?.range ? { range: serviceOptions.range } : {}),
    };
  }

  /**
   * Which store currently holds a file's bytes.
   *
   * Consults the stores in the same order as `getFileInfo()`. Answers `'gridfs'`
   * for an unknown id, which is what the download path did before this existed:
   * GridFS is the terminal fallback and reports the miss itself.
   */
  protected async locateFile(id: string | Types.ObjectId): Promise<FileStorageDriver> {
    if (await this.findS3FileById(id)) {
      return 's3';
    }
    if (await this.findFilesystemFileById(id)) {
      return 'filesystem';
    }
    return 'gridfs';
  }

  /**
   * Resolve a file's metadata AND which store holds its bytes, in one pass.
   *
   * A download used to answer the same question up to three times — once in
   * `getFileInfo()`, once in `getDownloadUrl()` and once in `getFileStream()` —
   * because each of them probed the stores in turn and then discarded which one
   * had answered. The probe order here is unchanged; what is new is that the
   * answering store is returned alongside the metadata, so the callers stop
   * re-probing.
   *
   * The store is derived from WHICH COLLECTION produced the document, never from
   * anything the document says about itself: the collection is the only source
   * that cannot disagree with where the bytes actually are.
   *
   * Runs the SAME `checkRights()` as `getFileInfo()` — it is a replacement for that
   * call, not a way around it.
   */
  async resolveFile(
    id: string | Types.ObjectId,
    serviceOptions?: FileServiceOptions,
  ): Promise<{ info: CoreFileInfo; store: FileStorageDriver } | null> {
    if (this.isMalformedFileId(id)) {
      return null;
    }
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return null;
    }

    const s3Info = await this.findS3FileById(id);
    if (s3Info) {
      return { info: await this.prepareOutput(s3Info as unknown as CoreFileInfo, serviceOptions), store: 's3' };
    }

    const fsInfo = await this.findFilesystemFileById(id);
    if (fsInfo) {
      // The COLLECTION a document was found in is what says where the bytes are —
      // same as the S3 branch above. Reading the document's own `storage` marker
      // instead would agree in every sound case and disagree in exactly one: a
      // document sitting in `filesystem-files` while claiming `storage: 's3'`.
      // Believing it there hands `knownStore: 's3'` to `getFileStream()`, which
      // then reads bytes out of the wrong store.
      return {
        info: await this.prepareOutput(fsInfo as unknown as CoreFileInfo, serviceOptions),
        store: 'filesystem',
      };
    }

    const gridFsInfo = await GridFSHelper.findFileById(this.files, getObjectIds(id));
    if (!gridFsInfo) {
      return null;
    }
    return { info: await this.prepareOutput(gridFsInfo as unknown as CoreFileInfo, serviceOptions), store: 'gridfs' };
  }

  /** Widths an image can be requested in (`file.imageVariants.widths`), empty while the feature is off. Since 12.24.1. */
  get imageVariantWidths(): readonly number[] {
    return this.imageVariants?.config.widths ?? [];
  }

  /**
   * A stored image as WebP, at most `width` pixels wide and never enlarged (`file.imageVariants`).
   *
   * `null` means: deliver the stored file. That is the answer for a file that is no convertible image, for an image
   * already smaller than its variant, for a width not in the list, on any failure, while the feature is off — and when
   * the rights check refuses, as in `getFileStream()`, which then refuses as well.
   *
   * @param known what `resolveFile()` answered, when the caller has asked it already
   * @since 12.24.1
   */
  async getImageVariant(
    id: string | Types.ObjectId,
    width: number,
    serviceOptions?: FileServiceOptions,
    known?: { info: CoreFileInfo; store: FileStorageDriver },
  ): Promise<Buffer | null> {
    if (!this.imageVariantWidths.includes(width)) {
      return null;
    }
    const source = await this.imageSource(id, serviceOptions, known);
    return source ? this.imageVariants.getVariant(source, width) : null;
  }

  /**
   * Dimensions of a stored image as a browser shows it (`file.imageVariants`), so a page can reserve its space before
   * the image is loaded. `null` when they are unknown, the feature is off or the rights check refuses.
   *
   * @since 12.24.1
   */
  async getImageSize(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<CoreImageSize | null> {
    const source = this.imageVariants && id ? await this.imageSource(id, serviceOptions) : null;
    return source ? this.imageVariants.getSize(source) : null;
  }

  /**
   * `getImageSize()` for a response that also works without the dimensions: it waits `sizeTimeoutMs` at most and never
   * throws. The lookup goes on in the background, and the next request finds its result.
   *
   * @param id file id as stored in a record; none, or anything that is no id, has no known dimensions
   * @since 12.24.1
   */
  async getImageSizeInTime(
    id: null | string | Types.ObjectId | undefined,
    serviceOptions?: FileServiceOptions,
  ): Promise<CoreImageSize | null> {
    if (!id || !this.imageVariants) {
      return null;
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.imageVariants.config.sizeTimeoutMs);
    });
    const size = this.getImageSize(id, serviceOptions).catch((error: unknown) => {
      this.logger.warn(`Dimensions of image ${id} unknown: ${(error as Error)?.message}`);
      return null;
    });
    return Promise.race([size, timeout]).finally(() => clearTimeout(timer));
  }

  /** The stored file as source of a variant, null when it does not exist or the rights check refuses */
  private async imageSource(
    id: string | Types.ObjectId,
    serviceOptions?: FileServiceOptions,
    known?: { info: CoreFileInfo; store: FileStorageDriver },
  ): Promise<ImageVariantSource | null> {
    // Neither belongs to the shared work: other requests wait for the same variant when this client leaves
    const options = { ...serviceOptions, abortSignal: undefined, range: undefined };
    const file = known ?? (await this.resolveFile(id, options));
    if (!file?.info?.id) {
      return null;
    }
    const { contentType, id: fileId, length } = file.info;
    return {
      contentType,
      id: String(fileId),
      length,
      open: () => this.getFileStream(id, options, file.store),
    };
  }

  /**
   * Get a presigned download URL for a file stored in S3.
   *
   * Returns undefined when the file is not in S3 or `s3.presignedDownloads` is
   * disabled — callers then fall back to streaming the file themselves.
   */
  async getDownloadUrl(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<string | undefined> {
    if (this.isMalformedFileId(id)) {
      return undefined;
    }
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return undefined;
    }
    const fileInfo = await this.findS3FileById(id);
    if (!fileInfo) {
      return undefined;
    }
    return this.options.s3Service.getPresignedDownloadUrl(getObjectIds(id).toHexString(), fileInfo.filename);
  }

  /**
   * Get file stream (for big files) via filename
   *
   * Every branch resolves a DOCUMENT first and reads by its id — including the GridFS one, which
   * used to fall through to `openDownloadStreamByName()`. That call defaults to `revision: -1` (the
   * newest file of that name) while the by-name METADATA lookup answered the oldest, so with two
   * files sharing a name this method streamed bytes belonging to a different document than the one
   * `checkRights()` had just been asked about. An ownership rule then approved the caller's own file
   * and handed over somebody else's — across tenants, since the file stores carry no tenant scope.
   *
   * `findFileByName()` is now newest-first in all three stores, so the bytes a caller receives are
   * unchanged; what changed is that the document authorization inspected is the one being served.
   */
  async getFileStreamByName(filename: string, serviceOptions?: FileServiceOptions): Promise<Readable> {
    assertByteRange(serviceOptions?.range);
    if (!(await this.checkRights(filename, { ...serviceOptions, checkInputType: 'filename' }))) {
      return null;
    }
    const s3FileInfo = await this.findS3FileByName(filename);
    if (s3FileInfo) {
      return this.openStoreStream('s3', s3FileInfo._id, serviceOptions);
    }
    const fsFileInfo = await this.findFilesystemFileByName(filename);
    if (fsFileInfo) {
      return this.openStoreStream('filesystem', fsFileInfo._id, serviceOptions);
    }
    const gridFsInfo = await GridFSHelper.findFileByName(this.files, filename);
    if (!gridFsInfo) {
      // Unchanged answer for an unknown name: GridFS is the terminal store and reports the miss
      // itself, asynchronously on the stream, which the controller turns into a 404.
      return this.guardDownloadStream(GridFSHelper.openDownloadStreamByName(this.files, filename), serviceOptions);
    }
    return this.openStoreStream('gridfs', gridFsInfo._id, serviceOptions);
  }

  /**
   * Get file buffer (for small files) via file ID
   */
  async getBuffer(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<Buffer> {
    if (this.isMalformedFileId(id)) {
      return null;
    }
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return null;
    }
    if (await this.findS3FileById(id)) {
      return S3FileHelper.getBuffer(this.options.s3Service, id);
    }
    if (await this.findFilesystemFileById(id)) {
      return FilesystemFileHelper.getBuffer(this.filesystemDir, id);
    }
    return await GridFSHelper.readFileToBuffer(this.files, { _id: getObjectIds(id) });
  }

  /**
   * Get file buffer (for small files) via filename
   */
  async getBufferByName(filename: string, serviceOptions?: FileServiceOptions): Promise<Buffer> {
    if (!(await this.checkRights(filename, { ...serviceOptions, checkInputType: 'filename' }))) {
      return null;
    }
    const s3FileInfo = await this.findS3FileByName(filename);
    if (s3FileInfo) {
      return S3FileHelper.getBuffer(this.options.s3Service, s3FileInfo._id);
    }
    const fsFileInfo = await this.findFilesystemFileByName(filename);
    if (fsFileInfo) {
      return FilesystemFileHelper.getBuffer(this.filesystemDir, fsFileInfo._id);
    }
    // By id, for the same reason as getFileStreamByName(): reading by NAME here would pick the
    // newest revision while checkRights() was asked about whichever document findFileByName()
    // answered.
    const gridFsInfo = await GridFSHelper.findFileByName(this.files, filename);
    if (!gridFsInfo) {
      return await GridFSHelper.readFileToBuffer(this.files, { filename });
    }
    return await GridFSHelper.readFileToBuffer(this.files, { _id: gridFsInfo._id });
  }

  /**
   * Delete file
   *
   * An unknown id answers `NotFoundException`, exactly as {@link deleteFileByName}
   * does for an unknown filename. It used to fall through to GridFS and surface
   * the driver's own `MongoRuntimeError: File not found for id …` — a **500** for
   * the very condition its by-name sibling reported as a clean **404**, under all
   * three storage drivers.
   *
   * A REFUSAL still answers `null` rather than throwing, which is the module-wide
   * contract: a refusal must be indistinguishable from a file that is not there.
   * Reaching the lookup below means `checkRights()` already said yes for this
   * exact input, so a `null` here is genuinely a missing file.
   */
  async deleteFile(id: string | Types.ObjectId, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    if (this.isMalformedFileId(id)) {
      throw new NotFoundException(`File not found with id ${id}`);
    }
    if (!(await this.checkRights(id, { ...serviceOptions, checkInputType: 'id' }))) {
      return null;
    }
    const objectId = getObjectIds(id);
    const fileInfo = await this.getFileInfo(objectId, serviceOptions);
    if (!fileInfo) {
      throw new NotFoundException(`File not found with id ${getStringIds(objectId)}`);
    }
    // Every store that holds the id loses it (12.15.1). Every read consults every store, so a copy left
    // in another one — the GridFS source of importGridFsFilesToS3() before `removeSource`, a file copied
    // by hand — made the deleted file readable again through that copy.
    if (await this.findS3FileById(objectId)) {
      await S3FileHelper.deleteFile(this.options.s3Service, this.s3Files, objectId);
    }
    if (await this.findFilesystemFileById(objectId)) {
      await FilesystemFileHelper.deleteFile(this.filesystemDir, this.filesystemFiles, objectId);
    }
    if (await GridFSHelper.findFileById(this.files, objectId)) {
      await GridFSHelper.deleteFile(this.files, objectId);
    }
    return fileInfo;
  }

  /**
   * Move GridFS files into S3 storage under their EXISTING ids, for a migration of a project that
   * switches `file.storage` to S3 (12.13.0).
   *
   * Every file keeps its id, filename, content type, upload date and `metadata` (owner, `tenantId`),
   * so links, `{{fileUrl:<id>}}` placeholders and references in other records keep working. Runs
   * per file through {@link S3FileHelper.importFile}: idempotent (a file already in S3 is skipped and
   * not read again), and a failure of one file is reported, not thrown, so one run moves everything
   * it can.
   *
   * `removeSource: true` deletes the GridFS copy once its S3 copy is verified, also for a file an
   * earlier run already imported. Run once without `removeSource` to check the result, then again with
   * it. Between the two runs every file exists twice: reads find the S3 copy first, and since 12.15.1
   * {@link deleteFile} removes the id from every store (before, it removed only the copy it found first,
   * so a deleted file stayed readable through its GridFS copy).
   *
   * A system operation: no rights check, no request context. Call it from a migration or a script,
   * never from a route.
   *
   * @param options.filter a GridFS `files` filter, e.g. `{ 'metadata.tenantId': tenantId }`
   * @since 12.13.0
   */
  async importGridFsFilesToS3(options: { filter?: Record<string, any>; removeSource?: boolean } = {}): Promise<{
    failed: { error: string; id: string }[];
    imported: number;
    removed: number;
    skipped: number;
  }> {
    if (!this.files) {
      throw new Error('importGridFsFilesToS3 needs GridFS, i.e. a MongoDB connection');
    }
    const s3Service = this.options?.s3Service;
    if (!s3Service?.enabled) {
      throw new Error('importGridFsFilesToS3 needs a configured s3 (CoreS3Service is not enabled)');
    }

    const result = { failed: [] as { error: string; id: string }[], imported: 0, removed: 0, skipped: 0 };
    const cursor = this.files.find(options.filter ?? {}, { sort: { _id: 1 } });
    for await (const doc of cursor) {
      const id = getStringIds(doc._id);
      try {
        const { imported } = await S3FileHelper.importFile(s3Service, this.s3Files, {
          _id: id,
          body: () => GridFSHelper.openDownloadStream(this.files, doc._id),
          contentLength: doc.length,
          contentType: (doc as any).contentType ?? doc.metadata?.contentType,
          filename: doc.filename,
          metadata: doc.metadata,
          uploadDate: doc.uploadDate,
        });
        if (imported) {
          result.imported++;
        } else {
          result.skipped++;
        }
        if (options.removeSource) {
          // Only once the bytes are verifiably in S3 — for a skipped file that is not proven by the
          // metadata alone, somebody may have removed the object since.
          if (!(await s3Service.statObject(id))) {
            throw new Error('S3 metadata exists but the object is missing; GridFS copy kept');
          }
          await this.files.delete(doc._id);
          result.removed++;
        }
      } catch (error) {
        result.failed.push({ error: error instanceof Error ? error.message : String(error), id });
      }
    }
    return result;
  }

  /**
   * Delete file reference of avatar
   */
  async deleteFileByName(filename: string, serviceOptions?: FileServiceOptions): Promise<CoreFileInfo> {
    if (!(await this.checkRights(filename, { ...serviceOptions, checkInputType: 'filename' }))) {
      return null;
    }
    // Forward the caller's context, exactly as deleteFile() does for getFileInfo().
    // Without it this method authorizes the caller and then re-resolves the file with
    // an EMPTY context, so an overridden checkRights() is asked two different
    // questions about one request. For an ownership rule that means the lookup denies
    // — and the caller gets `File not found` for a file that exists and that they were
    // just authorized for, which reads as a missing file rather than a refused one.
    const fileInfo = await this.getFileInfoByName(filename, serviceOptions);
    if (!fileInfo) {
      throw new NotFoundException(`File not found with filename ${filename}`);
    }
    return await this.deleteFile(fileInfo.id, serviceOptions);
  }

  // ===================================================================================================================
  //  Helper methods
  // ===================================================================================================================

  /**
   * Find the S3 metadata of a file by ID (null when S3 is not usable, or the file is in another store)
   *
   * Gated on whether S3 is USABLE, not on whether it is the active write driver.
   * Gating on the driver made the documented "reads consult every store, so
   * switching is forward-only" promise true only in one direction: adopting S3
   * kept GridFS readable, but switching back to `gridfs`/`filesystem` turned
   * every S3-stored file into a 404. The metadata lookup is a cheap indexed
   * `findOne`; the driver only decides where new bytes GO.
   */
  protected async findS3FileById(id: string | Types.ObjectId): Promise<null | S3FileInfo> {
    if (!this.isStorageAvailable('s3')) {
      return null;
    }
    return S3FileHelper.findFileById(this.s3Files, getObjectIds(id));
  }

  /**
   * Find the S3 metadata of a file by filename (null when S3 is not usable, or the file is in another store)
   *
   * See {@link findS3FileById} for why this is gated on availability, not on the
   * active driver.
   */
  protected async findS3FileByName(filename: string): Promise<null | S3FileInfo> {
    if (!this.isStorageAvailable('s3')) {
      return null;
    }
    return S3FileHelper.findFileByName(this.s3Files, filename);
  }

  /**
   * Read a file's raw document, bypassing `prepareOutput`.
   *
   * `getFileInfo()` runs the result through `prepareOutput` → `check()`, which
   * strips fields the current user may not see — including `metadata`. That is
   * correct for a response, and useless for an authorization decision, which
   * has to look at the very field being protected.
   *
   * So this is the read side of a per-file rule: use it inside an overridden
   * `checkRights()`, never to build a response.
   *
   * Checks S3 metadata first, then the filesystem store, then GridFS — the same
   * three stores in the same order as `getFileInfo()`, so a rule written against
   * this sees the same file the download would serve. Getting that order wrong
   * would make an owner check pass on a stale GridFS document while the bytes
   * come from S3; omitting a store would make it decide on a file that is not
   * the one being served at all (see {@link getRawFileInfoByName}).
   *
   * @param id file id
   * @returns the raw document, or null when no file has that id
   */
  protected async getRawFileInfo(id: string | Types.ObjectId): Promise<null | Record<string, any>> {
    if (this.isMalformedFileId(id)) {
      return null;
    }
    const fileInfo =
      (await this.findS3FileById(id)) ||
      (await this.findFilesystemFileById(id)) ||
      (await GridFSHelper.findFileById(this.files, getObjectIds(id)));
    return (fileInfo as unknown as Record<string, any>) || null;
  }

  /**
   * Read a file's raw document by filename, bypassing `prepareOutput`.
   *
   * Companion to {@link getRawFileInfo} for the `checkInputType: 'filename'`
   * branch of `checkRights()`. Note that the filename route resolves the FIRST
   * match, so a rule built on this is only as strong as filename uniqueness in
   * your project — prefer authorizing by id where you can.
   */
  protected async getRawFileInfoByName(filename: string): Promise<null | Record<string, any>> {
    // Same three stores, in the same order, as getRawFileInfo() and
    // getFileInfoByName(). Skipping the filesystem store here made a by-name
    // ownership rule see a DIFFERENT file set than the download serves: under
    // `file.storage: 'filesystem'` it returned null for a file the route then
    // happily streamed. That fails closed for the documented `!!raw && …` shape
    // and OPEN for the equally natural `if (!raw) return true`.
    const fileInfo =
      (await this.findS3FileByName(filename)) ||
      (await this.findFilesystemFileByName(filename)) ||
      (await GridFSHelper.findFileByName(this.files, filename));
    return (fileInfo as unknown as Record<string, any>) || null;
  }

  /**
   * Check rights before processing file handling
   * Can throw an exception if the rights do not fit
   *
   * Returning `false` makes the caller answer as if the file did not exist
   * (`404`), so a refusal never confirms that an id is real.
   *
   * The role decorators on the controller and resolver are the COARSE filter —
   * they decide who may reach the endpoint at all, and are configurable via
   * `file.downloadRoles` / `uploadRoles` / `deleteRoles`. This hook is the fine
   * one: it is the only place that can express "…but only their OWN file".
   *
   * `options.currentUser` is populated by the core controller for both download
   * routes. Metadata to compare against must be written at upload time via
   * `serviceOptions.metadata` and read back with `getRawFileInfo()`.
   *
   * **A missing `currentUser` must DENY.** This is the one part of the rule that
   * is easy to get backwards: "no user in context" is NOT "system-internal call"
   * — it is also exactly what an ANONYMOUS request looks like. The coarse gate
   * turns those away while `downloadRoles` is narrower than `S_EVERYONE`, so an
   * `if (!options.currentUser) return true` shortcut looks harmless — right up to
   * the moment a project widens the gate, at which point it hands every file to
   * everyone and the ownership rule evaporates precisely when it starts to
   * matter. Genuinely internal callers say so with `force: true`, or pass the
   * user they already have; see `src/server/modules/file` and
   * `src/server/modules/user/avatar.controller.ts`.
   *
   * **Cover the `filename` branch too, not just `id`.** An id-only rule is
   * enough while bytes are streamed, because the filename route resolves an id
   * and checks it again — but NOT once `s3.presignedDownloads` is enabled, where
   * the filename route authorizes on the by-name lookup alone and then redirects,
   * and not for `deleteFileByName()`, which authorizes by name only.
   *
   * The example below is the rule `src/server/modules/file/file.service.ts`
   * actually runs — it is compiled, type-checked and exercised end to end by
   * every file-touching e2e spec, plus the dedicated contract test in
   * `tests/file-ownership.e2e-spec.ts`. Prefer reading it there over copying
   * from here.
   *
   * **Cover the `filterArgs` branch, and REFUSE it.** `findFileInfo()` consults this hook ONCE for the
   * whole query, so there is no answer that means "…but only their own files". Returning `true` hands a
   * caller a full inventory of every upload — `CoreFileInfo` carries `filename`, `length`, `uploadDate`
   * and the `id`, and for medical data the filename frequently IS the content. Core exposes no listing
   * endpoint, so this only bites once a project surfaces `findFileInfo()` — which is exactly when
   * nobody re-reads the rule.
   *
   * A per-user listing is expressed by FORCING the constraint server-side:
   *
   * ```typescript
   * this.fileService.findFileInfo(
   *   { filter: { singleFilter: { field: 'metadata.ownerId', operator: ComparisonOperatorEnum.EQ,
   *                               value: String(currentUser.id) } } },
   *   { force: true },
   * );
   * ```
   *
   * Note what that is NOT: it does not inspect the caller's own `filterArgs` to check whether they are
   * already narrowed. `filterArgs` is CLIENT-CONTROLLED, so approving a filter shape means validating
   * attacker input, and any such check is one filter shape away from being wrong. **Override the
   * filter; never approve it.**
   *
   * @example
   * ```typescript
   * protected override async checkRights(
   *   input: any,
   *   options?: FileServiceOptions & { checkInputType: FileInputCheckType },
   * ): Promise<boolean> {
   *   // Writes stay on the coarse gate: an upload has no owner to compare against yet.
   *   if (options?.force || options?.checkInputType === 'file' || options?.checkInputType === 'files') {
   *     return true;
   *   }
   *   // A LISTING cannot be narrowed by a yes/no hook — it is asked once for the whole query, not
   *   // once per row — so refuse the unrestricted one. See the note above.
   *   if (options?.checkInputType === 'filterArgs') {
   *     return false;
   *   }
   *   if (options.currentUser?.hasRole?.([RoleEnum.ADMIN])) {
   *     return true;
   *   }
   *   const raw = options.checkInputType === 'id'
   *     ? await this.getRawFileInfo(input)
   *     : await this.getRawFileInfoByName(input);
   *   // Fails closed without a user: `String(undefined)` cannot equal a real owner id.
   *   // Requiring the owner to be PRESENT is load-bearing too — comparing a missing
   *   // ownerId against a missing user id would compare 'undefined' with 'undefined'.
   *   return !!raw?.metadata?.ownerId && String(raw.metadata.ownerId) === String(options.currentUser?.id);
   * }
   * ```
   */
  /**
   * The metadata a file is written with — the caller's, plus whatever the active preset decides on.
   *
   * A preset that only READ `metadata.ownerId` / `metadata.tenantId` would be a rule about data that
   * does not exist: every file ADMIN-only. That is not hypothetical — it is exactly the shape TUS
   * uploads had before 11.35.0, and the report came back from downstream rather than from a test.
   *
   * Three properties, each of which is a decision:
   *
   * - **Only under a preset that needs it.** With `file.access` unset (or `'public'` /
   *   `'authenticated'`) this returns `serviceOptions.metadata` untouched, so no existing project's
   *   documents grow a field.
   * - **Never overrides what the caller supplied.** A project that records ownership itself — or
   *   deliberately attributes a file to someone else, as an admin provisioning flow does — keeps
   *   winning. `TUS_OWNER_METADATA_KEY` is the opposite case and overwrites on purpose, because there
   *   the value arrives from the CLIENT.
   * - **Stamps nothing it cannot know.** An anonymous upload gets no owner, which leaves the file
   *   ADMIN-only rather than owned by `undefined`.
   *
   * `protected` so a project can add its own dimension (a project id, a case number) by overriding and
   * calling `super`.
   */
  protected accessMetadata(serviceOptions?: FileServiceOptions): Record<string, any> | undefined {
    const preset = resolveFileAccessPreset(ConfigService.configFastButReadOnly?.file);
    if (preset !== 'owner' && preset !== 'tenant') {
      return serviceOptions?.metadata;
    }

    const stamped: Record<string, any> = { ...serviceOptions?.metadata };
    const ownerId = serviceOptions?.currentUser?.id;
    if (stamped.ownerId === undefined && ownerId !== undefined && ownerId !== null && ownerId !== '') {
      stamped.ownerId = String(ownerId);
    }
    if (preset === 'tenant') {
      // The VALIDATED tenant, same source the read decision uses.
      const tenantId = RequestContext.get()?.tenantId;
      if (stamped.tenantId === undefined && tenantId) {
        stamped.tenantId = tenantId;
      }
    }
    return Object.keys(stamped).length ? stamped : undefined;
  }

  /**
   * Refuse a write that would store a file WITHOUT a tenant under `file.access: 'tenant'` (12.15.1).
   *
   * That preset lets nobody but an administrator read a file without `metadata.tenantId`, so such a write
   * by a signed-in member stored an upload that answered 404 for good, and nothing told the uploader. The
   * framework routes resolve the tenant from the header, the selection cookie or the only membership
   * (`@ResolveTenantSelection()`); any other route only from the header. A member without a resolved tenant
   * gets 403 `TENANT_REQUIRED` instead ({@link writeNeedsTenant}).
   *
   * Exempt: an administrator under `multiTenancy.adminBypass` and an anonymous caller (both files stay
   * readable by administrators, as before), `force` (a system write says so), work outside a request (a
   * cron job, a migration, a seed — no `RequestContext.fromRequest`), and a caller that names the tenant
   * itself in `serviceOptions.metadata.tenantId`. Only while multi-tenancy is active.
   */
  protected assertWriteTenant(metadata: Record<string, any> | undefined, serviceOptions?: FileServiceOptions): void {
    const config = ConfigService.configFastButReadOnly;
    const multiTenancy = config?.multiTenancy;
    if (serviceOptions?.force || metadata?.tenantId || !RequestContext.get()?.fromRequest) {
      return;
    }
    const needsTenant = writeNeedsTenant({
      adminBypass: multiTenancy?.adminBypass,
      multiTenancy: !!multiTenancy && multiTenancy.enabled !== false,
      preset: resolveFileAccessPreset(config?.file),
      user: serviceOptions?.currentUser ?? RequestContext.getCurrentUser(),
    });
    if (needsTenant) {
      throw new ForbiddenException(ErrorCode.TENANT_REQUIRED);
    }
  }

  protected checkRights(
    input: any,
    options?: FileServiceOptions & { checkInputType: FileInputCheckType },
  ): MaybePromise<boolean> {
    // `MaybePromise<boolean>`, NOT `Promise<boolean>`, and not `async`. Narrowing the declared return
    // type would break every consumer whose override returns a plain `boolean` — which the old
    // signature explicitly invited — and TypeScript rejects that at the OVERRIDE, in their code, with
    // an error that points at their file rather than at this change. `async` forces `Promise<T>`, so
    // the async work lives in a separate method instead.
    return this.resolveAccessPreset(input, options);
  }

  /**
   * The async half of {@link checkRights}, split out only so the public seam can keep its
   * `MaybePromise<boolean>` signature (see there).
   */
  private async resolveAccessPreset(
    input: any,
    options?: FileServiceOptions & { checkInputType: FileInputCheckType },
  ): Promise<boolean> {
    const preset = resolveFileAccessPreset(ConfigService.configFastButReadOnly?.file);

    // `'custom'` is the default and returns true for every input — byte-for-byte the pre-11.35.0
    // behaviour, including the absence of any lookup. An existing project sees no change at all.
    if (preset === 'custom') {
      return true;
    }

    // The lookup is skipped where the decision cannot use it: a forced (system) call, a write, a
    // listing, and the two blanket presets. So enabling a preset never adds a query to a path that
    // does not read a document — which matters most for `force: true`, the idiom internal callers use
    // on hot paths precisely because they have already been decided about.
    const raw =
      !options?.force && fileAccessNeedsRawDocument(preset, options?.checkInputType)
        ? options?.checkInputType === 'id'
          ? await this.getRawFileInfo(input)
          : await this.getRawFileInfoByName(input)
        : undefined;

    const multiTenancy = ConfigService.configFastButReadOnly?.multiTenancy;
    return decideFileAccess({
      // Only while multi-tenancy is active: without it there is no tenant authority to withhold.
      adminBypass: multiTenancy && multiTenancy.enabled !== false ? multiTenancy.adminBypass : undefined,
      checkInputType: options?.checkInputType,
      currentUser: options?.currentUser,
      force: options?.force,
      preset,
      raw,
      // The VALIDATED tenant, from the same source `mongooseTenantPlugin` filters by — never a raw
      // header, and never `serviceOptions`, so a file decision and a database decision cannot
      // disagree about which tenant the request is in.
      tenantId: RequestContext.get()?.tenantId,
    });
  }

  /**
   * Prepare output before return - single file
   * Accepts both GridFSFileInfo (from GridFS operations) and CoreFileInfo
   * They are structurally compatible (duck typing), so we use type assertion
   */
  protected async prepareOutput(fileInfo: CoreFileInfo, options?: FileServiceOptions): Promise<CoreFileInfo>;
  protected async prepareOutput(fileInfo: null, options?: FileServiceOptions): Promise<null>;
  protected async prepareOutput(fileInfo: CoreFileInfo[], options?: FileServiceOptions): Promise<CoreFileInfo[]>;
  protected async prepareOutput(
    fileInfo: CoreFileInfo | CoreFileInfo[] | null,
    options?: FileServiceOptions,
  ): Promise<CoreFileInfo | CoreFileInfo[] | null> {
    if (!fileInfo) {
      return fileInfo;
    }
    this.setId(fileInfo);
    const prepared = await prepareOutput(fileInfo, { targetModel: CoreFileInfo });
    return check(prepared, options?.currentUser, { roles: options?.roles });
  }

  /**
   * Set file info ID via _id
   */
  protected setId(fileInfo: CoreFileInfo | CoreFileInfo[]) {
    if (Array.isArray(fileInfo)) {
      fileInfo.forEach((item) => {
        if (typeof item === 'object') {
          item.id = getStringIds(item._id);
        }
      });
    } else if (typeof fileInfo === 'object') {
      fileInfo.id = getStringIds(fileInfo._id);
    }
    return fileInfo;
  }
}
