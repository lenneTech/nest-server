/**
 * Rotation of the JWT signing key on an existing deployment, end to end (SEC-27, 12.20.0).
 *
 * The database already holds a signing key without an expiry, as every deployment from before the rotation does.
 * Switching `betterAuth.jwt.jwks.rotationInterval` on must replace it: the next JWT carries a new key, JWTs of the old
 * key work until the grace period is over, and then no longer.
 */
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { symmetricEncrypt } from 'better-auth/crypto';
import cookieParser from 'cookie-parser';
import { PubSub } from 'graphql-subscriptions';
import type { CryptoKey } from 'jose';
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreModule } from '../src';
import envConfig from '../src/config.env';
import { Any } from '../src/core/common/scalars/any.scalar';
import { DateScalar } from '../src/core/common/scalars/date.scalar';
import { JSON as JSONScalar } from '../src/core/common/scalars/json.scalar';
import { CoreBetterAuthModule } from '../src/core/modules/better-auth/core-better-auth.module';
import { CoreBetterAuthService } from '../src/core/modules/better-auth/core-better-auth.service';
import { BetterAuthModule } from '../src/server/modules/better-auth/better-auth.module';
import { UserModule } from '../src/server/modules/user/user.module';
import { deriveTestDbUri } from './db-lifecycle.reporter';

const DAY = 24 * 60 * 60;
const PASSWORD = 'Key-Rotation-Probe-1';

describe('Better-Auth JWT signing key rotation (e2e)', () => {
  const email = `key-rotation-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.com`;
  const config: any = {
    ...envConfig,
    betterAuth: {
      ...envConfig.betterAuth,
      jwt: { jwks: { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY } },
    },
    graphQl: false,
    mongoose: { ...envConfig.mongoose, uri: deriveTestDbUri('key-rotation') },
  };
  let app: any;
  let context: any;
  let oldKeyId: string;
  let oldPrivateKey: CryptoKey;
  let service: CoreBetterAuthService;
  let currentJwt: string;

  const server = () => request(app.getHttpServer());

  /** The claims of a JWT the API issued, signed again with the old key — a JWT from before the rotation */
  async function jwtOfOldKey(): Promise<string> {
    return new SignJWT(decodeJwt(currentJwt))
      .setProtectedHeader({ alg: 'EdDSA', kid: oldKeyId })
      .sign(oldPrivateKey);
  }

  beforeAll(async () => {
    CoreBetterAuthModule.reset();
    @Module({
      imports: [CoreModule.forRoot(config), ScheduleModule.forRoot(), BetterAuthModule.forRoot({}), UserModule],
      providers: [Any, DateScalar, JSONScalar, { provide: 'PUB_SUB', useValue: new PubSub() }],
    })
    class KeyRotationTestModule {}

    const fixture = await Test.createTestingModule({ imports: [KeyRotationTestModule] }).compile();
    service = fixture.get(CoreBetterAuthService);
    context = await (service.getInstance() as any).$context;

    // The key as it lies in the database BEFORE the API starts with the rotation switched on: no expiry
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    oldPrivateKey = privateKey;
    const oldKey = await context.adapter.create({
      data: {
        createdAt: new Date(Date.now() - 200 * DAY * 1000),
        privateKey: JSON.stringify(
          await symmetricEncrypt({ data: JSON.stringify(await exportJWK(privateKey)), key: context.secretConfig }),
        ),
        publicKey: JSON.stringify(await exportJWK(publicKey)),
      },
      model: 'jwks',
    });
    oldKeyId = oldKey.id;

    app = fixture.createNestApplication();
    app.use(cookieParser());
    await app.init();

    const signUp = await server()
      .post('/iam/sign-up/email')
      .send({ email, name: 'Key Rotation', password: PASSWORD, termsAndPrivacyAccepted: true });
    expect(signUp.status, JSON.stringify(signUp.body)).toBe(201);
    const signIn = await server().post('/iam/sign-in/email').send({ email, password: PASSWORD });
    expect(signIn.status, JSON.stringify(signIn.body)).toBe(200);
    const cookie = [signIn.headers['set-cookie']].flat().map((value) => String(value).split(';')[0]);
    const token = await server().get('/iam/token').set('Cookie', cookie.join('; '));
    expect(token.status, JSON.stringify(token.body)).toBe(200);
    currentJwt = token.body.token;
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

  /**
   * @regression   SEC-27 — a signing key without an expiry signs forever, so switching the rotation on for an existing
   *   deployment rotated nothing.
   * @seen-failing Drop the startJwksRotation() call from CoreBetterAuthService.onApplicationBootstrap()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-rotation-not-started-at-boot` in tests/regression-mutations.json.
   */
  it('signs with a new key that expires after the interval, instead of the old key without an expiry', async () => {
    const kid = decodeProtectedHeader(currentJwt).kid as string;
    expect(kid).not.toBe(oldKeyId);

    const minted = await context.adapter.findOne({ model: 'jwks', where: [{ field: 'id', value: kid }] });
    const lifetime = new Date(minted.expiresAt).getTime() - Date.now();
    expect(lifetime).toBeGreaterThan(29 * DAY * 1000);
    expect(lifetime).toBeLessThanOrEqual(30 * DAY * 1000);
    expect(await service.verifyJwtToken(currentJwt)).not.toBeNull();
  });

  it('accepts and publishes the old key within the grace period, and neither after it', async () => {
    const published = async () => (await server().get('/iam/jwks')).body.keys.map((key: any) => key.kid);
    const jwt = await jwtOfOldKey();

    expect(await service.verifyJwtToken(jwt)).not.toBeNull();
    expect(await published()).toContain(oldKeyId);

    await context.adapter.update({
      model: 'jwks',
      update: { expiresAt: new Date(Date.now() - 3 * DAY * 1000) },
      where: [{ field: 'id', value: oldKeyId }],
    });

    expect(await service.verifyJwtToken(jwt)).toBeNull();
    expect(await published()).not.toContain(oldKeyId);
    expect(await service.verifyJwtToken(currentJwt)).not.toBeNull();
  });
});
