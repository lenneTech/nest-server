/**
 * FILE-STORAGE PARITY — the ROUTE contract, executed against all three drivers.
 *
 * Companion executor to `tests/file-storage-parity.e2e-spec.ts`; both read the one matrix in
 * `tests/helpers/file-storage-matrix.ts`. This one boots the REAL `ServerModule` once per driver,
 * so every layer between a request and the bytes is the shipped one: the roles guard reading
 * `file.downloadRoles` from `config.env.ts`, `CoreFileController`, and the reference server's own
 * `FileService.checkRights()` ownership rule.
 *
 * WHY IT IS A SEPARATE FILE FROM THE SERVICE EXECUTOR
 * ---------------------------------------------------
 * Cost and blast radius. Three Nest boots belong in a file vitest can schedule in parallel with the
 * cheap service matrix rather than in front of it, and a broken app boot should fail the route
 * contract without taking the service contract's 48 assertions with it.
 *
 * WHY THE FIXTURES ARE PLANTED, NOT UPLOADED
 * ------------------------------------------
 * The subject here is the two DOWNLOAD routes. Uploading through `/avatar/upload` would work for
 * exactly one file per user (the endpoint replaces the previous avatar) and would drag the image
 * filter and the multer path into a matrix that is not about them — while making the cross-driver
 * cells unwritable, since the upload always lands in the ACTIVE store. Planting straight into a
 * store is also the honest model of the state under test: a project that switched drivers has rows
 * in a store nothing writes to any more.
 */
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { MongoClient, ObjectId } from 'mongodb';
import mongoose, { Connection } from 'mongoose';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, describe, expect, vi } from 'vitest';

import { TestGraphQLType, TestHelper } from '../src';
import envConfig from '../src/config.env';
import { RoleEnum } from '../src/core/common/enums/role.enum';
import { IServerOptions } from '../src/core/common/interfaces/server-options.interface';
import { setPersistenceRuntime } from '../src/core/common/persistence/persistence-runtime.registry';
import { ConfigService } from '../src/core/common/services/config.service';
import { ErrorCode } from '../src/core/modules/error-code/error-codes';
import { ServerModule } from '../src/server/server.module';
import {
  applyParityConfig,
  createParityEnvironment,
  ParityEnvironment,
  restoreConfig,
} from './helpers/file-storage-drivers';
import {
  columnRuns,
  failMissingInfrastructure,
  PARITY_COLUMNS,
  PARITY_DATABASES,
  PARITY_DRIVERS,
  ParityDatabase,
  parityIt,
  splitColumn,
} from './helpers/file-storage-matrix';
import { dropS3Buckets } from './helpers/s3-test-cleanup';

interface TestUser {
  email: string;
  id?: string;
  password: string;
  token?: string;
}

describe('File storage parity — download routes (e2e)', () => {
  let mongoClient: MongoClient;
  /** The environment of the column that is running — each column takes its own in its `beforeAll`. */
  let env: ParityEnvironment;
  /** One environment per metadata database: the PostgreSQL one routes the metadata models to its database. */
  const environments: Partial<
    Record<ParityDatabase, { connection: Connection; env: ParityEnvironment; teardown: () => Promise<void> }>
  > = {};
  let previousConfig: Partial<IServerOptions>;

  const testId = `parity-http-${Date.now()}-p${process.pid}`;
  const makeUser = (label: string): TestUser => ({
    email: `${testId}-${label}@test.com`,
    password: `Pw-${Math.random().toString(36).substring(2, 10)}`,
  });
  const owner = makeUser('owner');
  const stranger = makeUser('stranger');
  const admin = makeUser('admin');
  let usersReady = false;

  const signUpAndIn = async (helper: TestHelper, user: TestUser): Promise<void> => {
    const signUp: any = await helper.graphQl({
      arguments: { input: { email: user.email, firstName: 'Parity', lastName: 'Test', password: user.password } },
      fields: [{ user: ['id', 'email'] }],
      name: 'signUp',
      type: TestGraphQLType.MUTATION,
    });
    user.id = signUp.user.id;
    await mongoClient
      .db()
      .collection('users')
      .updateOne({ _id: new ObjectId(user.id) }, { $set: { verified: true } });
    await refreshToken(helper, user);
  };

  const refreshToken = async (helper: TestHelper, user: TestUser): Promise<void> => {
    const signIn: any = await helper.graphQl({
      arguments: { input: { email: user.email, password: user.password } },
      fields: ['token'],
      name: 'signIn',
      type: TestGraphQLType.MUTATION,
    });
    user.token = signIn.token;
    expect(user.token, `${user.email} must have a token`).toBeTruthy();
  };

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly as Partial<IServerOptions>;
    mongoClient = await MongoClient.connect(envConfig.mongoose.uri);
    for (const database of PARITY_DATABASES) {
      const connection = mongoose.createConnection(envConfig.mongoose.uri);
      await connection.asPromise();
      try {
        environments[database] = {
          connection,
          ...(await createParityEnvironment({
            base: previousConfig,
            connection,
            database,
            label: database === 'mongodb' ? 'parity-http' : 'parity-http-pg',
          })),
        };
      } catch (error) {
        await connection.close();
        failMissingInfrastructure(database === 'mongodb' ? 's3' : 's3@postgres', error);
      }
    }
  }, 180_000);

  afterAll(async () => {
    await mongoClient
      ?.db()
      ?.collection('users')
      .deleteMany({ email: { $regex: testId } })
      .catch(() => undefined);
    for (const environment of Object.values(environments)) {
      await environment.teardown();
      await dropS3Buckets(environment.env.s3Service?.getClient(), [environment.env.bucket]);
      await environment.env.s3Service?.onApplicationShutdown();
      await environment.connection.close();
    }
    await mongoClient?.close();
    restoreConfig(previousConfig);
  }, 180_000);

  for (const column of PARITY_COLUMNS) {
    const { database, driver } = splitColumn(column);
    if (!columnRuns(column, 'http')) {
      // gridfs@postgres: declared IMPOSSIBLE case by case in the matrix
      continue;
    }
    /** In file names: GridFS fixtures of both databases share one MongoDB, so the column keeps them apart */
    const slug = column.replace('@', '-');
    describe(`driver: ${column}`, () => {
      let app: any;
      let testHelper: TestHelper;
      /** Owned by `owner`, stored in the ACTIVE driver's store. */
      let ownFile: { filename: string; id: string };
      const ownContent = `bytes served under ${column}`;
      const others = PARITY_DRIVERS.filter(other => other !== driver);

      beforeAll(async () => {
        env = environments[database].env;
        applyParityConfig({ base: previousConfig, bucket: env.bucket, directory: env.directory, driver });
        // On PostgreSQL the application routes the metadata models the way `CoreModule.forRoot()` does for a
        // `database` configuration — the runtime is read while Nest creates the stores
        setPersistenceRuntime(env.runtime);

        const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [ServerModule] }).compile();
        app = moduleFixture.createNestApplication();
        await app.init();
        testHelper = new TestHelper(app);

        if (!usersReady) {
          for (const user of [owner, stranger, admin]) {
            await signUpAndIn(testHelper, user);
          }
          await mongoClient
            .db()
            .collection('users')
            .updateOne({ _id: new ObjectId(admin.id) }, { $set: { roles: [RoleEnum.ADMIN] } });
          // Re-issue so the token carries the role it was just granted.
          await refreshToken(testHelper, admin);
          usersReady = true;
        }

        ownFile = await env.plant(driver, {
          content: ownContent,
          contentType: 'text/plain',
          filename: `${testId}-${slug}-own.txt`,
          metadata: { ownerId: owner.id },
        });
      }, 180_000);

      afterAll(async () => {
        await app?.close();
        setPersistenceRuntime(undefined);
      });

      // The role gate has to be the SHIPPED one, or every 404 below could be a 403 in disguise and
      // this whole block would be testing the guard instead of the per-file rule. Asserted rather
      // than arranged, exactly as `tests/file-ownership.e2e-spec.ts` does.
      afterEach(() => {
        expect(
          (ConfigService.configFastButReadOnly as any)?.file?.downloadRoles,
          'config.env.ts must keep file.downloadRoles at [S_USER] for the fine rule to be reachable',
        ).toEqual([RoleEnum.S_USER]);
      });

      parityIt('http.ownerDownloadsById', column, async () => {
        const res = await testHelper.download(`/files/id/${ownFile.id}`, { token: owner.token });
        expect(res.statusCode).toBe(200);
        expect(res.data).toBe(ownContent);
      });

      parityIt('http.ownerDownloadsByName', column, async () => {
        // A separate code path with its own by-name authorization lookup — the by-id case above
        // does not cover it, and the by-name half is where 11.33.0's store omission lived.
        const res = await testHelper.download(`/files/${ownFile.filename}`, { token: owner.token });
        expect(res.statusCode).toBe(200);
        expect(res.data).toBe(ownContent);
      });

      parityIt('http.deliveryHeaders', column, async () => {
        const res = await testHelper.download(`/files/id/${ownFile.id}`, { token: owner.token });

        expect(res.headers['content-type']).toContain('text/plain');
        expect(res.headers['content-disposition']).toContain(ownFile.filename);
        // `private, no-store` is security-relevant, not cosmetic: these routes are
        // authorization-gated, and RFC 9111 lets a shared cache store a response carrying no cache
        // directive — a CDN with a blanket `/files/*` rule would then hand an authorized response
        // to the next, unauthorized requester. A driver that lost the header would reopen at the
        // proxy layer exactly what the role gate closes at the application layer.
        expect(res.headers['cache-control']).toBe('private, no-store');
      });

      parityIt('http.nonOwnerGets404LikeUnknownId', column, async () => {
        const unknownId = new ObjectId().toHexString();

        const refused = await testHelper.download(`/files/id/${ownFile.id}`, { token: stranger.token });
        const unknown = await testHelper.download(`/files/id/${unknownId}`, { token: stranger.token });

        // 404, NOT 403 — a 403 would confirm that this id names a real file, turning the route into
        // an existence oracle for a store whose ObjectIds are not secrets.
        expect(refused.statusCode).toBe(404);
        expect(unknown.statusCode).toBe(404);
        // …and indistinguishable from it: same status AND same body.
        expect(refused.data).toBe(unknown.data);
        expect(refused.data).not.toContain(ownContent);
        expect(refused.data).not.toContain(ownFile.filename);
      });

      parityIt('http.nonOwnerGets404LikeUnknownName', column, async () => {
        const refused = await testHelper.download(`/files/${ownFile.filename}`, { token: stranger.token });
        const unknown = await testHelper.download(`/files/${testId}-${slug}-does-not-exist.txt`, {
          token: stranger.token,
        });

        expect(refused.statusCode).toBe(404);
        expect(unknown.statusCode).toBe(404);
        expect(refused.data).toBe(unknown.data);
        expect(refused.data).not.toContain(ownContent);
      });

      parityIt('http.anonymousGets401', column, async () => {
        // 401 exactly, not "401 or 403": the framework's status policy is deterministic and SPA auth
        // layers branch on it — a permission error returned as 401 logs the user out of the app.
        for (const url of [`/files/id/${ownFile.id}`, `/files/${ownFile.filename}`]) {
          const res = await testHelper.download(url);
          expect(res.statusCode, url).toBe(401);
          expect(res.data).not.toContain(ownContent);
        }
      });

      parityIt('http.adminDownloads', column, async () => {
        // Through the RULE's admin branch, not through the guard: the coarse gate is `[S_USER]`,
        // which the stranger also satisfies.
        for (const url of [`/files/id/${ownFile.id}`, `/files/${ownFile.filename}`]) {
          const res = await testHelper.download(url, { token: admin.token });
          expect(res.statusCode, url).toBe(200);
          expect(res.data).toBe(ownContent);
        }
      });

      parityIt('http.imageVariants', column, async () => {
        const image = await sharp({
          create: { background: 'white', channels: 3, height: 200, noise: { mean: 128, sigma: 40, type: 'gaussian' }, width: 400 },
        })
          .png()
          .toBuffer();
        const planted = await env.plant(driver, {
          content: image,
          contentType: 'image/png',
          filename: `${testId}-${slug}-photo.png`,
          metadata: { ownerId: owner.id },
        });

        for (const url of [`/files/id/${planted.id}`, `/files/${planted.filename}`]) {
          const { headers, statusCode } = await testHelper.download(`${url}?w=160`, { token: owner.token });
          expect([statusCode, headers['content-type']], url).toEqual([200, 'image/webp']);
          expect(headers['cache-control']).toBe('private, no-store');
          const variant = await testHelper.downloadBuffer(`${url}?w=160`, { token: owner.token });
          expect(variant.length).toBe(Number(headers['content-length']));
          expect(await sharp(variant).metadata()).toMatchObject({ format: 'webp', height: 80, width: 160 });

          // The original stays what it was
          const original = await testHelper.downloadBuffer(url, { token: owner.token });
          expect(original.equals(image), `${url} without w`).toBe(true);

          expect((await testHelper.download(`${url}?w=161`, { token: owner.token })).statusCode).toBe(400);
          // The variant is in memory by now, and still nobody else gets it
          const refused = await testHelper.download(`${url}?w=160`, { token: stranger.token });
          expect(refused.statusCode, `${url} for a stranger`).toBe(404);
          expect(refused.data).toBe((await testHelper.download(url, { token: stranger.token })).data);
        }

        // No image: the stored file, as without `w`
        const text = await testHelper.download(`/files/id/${ownFile.id}?w=160`, { token: owner.token });
        expect([text.statusCode, text.data]).toEqual([200, ownContent]);
      });

      /**
       * @regression   12.9.4 — every download the client aborted on S3 logged `ERROR File download failed: aborted` with
       *   a stack: `downloadAbortSignal()` aborts the S3 request before pipeFileToResponse() has seen the client leave,
       *   and the SDK fails the body inside that dispatch. A video player aborts a running range on every seek.
       * @seen-failing Count only the response's own close as the client leaving in pipeFileToResponse()'s error
       *   handler (src/core/modules/file/core-file.controller.ts) — registered as mutation
       *   `download-route-logs-abort-after-client-left` in tests/regression-mutations.json.
       */
      parityIt('http.abortedDownloadLogsNoError', column, async () => {
        // Large enough that every response is still streaming when its client leaves
        const video = await env.plant(driver, {
          content: 'v'.repeat(6 * 1024 * 1024),
          contentType: 'video/mp4',
          filename: `${testId}-${slug}-video.mp4`,
          metadata: { ownerId: owner.id },
        });
        const errors: string[] = [];
        vi.spyOn(Logger.prototype, 'error').mockImplementation(((message: unknown) => {
          errors.push(String(message));
        }) as never);
        const server = app.getHttpServer();
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        try {
          const { port } = server.address();
          let aborted = 0;
          for (let round = 0; round < 2; round++) {
            await Promise.all(
              Array.from({ length: 10 }, async (_, i) => {
                const controller = new AbortController();
                const res = await fetch(`http://127.0.0.1:${port}/files/id/${video.id}`, {
                  headers: { authorization: `Bearer ${owner.token}`, range: `bytes=${i * 1000}-` },
                  signal: controller.signal,
                });
                expect(res.status).toBe(206);
                const reader = res.body.getReader();
                await reader.read();
                controller.abort();
                await reader.cancel().catch(() => undefined);
                aborted++;
              }),
            );
          }
          // Let every store error of the aborted requests arrive
          await new Promise((resolve) => setTimeout(resolve, 1000));
          expect(aborted).toBe(20);
          expect(errors).toEqual([]);
        } finally {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });

      /**
       * @regression   12.15.3 (DEV-4518) — on S3, metadata whose object was gone made `getObject()` reject with NoSuchKey
       *   before any stream existed; `openDownloadStream()` passed it on and both routes answered 500 (found in a load
       *   test against RustFS). A missing file on disk answered 404 through the stream; GridFS without any chunk ended its
       *   stream silently, so its route answered 200 with an empty body (fixed in the same release).
       * @seen-failing Rethrow the missing-object error instead of the NotFoundException in the S3 branch of
       *   CoreFileService.openStoreStream() (src/core/modules/file/core-file.service.ts) — registered as mutation
       *   `missing-s3-object-answers-500` in tests/regression-mutations.json.
       */
      parityIt('http.missingBytesAnswer404', column, async () => {
        const orphan = await env.plant(driver, {
          content: 'bytes that are about to be lost',
          contentType: 'text/plain',
          filename: `${testId}-${slug}-orphan.txt`,
          metadata: { ownerId: owner.id },
        });
        await env.removeBytes(driver, orphan.id);
        // The state under test: the metadata is still there, the bytes are not
        expect(await env.metadataDoc(driver, orphan.id)).toBeTruthy();
        expect(await env.holdsBytes(driver, orphan.id)).toBe(false);

        const errors: string[] = [];
        const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(((message: unknown) => {
          errors.push(String(message));
        }) as never);
        try {
          for (const url of [`/files/id/${orphan.id}`, `/files/${orphan.filename}`]) {
            const res = await testHelper.download(url, { token: owner.token });
            expect(res.statusCode, url).toBe(404);
            expect(JSON.parse(res.data).message, url).toBe(ErrorCode.FILE_NOT_FOUND);
          }
          // Answered like an unknown file, but never silently: one ERROR per request names the data defect
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(errors.length).toBeGreaterThanOrEqual(2);
        } finally {
          spy.mockRestore();
        }
      });

      parityIt('http.crossDriverDownload', column, async () => {
        for (const other of others) {
          const filename = `${testId}-${slug}-from-${other}.txt`;
          const content = `written under ${other}, downloaded under ${driver}`;
          const planted = await env.plant(other, {
            content,
            contentType: 'text/plain',
            filename,
            metadata: { ownerId: owner.id },
          });

          const byId = await testHelper.download(`/files/id/${planted.id}`, { token: owner.token });
          expect(byId.statusCode, `${other} by id`).toBe(200);
          expect(byId.data).toBe(content);

          const byName = await testHelper.download(`/files/${filename}`, { token: owner.token });
          expect(byName.statusCode, `${other} by name`).toBe(200);
          expect(byName.data).toBe(content);

          // The refusal must travel across stores too — otherwise a driver switch would silently
          // widen access to everything written before it.
          const refused = await testHelper.download(`/files/id/${planted.id}`, { token: stranger.token });
          expect(refused.statusCode, `${other} refusal`).toBe(404);
        }
      });

      /**
       * @regression   12.9.3 — both download routes answered a `Range` request with 200 and the whole file. Safari
       *   refuses to play a video from such a server (Chrome plays it anyway, so it went unnoticed).
       * @seen-failing Let the routes ignore the Range header — CoreFileController.resolveDownloadRange() in
       *   src/core/modules/file/core-file.controller.ts answering undefined — registered as mutation
       *   `download-routes-skip-range` in tests/regression-mutations.json.
       */
      parityIt('http.rangeRequests', column, async () => {
        const length = Buffer.byteLength(ownContent);
        const get = (url: string, range?: string, token = owner.token) =>
          testHelper.download(url, { headers: range ? { Range: range } : {}, token });

        for (const url of [`/files/id/${ownFile.id}`, `/files/${ownFile.filename}`]) {
          const head = await get(url, 'bytes=0-4');
          expect(head.statusCode, `${url} first bytes`).toBe(206);
          expect(head.headers['content-range']).toBe(`bytes 0-4/${length}`);
          expect(head.headers['content-length']).toBe('5');
          expect(head.headers['accept-ranges']).toBe('bytes');
          expect(head.headers['content-type']).toContain('text/plain');
          // Still not storable by a shared cache, and no longer transformable (compression would break the offsets)
          expect(head.headers['cache-control']).toBe('private, no-store, no-transform');
          expect(head.data).toBe(ownContent.slice(0, 5));

          const tail = await get(url, 'bytes=6-');
          expect(tail.statusCode, `${url} open-ended`).toBe(206);
          expect(tail.headers['content-range']).toBe(`bytes 6-${length - 1}/${length}`);
          expect(tail.data).toBe(ownContent.slice(6));

          const suffix = await get(url, 'bytes=-3');
          expect(suffix.statusCode, `${url} suffix`).toBe(206);
          expect(suffix.data).toBe(ownContent.slice(-3));

          // Past the end: 416 with the real size, and nothing of the file
          const beyond = await get(url, `bytes=${length}-`);
          expect(beyond.statusCode, `${url} past the end`).toBe(416);
          expect(beyond.headers['content-range']).toBe(`bytes */${length}`);
          expect(beyond.headers['content-disposition']).toBeUndefined();
          expect(beyond.data).toContain('LTNS_0503');
          expect(beyond.data).not.toContain(ownContent);

          // Several ranges are not served as multipart/byteranges: the whole file, which every client can use
          const several = await get(url, 'bytes=0-1,4-5');
          expect(several.statusCode, `${url} several ranges`).toBe(200);
          expect(several.data).toBe(ownContent);

          const whole = await get(url);
          expect(whole.statusCode, `${url} without Range`).toBe(200);
          expect(whole.headers['accept-ranges']).toBe('bytes');
          expect(whole.headers['content-range']).toBeUndefined();
          expect(whole.data).toBe(ownContent);
        }

        // A Range header changes nothing about the refusal: same 404 as without
        const refused = await get(`/files/id/${ownFile.id}`, 'bytes=0-1', stranger.token);
        expect(refused.statusCode).toBe(404);
        expect(refused.headers['content-range']).toBeUndefined();
        expect(refused.data).toBe((await get(`/files/id/${ownFile.id}`, undefined, stranger.token)).data);
      });
    });
  }
});
