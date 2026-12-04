/**
 * Importing files into S3 storage under the ids they already have (12.13.0).
 *
 * A project moving from GridFS to S3 has links, `{{fileUrl:<id>}}` placeholders and references in
 * other records that name the file id. `S3FileHelper.importFile()` keeps the id, the metadata
 * (`tenantId` included) and the upload date, and runs again without doing anything twice;
 * `CoreFileService.importGridFsFilesToS3()` drives it over a GridFS bucket.
 */
import { Readable } from 'stream';
import { describe, expect, it, vi } from 'vitest';

import { CoreS3Service } from '../../src/core/common/services/core-s3.service';
import { CoreFileService } from '../../src/core/modules/file/core-file.service';
import { S3FileHelper } from '../../src/core/modules/file/s3-file.helper';

const ID = '65a1b2c3d4e5f60718293a4b';

function fakeStore() {
  const objects = new Map<string, number>();
  const docs = new Map<string, Record<string, any>>();
  const putObject = vi.fn(async (key: string, body: unknown, _type?: string, length?: number) => {
    if (body instanceof Readable) {
      let total = 0;
      for await (const chunk of body) {
        total += Buffer.from(chunk).length;
      }
      objects.set(key, total);
    } else {
      objects.set(key, length ?? (body as Buffer).length);
    }
  });
  const s3 = {
    enabled: true,
    putObject,
    statObject: vi.fn(async (key: string) => (objects.has(key) ? { contentLength: objects.get(key) } : null)),
  } as unknown as CoreS3Service;
  const collection = {
    collectionName: 's3-files',
    createIndex: vi.fn(async () => 'filename_1'),
    dbName: 'import-spec',
    findOne: vi.fn(async (query: { _id: any }) => docs.get(String(query._id)) ?? null),
    insertOne: vi.fn(async (doc: Record<string, any>) => {
      docs.set(String(doc._id), doc);
    }),
  } as any;
  return { collection, docs, objects, putObject, s3 };
}

describe('S3FileHelper.importFile', () => {
  /**
   * @regression   12.13.0 (new) — a GridFS → S3 move must keep the id the file already has, or every
   *   link and `{{fileUrl:<id>}}` placeholder pointing at it breaks.
   * @seen-failing Write the import under `newObjectId()` instead of the given id in
   *   S3FileHelper.importFile() in src/core/modules/file/s3-file.helper.ts — registered as mutation
   *   `s3-import-mints-new-id` in tests/regression-mutations.json.
   */
  it('stores the bytes and the metadata under the given id, with metadata and upload date unchanged', async () => {
    const store = fakeStore();
    const uploadDate = new Date('2024-05-01T10:00:00Z');
    const { fileInfo, imported } = await S3FileHelper.importFile(store.s3, store.collection, {
      _id: ID,
      body: () => Readable.from([Buffer.from('hello '), Buffer.from('world')]),
      contentLength: 11,
      contentType: 'text/plain',
      filename: 'a.txt',
      metadata: { ownerId: 'u1', tenantId: 't1' },
      uploadDate,
    });
    expect(imported).toBe(true);
    expect(store.putObject.mock.calls[0][0]).toBe(ID);
    expect(String(fileInfo._id)).toBe(ID);
    expect(fileInfo).toMatchObject({
      contentType: 'text/plain',
      filename: 'a.txt',
      length: 11,
      metadata: { ownerId: 'u1', tenantId: 't1' },
      storage: 's3',
      uploadDate,
    });
    expect(store.docs.has(ID)).toBe(true);
  });

  /**
   * @regression   12.13.0 (new) — an interrupted migration runs again: a file already imported must be
   *   skipped without opening its source a second time.
   * @seen-failing Drop the existing-metadata check in S3FileHelper.importFile() in
   *   src/core/modules/file/s3-file.helper.ts — registered as mutation `s3-import-not-idempotent` in
   *   tests/regression-mutations.json.
   */
  it('is idempotent: an existing file is skipped and its source never opened', async () => {
    const store = fakeStore();
    const body = vi.fn(() => Readable.from([Buffer.from('x')]));
    await S3FileHelper.importFile(store.s3, store.collection, { _id: ID, body, filename: 'a.txt' });
    const second = await S3FileHelper.importFile(store.s3, store.collection, { _id: ID, body, filename: 'a.txt' });
    expect(second.imported).toBe(false);
    expect(body).toHaveBeenCalledTimes(1);
    expect(store.putObject).toHaveBeenCalledTimes(1);
    expect(store.collection.insertOne).toHaveBeenCalledTimes(1);

    // A stream opened in advance is closed instead of left holding its source.
    const opened = Readable.from([Buffer.from('y')]);
    await S3FileHelper.importFile(store.s3, store.collection, { _id: ID, body: opened, filename: 'a.txt' });
    expect(opened.destroyed).toBe(true);
  });

  it('refuses an id that is not 24 hex characters, and a disabled S3', async () => {
    const store = fakeStore();
    await expect(
      S3FileHelper.importFile(store.s3, store.collection, {
        _id: 'not-an-id',
        buffer: Buffer.from('x'),
        filename: 'a',
      }),
    ).rejects.toThrow(/24-hex/);
    await expect(
      S3FileHelper.importFile({ enabled: false } as any, store.collection, {
        _id: ID,
        buffer: Buffer.from('x'),
        filename: 'a',
      }),
    ).rejects.toThrow(/s3/);
    expect(store.putObject).not.toHaveBeenCalled();
  });
});

describe('CoreFileService.importGridFsFilesToS3', () => {
  class ImportingFileService extends CoreFileService {
    constructor(bucket: any, store: ReturnType<typeof fakeStore>) {
      super({ db: { collection: () => ({}) } } as any, 'fs', { s3Service: store.s3 });
      (this as any).files = bucket;
      Object.defineProperty(this, 's3Files', { get: () => store.collection });
    }
  }

  function fakeBucket(files: Array<Record<string, any>>) {
    const deleted: string[] = [];
    return {
      deleted,
      bucket: {
        delete: vi.fn(async (id: any) => {
          deleted.push(String(id));
        }),
        find: () => ({
          async *[Symbol.asyncIterator]() {
            yield* files;
          },
        }),
        openDownloadStream: vi.fn((id: any) => {
          if (String(id) === 'deadbeefdeadbeefdeadbeef') {
            throw new Error('chunk missing');
          }
          return Readable.from([Buffer.from('bytes')]);
        }),
      },
    };
  }

  it('moves every file, reports failures per file, and removes the source only after a verified copy', async () => {
    const store = fakeStore();
    const broken = 'deadbeefdeadbeefdeadbeef';
    const files = [
      {
        _id: ID,
        filename: 'a.txt',
        length: 5,
        metadata: { contentType: 'text/plain', tenantId: 't1' },
        uploadDate: new Date(),
      },
      { _id: broken, filename: 'b.txt', length: 5, metadata: {}, uploadDate: new Date() },
    ];
    const { bucket, deleted } = fakeBucket(files);
    const service = new ImportingFileService(bucket, store);

    const first = await service.importGridFsFilesToS3();
    expect(first).toMatchObject({ imported: 1, removed: 0, skipped: 0 });
    expect(first.failed).toEqual([{ error: 'chunk missing', id: broken }]);
    expect(store.docs.get(ID)).toMatchObject({ contentType: 'text/plain', metadata: { tenantId: 't1' } });
    expect(deleted).toEqual([]);

    const second = await service.importGridFsFilesToS3({ removeSource: true });
    expect(second).toMatchObject({ imported: 0, removed: 1, skipped: 1 });
    expect(deleted).toEqual([ID]);
  });

  it('keeps the GridFS copy when the S3 object of an imported file is gone', async () => {
    const store = fakeStore();
    store.docs.set(ID, { _id: ID, filename: 'a.txt' });
    const { bucket, deleted } = fakeBucket([{ _id: ID, filename: 'a.txt', length: 5, metadata: {} }]);
    const result = await new ImportingFileService(bucket, store).importGridFsFilesToS3({ removeSource: true });
    expect(result.removed).toBe(0);
    expect(result.failed[0].error).toMatch(/object is missing/);
    expect(deleted).toEqual([]);
  });
});
