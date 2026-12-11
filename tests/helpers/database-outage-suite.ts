/**
 * The suite behind tests/database-outage*.e2e-spec.ts (12.16.0): what the reference server answers while its database
 * is unreachable. A TCP proxy stands between the application and the database (`database-outage-proxy.ts`); taking
 * it down resets every open connection and refuses new ones, which is what the application sees while a database
 * server restarts.
 */
import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { deriveTestDbUri } from '../db-lifecycle.reporter';
import { DatabaseOutageProxy } from './database-outage-proxy';

const UNAVAILABLE = {
  error: 'Service Unavailable',
  message: '#LTNS_0903: Database temporarily unavailable',
  statusCode: 503,
};

interface DatabaseUnderTest {
  /** Prepares the environment for the database behind `proxy`; returns the cleanup */
  prepare(proxy: DatabaseOutageProxy): Promise<() => Promise<void>>;
  target(): { host: string; port: number };
}

const mongoUri = deriveTestDbUri('db-outage');
const mongoTarget = () => {
  const url = new URL(mongoUri.replace(/^mongodb(\+srv)?:/, 'http:'));
  return { host: url.hostname, port: Number(url.port || 27017) };
};

const DATABASES: Record<'mariadb' | 'mongodb' | 'postgres', DatabaseUnderTest> = {
  mariadb: {
    async prepare(proxy) {
      const { createMysqlTestDatabase } = await import('./mysql-test-db');
      const sql = await createMysqlTestDatabase('mariadb', 'db-outage');
      process.env.MONGODB_URI = mongoUri;
      process.env.NSC__DATABASE__URL = proxy.url(sql.appUrl);
      process.env.NSC__DATABASE__OWNER_URL = sql.ownerUrl;
      return () => sql.drop();
    },
    target: () => ({ host: process.env.MARIADB_HOST || '127.0.0.1', port: Number(process.env.MARIADB_PORT || 3317) }),
  },
  mongodb: {
    async prepare(proxy) {
      const database = new URL(mongoUri.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1);
      // A short server selection: an unreachable MongoDB answers once it gives up (30 s by default)
      process.env.MONGODB_URI = `mongodb://127.0.0.1:${proxy.port}/${database}?directConnection=true&serverSelectionTimeoutMS=1500`;
      delete process.env.NSC__DATABASE__URL;
      delete process.env.NSC__DATABASE__OWNER_URL;
      return async () => {
        const client = await MongoClient.connect(mongoUri);
        try {
          await client.db().dropDatabase();
        } finally {
          await client.close();
        }
      };
    },
    target: mongoTarget,
  },
  postgres: {
    // The postgres vitest project: tests/postgres-file.setup.ts created this file's database and named it in the
    // environment; the suite puts the proxy in front of it
    async prepare(proxy) {
      const appUrl = process.env.NSC__DATABASE__URL;
      if (!appUrl) {
        throw new Error('The PostgreSQL outage suite runs in the postgres vitest project, which names its database');
      }
      process.env.MONGODB_URI = mongoUri;
      process.env.NSC__DATABASE__URL = proxy.url(appUrl);
      return async () => undefined;
    },
    target: () => {
      const url = new URL(process.env.NSC__DATABASE__URL || 'postgres://127.0.0.1:5440/');
      return { host: url.hostname, port: Number(url.port || 5432) };
    },
  },
};

/**
 * The outage suite for one database: the reference `ServerModule` behind a proxy that a test takes down and brings
 * back. One database per spec file — the configuration is read from the environment when `ServerModule` is first
 * imported, and a second import in the same file cannot rebuild the GraphQL schema.
 */
export function describeDatabaseOutage(name: keyof typeof DATABASES): void {
  describe(`database outage on ${name} (e2e)`, () => {
    const database = DATABASES[name];
    const ENV_KEYS = ['MONGODB_URI', 'NSC__DATABASE__OWNER_URL', 'NSC__DATABASE__URL'] as const;
    const environment = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    let proxy: DatabaseOutageProxy;
    let app: any;
    let cleanup: (() => Promise<void>) | undefined;
    const email = `db-outage-${name}-${Date.now()}@test.com`;
    const password = 'Database-Outage-1';
    let cookie = '';
    let jwt = '';
    let legacyJwt = '';
    let sessionToken = '';
    let signOutCookie = '';
    let userId = '';
    const server = () => request(app.getHttpServer());

    beforeAll(async () => {
      proxy = new DatabaseOutageProxy(database.target());
      await proxy.up();
      cleanup = await database.prepare(proxy);
      const { Test } = await import('@nestjs/testing');
      const { ServerModule } = await import('../../src/server/server.module');
      const cookieParser = (await import('cookie-parser')).default;
      const fixture = await Test.createTestingModule({ imports: [ServerModule] }).compile();
      app = fixture.createNestApplication();
      app.use(cookieParser());
      await app.init();

      const signUp = await server()
        .post('/iam/sign-up/email')
        .send({ email, name: 'Outage', password, termsAndPrivacyAccepted: true });
      expect(signUp.status, JSON.stringify(signUp.body)).toBe(201);
      const signIn = await server().post('/iam/sign-in/email').send({ email, password });
      expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
      cookie = (signIn.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
      jwt = signIn.body.token;
      userId = signIn.body.user.id;
      // The raw session token, as a client that sends it as bearer holds it (the cookie carries it signed)
      const sessionCookie = cookie.split('; ').find((entry) => entry.startsWith('iam.session_token='));
      sessionToken = decodeURIComponent(sessionCookie?.slice('iam.session_token='.length) ?? '').split('.')[0];
      expect(sessionToken, cookie).toBeTruthy();
      // A session of its own for the sign-out case, so no other case loses the one it uses
      const second = await server().post('/iam/sign-in/email').send({ email, password });
      expect(second.status, JSON.stringify(second.body)).toBe(200);
      signOutCookie = (second.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]).join('; ');
      const legacy = await server().post('/auth/signin').send({ email, password });
      expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
      legacyJwt = legacy.body.token;
    }, 120_000);

    afterAll(async () => {
      await proxy?.up().catch(() => undefined);
      await app?.close();
      await proxy?.down();
      await cleanup?.();
      for (const key of ENV_KEYS) {
        if (environment[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = environment[key];
        }
      }
    });

    it('answers while the database is up', async () => {
      const res = await server().get(`/users/${userId}`).set('Cookie', cookie);
      expect(res.status).toBe(200);
    });

    describe('while the database is unreachable', () => {
      beforeAll(async () => {
        await proxy.down();
      });

      afterAll(async () => {
        await proxy.up();
      });

      // The session token as bearer: on PostgreSQL, MySQL and MariaDB the session lookup (`liveSession()`) read an outage
      // as "no session" until the 12.16.0 review (mutation `sql-session-lookup-swallows-outage`, tagged in the spec files)
      it.each([
        ['the session cookie', () => ({ Cookie: cookie })],
        ['a Better-Auth JWT', () => ({ Authorization: `Bearer ${jwt}` })],
        ['a Better-Auth session token as bearer', () => ({ Authorization: `Bearer ${sessionToken}` })],
        ['a legacy JWT', () => ({ Authorization: `Bearer ${legacyJwt}` })],
      ])('a signed-in read with %s answers 503 with Retry-After, not 401', async (_label, headers) => {
        const res = await server().get(`/users/${userId}`).set(headers());
        expect(res.status, JSON.stringify(res.body)).toBe(503);
        expect(res.body).toEqual(UNAVAILABLE);
        expect(res.headers['retry-after']).toBe('5');
      });

      it('a signed-in write answers 503', async () => {
        const res = await server().patch(`/users/${userId}`).set('Cookie', cookie).send({ firstName: 'Outage' });
        expect(res.status, JSON.stringify(res.body)).toBe(503);
      });

      it('sign-in answers 503, not "invalid credentials"', async () => {
        const res = await server().post('/iam/sign-in/email').send({ email, password });
        expect(res.status, JSON.stringify(res.body)).toBe(503);
        const legacy = await server().post('/auth/signin').send({ email, password });
        expect(legacy.status, JSON.stringify(legacy.body)).toBe(503);
      });

      it('the session routes answer 503, not "no session"', async () => {
        const session = await server().get('/iam/session').set('Cookie', cookie);
        expect(session.status, JSON.stringify(session.body)).toBe(503);
        const getSession = await server().get('/iam/get-session').set('Cookie', cookie);
        expect(getSession.status, JSON.stringify(getSession.body)).toBe(503);
      });

      // Only the server can clear the httpOnly session cookie: a 503 here kept the browser signed in, and the next person
      // at a shared device was signed in as its owner once the database was back (mutations
      // `sign-out-outage-keeps-cookie-middleware`, `sign-out-outage-keeps-cookie-guard`, tagged in the spec files)
      it('sign-out answers success and clears the session cookie', async () => {
        const res = await server().post('/iam/sign-out').set('Cookie', signOutCookie);
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body).toMatchObject({ success: true });
        const setCookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
        const cleared = setCookies.some(
          (entry) => entry.startsWith('iam.session_token=;') && /(Max-Age=0|Expires=Thu, 01 Jan 1970)/i.test(entry),
        );
        expect(cleared, JSON.stringify(setCookies)).toBe(true);
      });

      it('a route Better-Auth serves itself answers 503', async () => {
        const res = await server()
          .post('/iam/request-password-reset')
          .send({ email, redirectTo: '/auth/reset-password' });
        expect(res.status, JSON.stringify(res.body)).toBe(503);
      });

      it('a GraphQL sign-in answers the outage, not an authentication error', async () => {
        const res = await server()
          .post('/graphql')
          .send({ query: `mutation { betterAuthSignIn(email: "${email}", password: "${password}") { success } }` });
        expect(res.body.errors?.[0]?.message, JSON.stringify(res.body)).toBe(UNAVAILABLE.message);
        // A code of its own: Apollo would map a 503 HttpException to INTERNAL_SERVER_ERROR
        expect(res.body.errors[0].extensions).toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 503 });
      });

      it('nothing about the database reaches a client', async () => {
        const res = await server().get(`/users/${userId}`).set('Cookie', cookie);
        expect(JSON.stringify(res.body)).not.toMatch(/ECONN|127\.0\.0\.1|Mongo|terminated|postgres|maria/i);
      });

      it('a route that needs no database keeps answering', async () => {
        const res = await server().get('/iam/features');
        expect(res.status).toBe(200);
      });
    });

    it('the same session works again once the database is back, without a restart', async () => {
      let status = 0;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        status = (await server().get(`/users/${userId}`).set('Cookie', cookie)).status;
        if (status === 200) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(status).toBe(200);
    }, 60_000);
  });
}
