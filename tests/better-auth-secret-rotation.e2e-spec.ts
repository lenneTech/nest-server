/**
 * Better-Auth secret rotation through nest-server, end to end (11.46.15).
 *
 * A deployment changes its Better-Auth secret while it has data: `betterAuth.secret` keeps the OLD secret (it reads what
 * was encrypted before the rotation) and `betterAuth.secrets` names the NEW one, which signs and encrypts from now on.
 * The data written under the old secret is created here the way it exists in such a database: a JWT signing key and
 * two-factor secrets and backup codes, encrypted with the old secret without a version. Every request goes through
 * nest-server — sign-in through its controller, so its cookie helper signs the session cookie, and Better-Auth's routes
 * through its API middleware.
 *
 * Before 11.46.15 nest-server signed its cookies with `betterAuth.secret` while Better-Auth verified them with the new
 * secret: the sign-in succeeded and `/iam/get-session` found no session.
 */
import { Module } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';
import cookieParser = require('cookie-parser');
import * as crypto from 'crypto';
import { PubSub } from 'graphql-subscriptions';
import { decodeProtectedHeader, exportJWK, generateKeyPair } from 'jose';
import { MongoClient } from 'mongodb';
import * as OTPAuth from 'otpauth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import envConfig from '../src/config.env';
import { CoreModule } from '../src';
import { Any } from '../src/core/common/scalars/any.scalar';
import { DateScalar } from '../src/core/common/scalars/date.scalar';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar';
import { CoreBetterAuthModule } from '../src/core/modules/better-auth/core-better-auth.module';
import { CoreBetterAuthService } from '../src/core/modules/better-auth/core-better-auth.service';
import { BetterAuthModule } from '../src/server/modules/better-auth/better-auth.module';
import { UserModule } from '../src/server/modules/user/user.module';
import { deriveTestDbUri } from './db-lifecycle.reporter';

const OLD_SECRET = envConfig.betterAuth.secret as string;
const NEW_SECRET = crypto.randomBytes(36).toString('base64');
const PASSWORD = 'Secret-Rotation-Probe-1';

/** A cookie jar: what the server set, sent back on the next request */
type Jar = Map<string, string>;

describe('Better-Auth secret rotation through nest-server (e2e)', () => {
  let app: any;
  let context: any;
  const email = `secret-rotation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.com`;
  const config: any = {
    ...envConfig,
    betterAuth: { ...envConfig.betterAuth, secrets: [{ value: NEW_SECRET, version: 1 }] },
    graphQl: false,
    mongoose: { ...envConfig.mongoose, uri: deriveTestDbUri('secret-rotation') },
  };
  let userId: string;
  let totpUri: string;
  let backupCodes: string[];
  let oldKeyId: string;

  const server = () => request(app.getHttpServer());

  /** Keeps the cookies a response set; a cookie the server cleared leaves the jar */
  function remember(jar: Jar, res: request.Response): Jar {
    const next = new Map(jar);
    const raw = res.headers['set-cookie'];
    for (const cookie of Array.isArray(raw) ? raw : raw ? [raw] : []) {
      const [pair] = cookie.split(';');
      const index = pair.indexOf('=');
      const value = pair.slice(index + 1);
      if (!value || /max-age=0|expires=thu, 01 jan 1970/i.test(cookie)) {
        next.delete(pair.slice(0, index));
      } else {
        next.set(pair.slice(0, index), value);
      }
    }
    return next;
  }
  const cookieHeader = (jar: Jar) => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

  async function signIn(): Promise<{ body: any; jar: Jar }> {
    const res = await server().post('/iam/sign-in/email').send({ email, password: PASSWORD });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { body: res.body, jar: remember(new Map(), res) };
  }

  async function sessionUserEmail(jar: Jar): Promise<string | undefined> {
    const res = await server().get('/iam/get-session').set('Cookie', cookieHeader(jar));
    return res.body?.user?.email;
  }

  const totpCode = () => OTPAuth.URI.parse(totpUri).generate();

  beforeAll(async () => {
    CoreBetterAuthModule.reset();

    @Module({
      imports: [CoreModule.forRoot(config), ScheduleModule.forRoot(), BetterAuthModule.forRoot({}), UserModule],
      providers: [Any, DateScalar, JSONScalar, { provide: 'PUB_SUB', useValue: new PubSub() }],
    })
    class RotationTestModule {}

    const fixture: TestingModule = await Test.createTestingModule({ imports: [RotationTestModule] }).compile();
    app = fixture.createNestApplication();
    // As every project's main.ts does: the controller's sign-out reads the session cookie through it
    app.use(cookieParser());
    await app.init();
    context = await (app.get(CoreBetterAuthService).getInstance() as any).$context;

    const signUp = await server()
      .post('/iam/sign-up/email')
      .send({ email, name: 'Secret Rotation', password: PASSWORD, termsAndPrivacyAccepted: true });
    expect(signUp.status, JSON.stringify(signUp.body)).toBe(201);

    // The JWT signing key as Better-Auth stored it before the rotation: encrypted with the old secret, no version
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const oldKey = await context.adapter.create({
      data: {
        alg: 'EdDSA',
        createdAt: new Date(),
        crv: 'Ed25519',
        privateKey: JSON.stringify(
          await symmetricEncrypt({ data: JSON.stringify(await exportJWK(privateKey)), key: OLD_SECRET }),
        ),
        publicKey: JSON.stringify(await exportJWK(publicKey)),
      },
      model: 'jwks',
    });
    oldKeyId = oldKey.id;
  });

  afterAll(async () => {
    await app?.close();
    CoreBetterAuthModule.reset();
    const client = await MongoClient.connect(config.mongoose.uri);
    try {
      await client.db().dropDatabase();
    } finally {
      await client.close();
    }
  });

  it('really rotates: Better-Auth signs with the new secret and keeps the old one for older data', () => {
    expect(context.secret).toBe(NEW_SECRET);
    expect(context.secretConfig?.legacySecret).toBe(OLD_SECRET);
  });

  it('keeps a sign-in through nest-server signed in for Better-Auth: get-session and /token', async () => {
    const { body, jar } = await signIn();
    userId = body.user?.id;

    expect(await sessionUserEmail(jar)).toBe(email);
    const token = await server().get('/iam/token').set('Cookie', cookieHeader(jar));
    expect(token.status, JSON.stringify(token.body)).toBe(200);
    // Signed with the key stored under the OLD secret: Better-Auth decrypted it with the legacy secret
    expect(decodeProtectedHeader(token.body.token).kid).toBe(oldKeyId);
  });

  it('reads two-factor data written under the old secret: TOTP and an old backup code', async () => {
    const { jar } = await signIn();
    const enable = await server()
      .post('/iam/two-factor/enable')
      .set('Cookie', cookieHeader(jar))
      // 11.x forwards the password of this route as sent; the stack's clients send it SHA-256 hashed
      .send({ password: crypto.createHash('sha256').update(PASSWORD).digest('hex') });
    expect(enable.status, JSON.stringify(enable.body)).toBe(200);
    totpUri = enable.body.totpURI;

    // Written under the new secret, with its version …
    const row = await context.adapter.findOne({ model: 'twoFactor', where: [{ field: 'userId', value: userId }] });
    expect(String(row.secret).startsWith('$ba$1$')).toBe(true);
    // … and turned into what a database from before the rotation holds: the old secret, no version
    const secret = await symmetricDecrypt({ data: row.secret, key: context.secretConfig });
    const codes = await symmetricDecrypt({ data: row.backupCodes, key: context.secretConfig });
    backupCodes = JSON.parse(codes);
    await context.adapter.update({
      model: 'twoFactor',
      update: {
        backupCodes: await symmetricEncrypt({ data: codes, key: OLD_SECRET }),
        secret: await symmetricEncrypt({ data: secret, key: OLD_SECRET }),
      },
      where: [{ field: 'id', value: row.id }],
    });

    const activate = await server()
      .post('/iam/two-factor/verify-totp')
      .set('Cookie', cookieHeader(jar))
      .send({ code: totpCode() });
    expect(activate.status, JSON.stringify(activate.body)).toBe(200);

    // A sign-in that asks for the second factor, answered with TOTP
    const withTotp = await signIn();
    expect(withTotp.body.requiresTwoFactor).toBe(true);
    const verified = await server()
      .post('/iam/two-factor/verify-totp')
      .set('Cookie', cookieHeader(withTotp.jar))
      .send({ code: totpCode() });
    expect(verified.status, JSON.stringify(verified.body)).toBe(200);
    expect(await sessionUserEmail(remember(withTotp.jar, verified))).toBe(email);

    // The same with a backup code from before the rotation
    const withBackupCode = await signIn();
    const backup = await server()
      .post('/iam/two-factor/verify-backup-code')
      .set('Cookie', cookieHeader(withBackupCode.jar))
      .send({ code: backupCodes[0] });
    expect(backup.status, JSON.stringify(backup.body)).toBe(200);
  });

  it('signs out through nest-server: the session is gone for Better-Auth too', async () => {
    const withTotp = await signIn();
    const verified = await server()
      .post('/iam/two-factor/verify-totp')
      .set('Cookie', cookieHeader(withTotp.jar))
      .send({ code: totpCode() });
    const jar = remember(withTotp.jar, verified);
    expect(await sessionUserEmail(jar)).toBe(email);

    const signOut = await server().post('/iam/sign-out').set('Cookie', cookieHeader(jar));
    expect(signOut.status, JSON.stringify(signOut.body)).toBeLessThan(300);

    expect(await sessionUserEmail(jar)).toBeUndefined();
  });

  it('reports nothing at boot: every stored secret decrypts', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error');
    try {
      await (app.get(CoreBetterAuthService) as any).checkStoredSecretsDecrypt();
      expect(errors.mock.calls.filter(([message]) => String(message).includes('cannot decrypt'))).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});
