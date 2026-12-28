import { Controller, Get, type INestApplication, Module, Res } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';

import { checkRestricted, Restricted } from '../../src/core/common/decorators/restricted.decorator';
import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { processDeep, removePropertiesDeep } from '../../src/core/common/helpers/input.helper';
import { CheckResponseInterceptor } from '../../src/core/common/interceptors/check-response.interceptor';
import { CheckSecurityInterceptor } from '../../src/core/common/interceptors/check-security.interceptor';
import { ResponseModelInterceptor } from '../../src/core/common/interceptors/response-model.interceptor';
import { pipeFileToResponse } from '../../src/core/modules/file/core-file.controller';

/** A file that never ends, so only the client can end the download */
class EndlessFile extends Readable {
  override _read() {
    setImmediate(() => this.push(Buffer.alloc(16 * 1024)));
  }
}

const opened: { closed: boolean; file: Readable }[] = [];

@Controller()
class DownloadController {
  /** As the framework's download routes: the response is the return value, so the interceptors see it */
  @Get('file')
  file(@Res() res: Response) {
    const entry = { closed: false, file: new EndlessFile() };
    res.on('close', () => (entry.closed = true));
    opened.push(entry);
    return pipeFileToResponse(entry.file, res);
  }
}

const configService = { getFastButReadOnly: () => undefined } as any;

@Module({
  controllers: [DownloadController],
  providers: [
    { provide: APP_INTERCEPTOR, useFactory: () => new CheckResponseInterceptor(configService) },
    { provide: APP_INTERCEPTOR, useFactory: () => new CheckSecurityInterceptor(configService) },
    { provide: APP_INTERCEPTOR, useFactory: () => new ResponseModelInterceptor(configService) },
  ],
})
class DownloadModule {}

/** A stream with several listeners, as a socket has, and a list of the ones that ran */
function streamWithListeners() {
  const stream = new PassThrough();
  const ran: number[] = [];
  for (const index of [1, 2, 3, 4]) {
    stream.once('close', () => ran.push(index));
  }
  return { ran, stream };
}

async function closeOf(stream: PassThrough) {
  stream.destroy();
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * @regression   Found before the release of 11.51.1: the interceptors went through the response a download route returns,
 *   down to its socket, and replaced Node's lists of listeners with copies. Node then skipped listeners when the client
 *   left: every aborted download kept its file, S3 socket or cursor until the idle guard ended it.
 * @seen-failing Let checkRestricted() or processDeep() go into streams again, in
 *   src/core/common/decorators/restricted.decorator.ts and src/core/common/helpers/input.helper.ts — registered as
 *   mutations `restriction-check-walks-into-streams` and `process-deep-walks-into-streams` in
 *   tests/regression-mutations.json.
 */
describe('A download whose client leaves', () => {
  let app: INestApplication;
  let url: string;

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [DownloadModule] }).compile()).createNestApplication();
    // As stoppable.js of @apollo/server does: a listener that takes itself off the list while Node goes through it
    app.getHttpServer().on('connection', (socket) => socket.once('close', () => undefined));
    await app.init();
    await new Promise<void>((resolve) => app.getHttpServer().listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/file`;
  });

  afterAll(async () => {
    opened.forEach(({ file }) => file.destroy());
    app.getHttpServer().closeAllConnections();
    await app.close();
  });

  it('releases its file at once, and its response closes', async () => {
    // A retry must not count the downloads of the failed run
    opened.splice(0).forEach(({ file }) => file.destroy());
    await Promise.all(
      Array.from(
        { length: 10 },
        () =>
          new Promise<void>((resolve) => {
            const request = get(url, { agent: false }, (response) => {
              response.on('error', () => undefined);
              response.once('readable', () => {
                request.destroy();
                resolve();
              });
            });
            request.on('error', () => undefined);
          }),
      ),
    );
    await vi.waitFor(() => {
      expect(opened).toHaveLength(10);
      expect(opened.map(({ closed, file }) => [file.destroyed, closed])).toEqual(opened.map(() => [true, true]));
    }, 5000);
  });

  it.each([
    ['checkRestricted()', (data: any) => checkRestricted(data, null, { throwError: false })],
    ['processDeep()', (data: any) => processDeep(data, (item) => item)],
    ['removePropertiesDeep()', (data: any) => removePropertiesDeep(data, ['select'])],
  ])('%s leaves a stream as it is, also inside other data', async (_name, walk) => {
    for (const wrap of [(stream: unknown) => stream, (stream: unknown) => ({ files: [{ stream }] })]) {
      const { ran, stream } = streamWithListeners();
      const listeners = (stream as any)._events.close;
      walk(wrap(stream));
      expect((stream as any)._events.close).toBe(listeners);
      await closeOf(stream);
      expect(ran).toEqual([1, 2, 3, 4]);
    }
  });

  it('still checks the data next to a stream', () => {
    class Document {
      @Restricted(RoleEnum.ADMIN)
      secret = 'secret';
      stream = new PassThrough();
      title = 'title';
    }
    const document = checkRestricted(new Document(), null, { throwError: false });
    expect(document.secret).toBeUndefined();
    expect(document.title).toBe('title');
    expect(document.stream).toBeInstanceOf(PassThrough);
  });
});
