import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilesystemFileHelper } from '../../src/core/modules/file/filesystem-file.helper';
import { CoreTusService } from '../../src/core/modules/tus/core-tus.service';

const collection: any = {
  createIndex: async () => 'filename_1',
  insertOne: async () => ({ acknowledged: true }),
};

/**
 * @regression   12.25.2 — A finished upload removed while it was being stored ended the process (nobody listened to the
 *   error of the staged file yet), a store that refused the file left the staged file open, and a `filetype` with a
 *   control character made S3 refuse every attempt.
 * @seen-failing Remove the error listener in `onUploadComplete()`, the `readStream.destroy()` or the check of `filetype`
 *   in src/core/modules/tus/core-tus.service.ts, or the listener or `destroy()` in `writeFile()` of
 *   src/core/modules/file/filesystem-file.helper.ts — registered as mutations `tus-staged-read-error-unhandled`,
 *   `tus-staged-stream-left-open`, `tus-filetype-not-a-header-value`, `filesystem-write-body-error-unhandled` and
 *   `filesystem-write-body-left-open` in tests/regression-mutations.json.
 */
describe('a finished upload on its way into the file store', () => {
  let dir: string;
  let putObject: ReturnType<typeof vi.fn>;
  let service: any;
  let staged: Readable | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tus-staged-stream-'));
    staged = undefined;
    putObject = vi.fn(async (_key: string, body: Readable) => {
      for await (const _chunk of body) {
        // read to the end, as S3 does
      }
    });

    class S3TusService extends CoreTusService {
      protected override get fileStorageDriver(): string {
        return 's3';
      }

      protected override async readStagedUpload(uploadId: string): Promise<null | Readable> {
        staged = (await super.readStagedUpload(uploadId)) ?? undefined;
        return staged ?? null;
      }
    }
    service = new S3TusService({ db: { collection: () => collection } } as never, {
      s3Service: { enabled: true, putObject, statObject: async () => ({ length: 3 }) } as never,
    });
    service.configure({ uploadDir: dir });
    vi.spyOn(service.logger, 'error').mockImplementation(() => undefined);
    writeFileSync(join(dir, 'upload-1'), 'abc');
  });

  afterEach(() => {
    rmSync(dir, { force: true, recursive: true });
  });

  const upload = (filetype = 'text/plain') => ({
    id: 'upload-1',
    metadata: { filename: 'a.txt', filetype },
    offset: 3,
    size: 3,
  });

  it('reports a staged file that vanishes before the store reads it, instead of ending the process', async () => {
    let heard: boolean | undefined;
    putObject.mockImplementation(async (_key: string, body: Readable) => {
      heard = body.listenerCount('error') > 0;
      // Keeps this test alive without the fix, so that it fails instead of taking the run with it.
      body.on('error', () => undefined);
      body.destroy(new Error('ENOENT'));
      for await (const _chunk of body) {
        // never reached
      }
    });

    await expect(service.onUploadComplete(upload())).rejects.toThrow('ENOENT');
    expect(heard).toBe(true);
  });

  it('closes the staged file when the store refuses it', async () => {
    putObject.mockRejectedValue(new Error('refused'));

    await expect(service.onUploadComplete(upload())).rejects.toThrow('refused');

    expect(staged?.destroyed).toBe(true);
  });

  it.each([
    ['text/plain', 'text/plain'],
    ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'],
    ['text/pl\u0001ain', 'application/octet-stream'],
    ['text/plain\r\nX-Evil: 1', 'application/octet-stream'],
    ['text/plain🎉', 'application/octet-stream'],
    ['', 'application/octet-stream'],
  ])('stores an upload of type %j as %s', async (filetype, stored) => {
    await service.onUploadComplete(upload(filetype));

    expect(putObject.mock.calls[0][2]).toBe(stored);
  });

  describe('FilesystemFileHelper.writeFile()', () => {
    it('rejects when the source fails before it is read, instead of ending the process', async () => {
      const body = new Readable({ read: () => undefined });
      const written = FilesystemFileHelper.writeFile(join(dir, 'files'), collection, { body, filename: 'a.txt' });

      expect(() => body.emit('error', new Error('ENOENT'))).not.toThrow();
      body.destroy(new Error('ENOENT'));

      await expect(written).rejects.toThrow('ENOENT');
    });

    it('closes the source when the directory cannot be created', async () => {
      writeFileSync(join(dir, 'occupied'), '');
      const body = Readable.from(['abc']);

      await expect(
        FilesystemFileHelper.writeFile(join(dir, 'occupied'), collection, { body, filename: 'a.txt' }),
      ).rejects.toThrow();

      expect(body.destroyed).toBe(true);
    });
  });
});
