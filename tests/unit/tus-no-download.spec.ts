import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CoreTusService } from '../../src/core/modules/tus/core-tus.service';

/**
 * @regression   12.25.2 — @tus/server serves a finished upload that is still in staging. Up to 2.4.18 a file name
 *   with a control character leaves the opened file behind with every request, and ends the process when the
 *   upload is removed in between (GHSA-8rxj-vgc8-f396).
 * @seen-failing Ignore the answer of `refuseDownload()` in src/core/modules/tus/core-tus.service.ts — registered as
 *   mutation `tus-serves-staged-upload` in tests/regression-mutations.json.
 */
describe('tus routes serve no stored file', () => {
  const TUS = { 'Tus-Resumable': '1.0.0' };
  let base: string;
  let dir: string;
  let http: HttpServer;
  let read: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tus-no-download-'));
    // The upload stays in staging, as it does while it is being stored or after that failed.
    class StagingTusService extends CoreTusService {
      protected override async onUploadComplete(): Promise<void> {}
    }
    const service: any = new StagingTusService({} as never);
    service.configure({ path: '/tus' });
    const server = await service.createTusServer(dir);
    read = vi.spyOn(server.datastore, 'read');
    http = createServer((req, res) => {
      server.handle(req, res).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => http.close(resolve));
    rmSync(dir, { force: true, recursive: true });
  });

  async function finishedUpload(name: string): Promise<string> {
    const created = await fetch(`${base}/tus`, {
      headers: {
        ...TUS,
        'Upload-Length': '3',
        'Upload-Metadata': `filename ${Buffer.from(name).toString('base64')}`,
      },
      method: 'POST',
    });
    const url = base + new URL(created.headers.get('location')!, base).pathname;
    const appended = await fetch(url, {
      body: 'abc',
      headers: {
        ...TUS,
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
      },
      method: 'PATCH',
    });
    expect(appended.status).toBe(204);
    return url;
  }

  it.each(['report.txt', 'a\u0001b.txt', 'Grüße 🎉.txt'])(
    'answers a download of %j with 404 and opens no file',
    async (name) => {
      const url = await finishedUpload(name);

      const answers = await Promise.all(Array.from({ length: 20 }, () => fetch(url)));

      expect(answers.map((answer) => answer.status)).toEqual(Array(20).fill(404));
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('does the same when another method names GET in a header', async () => {
    const url = await finishedUpload('a\u0001b.txt');

    await fetch(url, {
      headers: { ...TUS, 'X-HTTP-Method-Override': 'GET' },
      method: 'HEAD',
    });

    expect(read).not.toHaveBeenCalled();
  });

  it('still answers the status of an upload', async () => {
    const url = await finishedUpload('report.txt');
    const status = await fetch(url, { headers: TUS, method: 'HEAD' });

    expect(status.status).toBe(200);
    expect(status.headers.get('upload-offset')).toBe('3');
  });
});
