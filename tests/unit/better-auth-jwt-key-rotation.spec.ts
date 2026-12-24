import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { jwt as jwtPlugin, resolveSigningKey } from 'better-auth/plugins';
import type { CryptoKey, JWK } from 'jose';
import { exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { IBetterAuthJwtConfig } from '../../src/core/common/interfaces/server-options.interface';
import { createBetterAuthInstance } from '../../src/core/modules/better-auth/better-auth.config';
import { assertJwksRotation } from '../../src/core/modules/better-auth/core-better-auth-jwks.helper';
import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';

/**
 * Signing keys of the Better-Auth JWTs (SEC-27): the verifier takes the algorithm from the stored key, never from the
 * token, and a key that was rotated out verifies only until its grace period is over.
 */
const BASE_URL = 'https://api.example.test';
const SECRET = 'a-test-secret-with-at-least-32-characters';
const SUB = '64b7f0c2a1b2c3d4e5f60718';
const DAY = 24 * 60 * 60;

type KeyRow = { alg?: string; createdAt: Date; expiresAt?: Date | null | string; id: string; publicKey: string };

let ed: { privateKey: CryptoKey; publicJwk: JWK };
let ec: { privateKey: CryptoKey; publicJwk: JWK };
let rsa: { privateKey: CryptoKey; publicJwk: JWK };

async function pair(alg: string) {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  return { privateKey, publicJwk: await exportJWK(publicKey) };
}

beforeAll(async () => {
  [ed, ec, rsa] = await Promise.all([pair('EdDSA'), pair('ES256'), pair('RS256')]);
});

function row(id: string, jwk: JWK, extra: Partial<KeyRow> = {}): KeyRow {
  return { createdAt: new Date(Date.now() - 40 * DAY * 1000), id, publicKey: JSON.stringify(jwk), ...extra };
}

function serviceWith(rows: KeyRow[], jwt: IBetterAuthJwtConfig | true = true, plugin: Record<string, any> = {}) {
  const connection = {
    collection: () => ({
      find: () => ({ toArray: async () => rows }),
      findOne: async (filter: { id: string }) => rows.find((r) => r.id === filter.id) ?? null,
    }),
  };
  const adapter = {
    deleteMany: vi.fn(async ({ where }: any) => {
      const kept = rows.filter((r) => !r.expiresAt || new Date(r.expiresAt) > where[0].value);
      return rows.splice(0, rows.length, ...kept).length;
    }),
    findMany: vi.fn(async () => rows),
    update: vi.fn(async ({ update, where }: any) => {
      const found = rows.find((r) => r.id === where[0].value);
      return found ? Object.assign(found, update) : null;
    }),
  };
  const jwks = typeof jwt === 'object' ? jwt.jwks : undefined;
  const service = new CoreBetterAuthService(
    {
      $context: Promise.resolve({
        adapter,
      }),
      api: {},
      options: { baseURL: BASE_URL, plugins: [{ id: 'jwt', options: { jwks, ...plugin } }] },
    } as any,
    connection as any,
    { jwt, secret: SECRET } as any,
  );
  const logger = { debug: vi.fn(), error: vi.fn(), log: vi.fn(), warn: vi.fn() };
  (service as any).logger = logger;
  // The session binding (12.11.0) has its own spec; here the session is live
  vi.spyOn(service as any, 'isJwtSessionLive').mockResolvedValue(true);
  return { adapter, logger, service };
}

function token(alg: string, key: CryptoKey | Uint8Array, kid?: string, claims: { aud?: string; iss?: string } = {}) {
  const jwt = new SignJWT({ sid: 'session-a' })
    .setProtectedHeader(kid ? { alg, kid } : { alg })
    .setSubject(SUB)
    .setIssuedAt()
    .setExpirationTime('5m');
  if (claims.iss) {
    jwt.setIssuer(claims.iss);
  }
  if (claims.aud) {
    jwt.setAudience(claims.aud);
  }
  return jwt.sign(key);
}

const own = { aud: BASE_URL, iss: BASE_URL };

describe('Better-Auth JWT: algorithm of the stored key', () => {
  it('verifies with the algorithm of the stored key, with and without a stored `alg`', async () => {
    const { service } = serviceWith([
      row('ed-legacy', ed.publicJwk),
      row('ed', ed.publicJwk, { alg: 'EdDSA' }),
      row('ec-legacy', ec.publicJwk),
      row('ec', ec.publicJwk, { alg: 'ES256' }),
      row('rsa', rsa.publicJwk, { alg: 'RS256' }),
    ]);
    for (const [kid, alg, key] of [
      ['ed-legacy', 'EdDSA', ed.privateKey],
      ['ed', 'EdDSA', ed.privateKey],
      ['ec-legacy', 'ES256', ec.privateKey],
      ['ec', 'ES256', ec.privateKey],
      ['rsa', 'RS256', rsa.privateKey],
    ] as const) {
      expect((await service.verifyJwtToken(await token(alg, key, kid, own)))?.sub, kid).toBe(SUB);
    }
  });

  it('verifies with an RSA key without a stored `alg` as the project’s own plugin signs', async () => {
    const { service } = serviceWith([row('rsa-legacy', rsa.publicJwk)], true, {
      jwks: { keyPairConfig: { alg: 'RS256' } },
    });
    expect((await service.verifyJwtToken(await token('RS256', rsa.privateKey, 'rsa-legacy', own)))?.sub).toBe(SUB);
  });

  /**
   * @regression   SEC-27 — the verifier imported the stored key under the algorithm the TOKEN named and called
   *   jwtVerify() without an allow list, so the token chose how it was checked. An RSA key stored for RS256 accepted a
   *   PS256 token.
   * @seen-failing Take the algorithm from the token header again in CoreBetterAuthService.verifyJwksToken()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-algorithm-from-token-header` in tests/regression-mutations.json.
   */
  it('refuses a token signed with another algorithm than the stored key names, and says so', async () => {
    const { logger, service } = serviceWith([row('rsa', rsa.publicJwk, { alg: 'RS256' })]);
    const jwk = await exportJWK(rsa.privateKey);
    const ps256 = (await importJWK(jwk, 'PS256')) as CryptoKey;

    expect(await service.verifyJwtToken(await token('PS256', ps256, 'rsa', own))).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain('invalid signature');
  });

  /**
   * @regression   SEC-27 — the HS256 branch checked neither issuer nor audience, so a token signed with the secret for
   *   another purpose or another API sharing the secret was accepted.
   * @seen-failing Drop audience and issuer from jwtVerify() in CoreBetterAuthService.verifyHs256Token()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-hs256-without-issuer` in tests/regression-mutations.json.
   */
  it('accepts an HS256 token only for its own issuer and audience', async () => {
    const { service } = serviceWith([]);
    const secret = new TextEncoder().encode(SECRET);

    expect((await service.verifyJwtToken(await token('HS256', secret, undefined, own)))?.sub).toBe(SUB);
    expect(await service.verifyJwtToken(await token('HS256', secret))).toBeNull();
    const other = 'https://other.example.test';
    expect(await service.verifyJwtToken(await token('HS256', secret, undefined, { ...own, iss: other }))).toBeNull();
    expect(await service.verifyJwtToken(await token('HS256', secret, undefined, { ...own, aud: other }))).toBeNull();
  });
});

describe('Better-Auth JWT: rotated signing keys', () => {
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

  /**
   * @regression   SEC-27 — the verifier ignored `expiresAt` of a signing key: /iam/jwks stopped publishing a rotated
   *   key after its grace period, the API itself accepted its tokens forever, so rotation retired nothing.
   * @seen-failing Drop the isRetiredJwk() check from CoreBetterAuthService.verifyJwksToken()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-retired-key-accepted` in tests/regression-mutations.json.
   */
  it('verifies with a rotated key within the grace period and not after it', async () => {
    const { logger, service } = serviceWith(
      [
        row('current', ed.publicJwk, { expiresAt: new Date(Date.now() + DAY * 1000) }),
        row('in-grace', ed.publicJwk, { expiresAt: ago(DAY) }),
        row('in-grace-iso', ed.publicJwk, { expiresAt: ago(DAY).toISOString() }),
        row('retired', ed.publicJwk, { expiresAt: ago(3 * DAY) }),
      ],
      { jwks: { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY } },
    );
    const verify = async (kid: string) => service.verifyJwtToken(await token('EdDSA', ed.privateKey, kid, own));

    expect((await verify('current'))?.sub).toBe(SUB);
    expect((await verify('in-grace'))?.sub).toBe(SUB);
    expect((await verify('in-grace-iso'))?.sub).toBe(SUB);
    expect(await verify('retired')).toBeNull();
    expect(String(logger.warn.mock.calls[0][0])).toContain('unknown signing key');
  });

  it('uses the grace period of Better-Auth (30 days) when none is configured, and none for a key without expiry', async () => {
    const { service } = serviceWith([
      row('in-grace', ed.publicJwk, { expiresAt: ago(29 * DAY) }),
      row('retired', ed.publicJwk, { expiresAt: ago(31 * DAY) }),
      row('no-expiry', ed.publicJwk, { expiresAt: null }),
    ]);
    const verify = async (kid: string) => service.verifyJwtToken(await token('EdDSA', ed.privateKey, kid, own));

    expect((await verify('in-grace'))?.sub).toBe(SUB);
    expect(await verify('retired')).toBeNull();
    expect((await verify('no-expiry'))?.sub).toBe(SUB);
  });

  /**
   * @regression   SEC-27 — Better-Auth stamps `expiresAt` only on keys it mints while `rotationInterval` is set, and a
   *   key without it signs forever: switching the rotation on for an existing deployment rotated nothing.
   * @seen-failing Return early in CoreBetterAuthService.expireJwksWithoutExpiry()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-rotation-skips-existing-key` in tests/regression-mutations.json.
   */
  it('gives keys from before the rotation an expiry: creation plus interval, at the earliest now', async () => {
    const start = Date.now();
    const rows = [
      row('old', ed.publicJwk, { createdAt: ago(200 * DAY) }),
      row('young', ed.publicJwk, { createdAt: ago(10 * DAY), expiresAt: null }),
      row('rotating', ed.publicJwk, { expiresAt: new Date(start + 5 * DAY * 1000) }),
    ];
    const { adapter, service } = serviceWith(rows, { jwks: { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY } });

    await (service as any).expireJwksWithoutExpiry();

    const [old, young, rotating] = rows.map((r) => (r.expiresAt as Date).getTime());
    expect(old).toBeGreaterThanOrEqual(start);
    expect(old).toBeLessThanOrEqual(Date.now());
    expect(Math.abs(young - (start + 20 * DAY * 1000))).toBeLessThan(5000);
    expect(rotating).toBe(start + 5 * DAY * 1000);
    expect(adapter.update).toHaveBeenCalledTimes(2);
    // Tokens of the retired key still verify: its grace period starts now, not at a date in the past
    expect((await service.verifyJwtToken(await token('EdDSA', ed.privateKey, 'old', own)))?.sub).toBe(SUB);
  });

  /**
   * @regression   SEC-27 — the step ran at boot only: during a rolling deployment an old replica without the rotation
   *   mints a key without an expiry, and the new replicas signed with it until the next restart.
   * @seen-failing Do not schedule the upkeep in CoreBetterAuthService.startJwksRotation()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-rotation-only-at-boot` in tests/regression-mutations.json.
   * @seen-failing Run the upkeep once more at boot instead of every 15 minutes in the same method — registered as mutation
   *   `jwt-rotation-upkeep-not-repeated` in tests/regression-mutations.json.
   */
  it('also expires a key another replica mints without an expiry after the boot', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const rows = [row('old', ed.publicJwk, { createdAt: new Date() })];
      const { service } = serviceWith(rows, { jwks: { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY } });
      await (service as any).startJwksRotation();
      // The sweep starts its first run at once; let it finish, so only a LATER run can see the key minted next
      await (service as any).jwksSweep.runNow();
      rows.push(row('minted-by-old-replica', ed.publicJwk, { createdAt: new Date() }));
      await vi.advanceTimersByTimeAsync(0);
      expect(rows[1].expiresAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await service.onModuleDestroy();
      expect(rows[1].expiresAt).toBeInstanceOf(Date);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * @regression   SEC-27 — nothing deleted retired keys. Better-Auth reads at most 100 rows of `jwks`: with 100 expired
   *   keys it found no live one, minted a key for every JWT and published none of them.
   * @seen-failing Drop the deleteRetiredJwks() call from CoreBetterAuthService.startJwksRotation()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-retired-keys-pile-up` in tests/regression-mutations.json.
   */
  it('deletes the keys whose grace period is over, and only those', async () => {
    const rows = [
      row('retired', ed.publicJwk, { expiresAt: ago(3 * DAY) }),
      row('in-grace', ed.publicJwk, { expiresAt: ago(DAY) }),
      row('current', ed.publicJwk, { expiresAt: new Date(Date.now() + DAY * 1000) }),
      row('no-expiry', ed.publicJwk),
    ];
    const { service } = serviceWith(rows, { jwks: { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY } });
    await (service as any).startJwksRotation();
    await service.onModuleDestroy();
    expect(rows.map((r) => r.id)).toEqual(['in-grace', 'current', 'no-expiry']);
  });

  it('refuses settings that keep more keys than Better-Auth reads, or that are no seconds', () => {
    expect(() => assertJwksRotation({ rotationInterval: 60 * 60 })).toThrow('more than 50 signing keys');
    expect(() => assertJwksRotation({ rotationInterval: 0 })).toThrow('above 0');
    expect(() => assertJwksRotation({ gracePeriod: DAY, rotationInterval: 60 * 60 })).not.toThrow();
    expect(() => assertJwksRotation({ rotationInterval: DAY })).not.toThrow();
    expect(() => assertJwksRotation({ gracePeriod: 5 })).not.toThrow();
  });

  it('leaves the keys alone without a rotation, with a key store of its own, and after a failure', async () => {
    const unset = serviceWith([row('old', ed.publicJwk)]);
    await (unset.service as any).startJwksRotation();
    expect(unset.adapter.findMany).not.toHaveBeenCalled();

    const jwt = { jwks: { rotationInterval: 30 * DAY } };
    const foreign = serviceWith([row('old', ed.publicJwk)], jwt, { adapter: { getJwks: async () => [] } });
    await (foreign.service as any).startJwksRotation();
    await foreign.service.onModuleDestroy();
    expect(foreign.adapter.update).not.toHaveBeenCalled();

    const failing = serviceWith([row('old', ed.publicJwk)], jwt);
    failing.adapter.update.mockRejectedValue(new Error('no write access'));
    await expect((failing.service as any).startJwksRotation()).resolves.toBeUndefined();
    await failing.service.onModuleDestroy();
    expect(String(failing.logger.warn.mock.calls[0][0])).toContain('no write access');
  });

  it('hands rotationInterval and gracePeriod to the JWT plugin, and nothing when unset', async () => {
    const collection = () => ({ createIndex: async () => undefined, findOne: async () => null });
    const jwks = async (jwt: IBetterAuthJwtConfig | true) => {
      const result = createBetterAuthInstance({
        config: { baseUrl: BASE_URL, enabled: true, jwt, secret: SECRET } as any,
        db: { collection } as any,
      } as any);
      const context: any = await result!.instance.$context;
      return context.options.plugins.find((plugin: any) => plugin.id === 'jwt').options.jwks;
    };

    const rotation = { gracePeriod: 2 * DAY, rotationInterval: 30 * DAY };
    expect(await jwks({ jwks: rotation })).toEqual(rotation);
    expect(await jwks(true)).toBeUndefined();
  });
});

describe('Better-Auth JWT: the next signing key', () => {
  const HOUR = 60 * 60;

  /** The real Better-Auth with its JWT plugin on an in-memory store, next to the upkeep of nest-server */
  async function realInstance(rotationInterval = 30 * DAY, gracePeriod = 2 * DAY) {
    const db: Record<string, any[]> = { account: [], jwks: [], session: [], user: [], verification: [] };
    const options = { jwks: { gracePeriod, rotationInterval } };
    const instance = betterAuth({
      baseURL: BASE_URL,
      database: memoryAdapter(db),
      plugins: [jwtPlugin(options)],
      secret: SECRET,
    });
    const context = await instance.$context;
    const replica = () => {
      const service = new CoreBetterAuthService(instance as any, {} as any, { jwt: options, secret: SECRET } as any);
      (service as any).logger = { debug: vi.fn(), error: vi.fn(), log: vi.fn(), warn: vi.fn() };
      return service as any;
    };
    const sign = () => resolveSigningKey({ context } as any, options);
    const mint = (count: number) => Promise.all(Array.from({ length: count }, () => sign()));
    return { burst: mint, db, replica, sign };
  }

  const burst = (sign: () => Promise<unknown>) => Promise.all(Array.from({ length: 150 }, () => sign()));

  /**
   * @regression   SEC-168 — Better-Auth mints the next key only when a request finds none, and without a lock: 150
   *   requests at the moment of the expiry minted 150 keys, more than the 100 it reads.
   * @seen-failing Drop the renewSigningJwk() call from CoreBetterAuthService.startJwksRotation()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-next-key-minted-per-request` in tests/regression-mutations.json.
   */
  it('exists before the current one expires, so a burst at the expiry mints none', async () => {
    const { db, replica, sign } = await realInstance();
    await sign();
    expect(db.jwks).toHaveLength(1);
    db.jwks[0].expiresAt = new Date(Date.now() + 30 * 60 * 1000);

    const service = replica();
    await service.startJwksRotation();
    await service.onModuleDestroy();
    expect(db.jwks).toHaveLength(2);

    db.jwks[0].expiresAt = new Date(Date.now() - 1000);
    const keys = await burst(sign);
    expect(db.jwks).toHaveLength(2);
    expect(new Set(keys.map((key: any) => key.kid))).toEqual(new Set([db.jwks[1].id]));
  });

  it('is there at once when the rotation is switched on for a key older than the interval', async () => {
    const { db, replica, sign } = await realInstance();
    await sign();
    Object.assign(db.jwks[0], { createdAt: new Date(Date.now() - 200 * DAY * 1000), expiresAt: null });

    const service = replica();
    // The memory store counts `null` as smaller than any date and would delete the key; MongoDB and SQL keep it
    service.deleteRetiredJwks = vi.fn();
    await service.startJwksRotation();
    await service.onModuleDestroy();
    await burst(sign);
    expect(db.jwks).toHaveLength(2);
  });

  it('is minted once per replica at most, and not again on the next runs', async () => {
    const { db, replica, sign } = await realInstance();
    await sign();
    db.jwks[0].expiresAt = new Date(Date.now() + 30 * 60 * 1000);
    const [first, second] = [replica(), replica()];

    await Promise.all([first.renewSigningJwk(), second.renewSigningJwk()]);
    const minted = db.jwks.length - 1;
    expect(minted).toBeGreaterThanOrEqual(1);
    expect(minted).toBeLessThanOrEqual(2);

    await first.renewSigningJwk();
    await second.renewSigningJwk();
    expect(db.jwks).toHaveLength(1 + minted);
  });

  /**
   * @regression   SEC-168 — an installation whose keys had already piled up stayed broken: Better-Auth read 100 expired
   *   keys, did not see the live one behind them and minted a key for every JWT.
   * @seen-failing Drop the deleteSupersededJwks() call from CoreBetterAuthService.startJwksRotation()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-key-pile-never-heals` in tests/regression-mutations.json.
   */
  it('heals an installation whose keys already piled up, and keeps the keys that may still verify', async () => {
    const { db, replica, sign } = await realInstance();
    await burst(sign);
    expect(db.jwks).toHaveLength(150);
    const now = Date.now();
    db.jwks.forEach((key, index) =>
      Object.assign(key, {
        createdAt: new Date(now - 30 * DAY * 1000 + index),
        expiresAt: new Date(now - 1000 + index),
      }),
    );
    const last = db.jwks[149].id;
    // Better-Auth reads the first 100 only, all expired: it mints a key for every JWT
    await sign();
    await sign();
    expect(db.jwks).toHaveLength(152);

    const service = replica();
    await service.startJwksRotation();
    await service.onModuleDestroy();
    expect(db.jwks.map((key) => key.id)).toContain(last);
    expect(db.jwks).toHaveLength(4);
    await burst(sign);
    expect(db.jwks).toHaveLength(4);
  });

  /**
   * @regression   SEC-168 — with more than 100 live keys Better-Auth signs with the newest of the 100 it reads, not with
   *   the newest one stored: the clean-up deleted that key and the JWTs of the last minutes were refused.
   * @seen-failing Do not spare the key Better-Auth signs with in CoreBetterAuthService.deleteSupersededJwks()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-key-pile-loses-signing-key` in tests/regression-mutations.json.
   */
  it('keeps the key Better-Auth signs with, also when it is not the newest one', async () => {
    const { db, replica, sign } = await realInstance();
    await burst(sign);
    db.jwks.forEach((key, index) => Object.assign(key, { createdAt: new Date(Date.now() - 5 * DAY * 1000 + index) }));
    const signing = ((await sign()) as any).kid;
    expect(signing).toBe(db.jwks[99].id);
    const newest = db.jwks[149].id;

    await replica().deleteSupersededJwks();
    expect(db.jwks.map((key) => key.id)).toEqual([signing, newest]);
  });

  it('deletes no key of a healthy rotation, of the last day or of another algorithm', async () => {
    // One key a day and 50 days of grace: the most assertJwksRotation() lets through
    const healthy = await realInstance(DAY, 50 * DAY);
    await healthy.burst(60);
    healthy.db.jwks.forEach((key, index) =>
      Object.assign(key, { createdAt: new Date(Date.now() - (60 - index) * DAY * 1000) }),
    );
    await healthy.replica().deleteSupersededJwks();
    expect(healthy.db.jwks).toHaveLength(60);

    const young = await realInstance(HOUR);
    await young.burst(80);
    young.db.jwks.forEach((key) => Object.assign(key, { createdAt: new Date(Date.now() - 20 * HOUR * 1000) }));
    await young.replica().deleteSupersededJwks();
    expect(young.db.jwks).toHaveLength(80);

    const { burst: mint, db, replica } = await realInstance();
    await mint(80);
    db.jwks.forEach((key, index) => Object.assign(key, { createdAt: new Date(Date.now() - 5 * DAY * 1000 + index) }));
    Object.assign(db.jwks[0], { alg: 'RS256' });
    const kept = [db.jwks[0].id, db.jwks[79].id];
    await replica().deleteSupersededJwks();
    expect(db.jwks.map((key) => key.id)).toEqual(kept);
  });

  it('waits while the current key lasts, also with an interval shorter than the lead time', async () => {
    const long = await realInstance();
    await long.sign();
    await long.replica().renewSigningJwk();
    expect(long.db.jwks).toHaveLength(1);

    const short = await realInstance(HOUR);
    await short.sign();
    await short.replica().renewSigningJwk();
    expect(short.db.jwks).toHaveLength(1);
    short.db.jwks[0].expiresAt = new Date(Date.now() + 20 * 60 * 1000);
    await short.replica().renewSigningJwk();
    await short.replica().renewSigningJwk();
    expect(short.db.jwks).toHaveLength(2);
  });
});
