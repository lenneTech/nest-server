/**
 * A file whose metadata exists in S3's metadata collection while the object itself is gone (deleted in the bucket,
 * a failed import, a lifecycle rule). `resolveFile()` finds the metadata without asking S3, so the download routes
 * reached `getObject()`, whose `NoSuchKey` left before any stream existed: every route answered 500 (DEV-4518, found
 * in a load test against RustFS). A missing file on disk already answered 404 through the stream. GridFS without any
 * chunk did not: the driver ends such a stream without an error, so the route sent 200 with `Content-Length` and an
 * empty body, and the client saw a reset connection. Since 12.15.3 both answer like an unknown file and log the data
 * defect as an ERROR.
 *
 * The route contract across all drivers is the parity case `http.missingBytesAnswer404`
 * (tests/file-storage-http-parity.e2e-spec.ts); this spec pins the service seam without infrastructure.
 */
import { NotFoundException } from '@nestjs/common';
import { Readable } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GridFSHelper } from '../../src/core/common/helpers/gridfs.helper';

import { CoreS3Service } from '../../src/core/common/services/core-s3.service';
import { ErrorCode } from '../../src/core/modules/error-code/error-codes';
import { CoreFileService } from '../../src/core/modules/file/core-file.service';
import { S3FileHelper } from '../../src/core/modules/file/s3-file.helper';

import type { ConfigService } from '../../src/core/common/services/config.service';

const FILE_ID = '0123456789abcdef01234567';

/** A real CoreS3Service whose SDK client answers every request with `answer()` */
function s3Service(answer: () => Promise<unknown>): CoreS3Service {
  const configService = {
    getFastButReadOnly: (key: string, fallback?: unknown) => (key === 's3' ? { bucket: 'files' } : fallback),
  } as unknown as ConfigService;
  const service = new CoreS3Service(configService);
  Object.assign(service, {
    client: { send: answer },
    sdk: {
      GetObjectCommand: class {
        constructor(readonly input: unknown) {}
      },
    },
  });
  return service;
}

/** A real CoreFileService on top of it, with the rights check granted and its logger recorded */
function fileService(service: CoreS3Service) {
  const errors: string[] = [];
  const instance = Object.create(CoreFileService.prototype, {
    checkRights: { value: async () => true },
    logger: { value: { error: vi.fn((message: string) => errors.push(message)) } },
    options: { value: { s3Service: service } },
  }) as CoreFileService;
  return { errors, instance };
}

/** What the AWS SDK v3 rejects with for an object that does not exist */
function sdkError(name: string, httpStatusCode: number): Error {
  return Object.assign(new Error(`${name}: The specified key does not exist.`), {
    $metadata: { httpStatusCode },
    name,
  });
}

describe('a file whose S3 object is missing (DEV-4518)', () => {
  /**
   * @regression   12.15.3 (DEV-4518) — `getObject()` rejected with the SDK's NoSuchKey before any stream existed,
   *   `openDownloadStream()` passed it on, and the download routes answered 500 for a file whose metadata outlived its
   *   object. A missing file on disk answered 404 through the stream.
   * @seen-failing Rethrow every error in the S3 branch of CoreFileService.openStoreStream()
   *   (src/core/modules/file/core-file.service.ts) — registered as mutation `missing-s3-object-not-detected` in
   *   tests/regression-mutations.json.
   */
  it('answers NotFoundException(FILE_NOT_FOUND) and logs the data defect as an ERROR', async () => {
    for (const [name, status] of [
      ['NoSuchKey', 404],
      ['NotFound', 404],
      ['UnknownError', 404],
    ] as const) {
      const { errors, instance } = fileService(s3Service(async () => Promise.reject(sdkError(name, status))));
      const opened = instance.getFileStream(FILE_ID, undefined, 's3');

      await expect(opened, name).rejects.toBeInstanceOf(NotFoundException);
      await expect(instance.getFileStream(FILE_ID, undefined, 's3'), name).rejects.toThrow(ErrorCode.FILE_NOT_FOUND);
      expect(errors[0], name).toContain(FILE_ID);
      expect(errors[0], name).toContain('no object in S3');
    }
  });

  it('passes every other S3 error on unchanged', async () => {
    const accessDenied = sdkError('AccessDenied', 403);
    const aborted = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    for (const error of [accessDenied, aborted]) {
      const { errors, instance } = fileService(s3Service(async () => Promise.reject(error)));

      await expect(instance.getFileStream(FILE_ID, undefined, 's3')).rejects.toBe(error);
      expect(errors).toEqual([]);
    }
  });

  it('still streams an object that exists', async () => {
    const { errors, instance } = fileService(
      s3Service(async () => ({ Body: Readable.from([Buffer.from('bytes')]), ContentLength: 5 })),
    );
    const stream = await instance.getFileStream(FILE_ID, undefined, 's3');

    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString()).toBe('bytes');
    expect(errors).toEqual([]);
  });

  it('recognises a missing object by name or HTTP status, never by the SDK v2 `code`', () => {
    expect(S3FileHelper.isMissingObjectError(sdkError('NoSuchKey', 404))).toBe(true);
    expect(S3FileHelper.isMissingObjectError({ Code: 'NoSuchKey' })).toBe(true);
    expect(S3FileHelper.isMissingObjectError({ $metadata: { httpStatusCode: 404 }, name: 'Whatever' })).toBe(true);
    expect(S3FileHelper.isMissingObjectError({ code: 'NoSuchKey' })).toBe(false);
    expect(S3FileHelper.isMissingObjectError(sdkError('InvalidRange', 416))).toBe(false);
    expect(S3FileHelper.isMissingObjectError(undefined)).toBe(false);
  });
});

describe('a GridFS file whose chunks are missing (DEV-4518)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A stand-in for the driver's GridFSBucketReadStream: announces the files document, then delivers `chunks` */
  function gridStream(length: number, chunks: string[]): Readable {
    const stream = new Readable({ read() {} });
    setImmediate(() => {
      stream.emit('file', { length });
      for (const chunk of chunks) {
        stream.push(Buffer.from(chunk));
      }
      stream.push(null);
    });
    return stream;
  }

  function gridFsService(stream: Readable): CoreFileService {
    vi.spyOn(GridFSHelper, 'openDownloadStream').mockReturnValue(stream as never);
    return Object.create(CoreFileService.prototype, {
      checkRights: { value: async () => true },
      files: { value: {} },
      options: { value: {} },
    }) as CoreFileService;
  }

  async function read(stream: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString();
  }

  /**
   * @regression   12.15.3 (DEV-4518) — the MongoDB driver raises ChunkIsMissing only for a chunk out of order; a file
   *   document without any chunk ends its stream silently. The download route had already set Content-Length, so it
   *   answered 200 with an empty body and the client saw a reset connection instead of a 404.
   * @seen-failing Never fail the stream in CoreFileService.completeGridFsStream()
   *   (src/core/modules/file/core-file.service.ts) — registered as mutation `gridfs-missing-chunks-end-silently` in
   *   tests/regression-mutations.json.
   */
  it('fails the stream when the bytes end before the length of the files document', async () => {
    for (const chunks of [[], ['first part only']]) {
      const service = gridFsService(gridStream(31, chunks));
      const stream = await service.getFileStream(FILE_ID, undefined, 'gridfs');

      await expect(read(stream), JSON.stringify(chunks)).rejects.toMatchObject({ name: 'GridFSChunksMissing' });
    }
  });

  it('delivers a complete file and a complete range unchanged', async () => {
    const whole = gridFsService(gridStream(11, ['hello', ' world']));
    expect(await read(await whole.getFileStream(FILE_ID, undefined, 'gridfs'))).toBe('hello world');

    // A range is checked against what it can hold: bytes 6..40 of an 11-byte file are 5 bytes
    const ranged = gridFsService(gridStream(11, ['world']));
    expect(await read(await ranged.getFileStream(FILE_ID, { range: { end: 40, start: 6 } }, 'gridfs'))).toBe('world');

    const empty = gridFsService(gridStream(0, []));
    expect(await read(await empty.getFileStream(FILE_ID, undefined, 'gridfs'))).toBe('');
  });
});
