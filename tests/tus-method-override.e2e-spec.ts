import { Test } from '@nestjs/testing';
import * as http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import envConfig from '../src/config.env';
import { ServerModule } from '../src/server/server.module';

/**
 * The method a tus request is AUTHORIZED with is the method it is EXECUTED with.
 *
 * `OPTIONS` on the tus routes is public, because a browser sends the CORS preflight without credentials. Every other
 * method needs `tus.roles`. `@tus/server` 2.4.9 executes the method named in `X-HTTP-Method-Override`, after the guards
 * decided on the request's own one. Booted as the assembled `ServerModule`, because the guards are half of the question.
 */
describe('TUS requests with X-HTTP-Method-Override (e2e)', () => {
  let app: any;
  let port: number;

  const request = (method: string, path: string, headers: Record<string, string> = {}) =>
    new Promise<{ headers: http.IncomingHttpHeaders; statusCode: number }>((resolve, reject) => {
      const req = http.request(
        { headers: { 'Tus-Resumable': '1.0.0', ...headers }, hostname: '127.0.0.1', method, path, port },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ headers: res.headers, statusCode: res.statusCode ?? 0 }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({ imports: [ServerModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.setBaseViewsDir(envConfig.templates.path);
    app.setViewEngine(envConfig.templates.engine);
    await app.init();
    const httpServer = app.getHttpServer();
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    port = httpServer.address().port;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it('refuses an anonymous upload (the baseline)', async () => {
    expect((await request('POST', '/tus', { 'Upload-Length': '5' })).statusCode).toBe(401);
  });

  /**
   * @regression   11.49.2 — with @tus/server 2.4.9, an anonymous `OPTIONS /tus` carrying `X-HTTP-Method-Override: POST`
   *   created an upload: the public preflight route let it in, the tus server ran the other method.
   * @seen-failing Drop the ignoreMethodOverride() call in createTusServer() (src/core/modules/tus/core-tus.service.ts)
   *   — registered as mutation `tus-method-override-honoured` in tests/regression-mutations.json.
   */
  it.each(['POST', 'post'])(
    'answers an anonymous preflight as a preflight, whatever method it names (%s)',
    async (method) => {
      const answer = await request('OPTIONS', '/tus', { 'Upload-Length': '5', 'X-HTTP-Method-Override': method });

      expect(answer.statusCode).toBe(204);
      expect(answer.headers.location).toBeUndefined();
      expect(answer.headers['tus-version']).toBe('1.0.0');
    },
  );

  it.each(['HEAD', 'PATCH', 'DELETE'])('does not run %s on an upload for an anonymous preflight', async (method) => {
    const answer = await request('OPTIONS', '/tus/some-upload', {
      'Content-Type': 'application/offset+octet-stream',
      'Upload-Offset': '0',
      'X-HTTP-Method-Override': method,
    });

    expect(answer.statusCode).toBe(204);
    expect(answer.headers['tus-version']).toBe('1.0.0');
  });
});
