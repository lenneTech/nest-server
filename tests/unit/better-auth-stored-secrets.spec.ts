/**
 * Better-Auth encrypts the private key of its JWT signing key (`jwks`) and the TOTP secrets of two-factor users
 * (`twoFactor`) with its secret. A deployment that took over its database under a NEW `betterAuth.secret` booted without
 * complaint, and the only symptom was a 500 on every `GET /iam/token` ("Failed to decrypt private key") or two-factor
 * users who could not sign in, possibly for months. Since 11.46.15 `checkStoredSecretsDecrypt()` test-decrypts both at
 * boot and logs ONE error per finding.
 *
 * The rows are encrypted with Better-Auth's own `symmetricEncrypt()`, so a change of Better-Auth's format shows here.
 */
import { symmetricEncrypt } from 'better-auth/crypto';
import { describe, expect, it, vi } from 'vitest';

import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';

const OLD_SECRET = 'the-secret-the-data-was-written-under-0001';
const NEW_SECRET = 'a-different-secret-configured-later-00002';

interface FakeOptions {
  findMany?: (query: { limit?: number; model: string }) => Promise<any[]>;
  plugins?: { id: string; options?: any }[];
  /** What Better-Auth exposes as `secretConfig`: a string, or the versioned config of BETTER_AUTH_SECRETS */
  secret: string | object;
}

/** A CoreBetterAuthService whose Better-Auth context holds the given secret, plugins and stored rows */
function serviceWith(options: FakeOptions) {
  const errors: string[] = [];
  const findMany = vi.fn(options.findMany ?? (async () => []));
  const service = Object.create(CoreBetterAuthService.prototype, {
    getBasePath: { value: () => '/iam' },
    getInstance: {
      value: () => ({
        $context: Promise.resolve({
          adapter: { findMany },
          options: { plugins: options.plugins ?? [{ id: 'jwt' }, { id: 'two-factor' }] },
          secretConfig: options.secret,
        }),
      }),
    },
    isEnabled: { value: () => true },
    logger: { value: { debug: () => undefined, error: (message: string) => errors.push(message) } },
  }) as CoreBetterAuthService;
  return { errors, findMany, service };
}

const check = async (service: CoreBetterAuthService) =>
  (service as unknown as { checkStoredSecretsDecrypt(): Promise<void> }).checkStoredSecretsDecrypt();

/** A `jwks` row as the JWT plugin stores it: the encrypted private JWK, JSON-stringified */
async function jwksRow(secret: string, createdAt: Date, expiresAt?: Date) {
  return {
    createdAt,
    expiresAt,
    id: `key-${createdAt.getTime()}`,
    privateKey: JSON.stringify(await symmetricEncrypt({ data: JSON.stringify({ d: 'x', kty: 'OKP' }), key: secret })),
    publicKey: JSON.stringify({ kty: 'OKP' }),
  };
}

describe('CoreBetterAuthService: stored secrets decrypt with the secret in use (11.46.15)', () => {
  it('logs one error when the newest JWT signing key was written under another secret', async () => {
    const rows = [await jwksRow(OLD_SECRET, new Date('2026-10-01'))];
    const findMany = async ({ model }: { model: string }) => (model === 'jwks' ? rows : []);

    const quiet = serviceWith({ findMany, secret: OLD_SECRET });
    await check(quiet.service);
    expect(quiet.errors).toEqual([]);

    const failing = serviceWith({ findMany, secret: NEW_SECRET });
    await check(failing.service);
    expect(failing.errors).toHaveLength(1);
    expect(failing.errors[0]).toContain('`jwks`');
    expect(failing.errors[0]).toContain('/iam/token');
    expect(failing.errors[0]).not.toContain(NEW_SECRET);
  });

  it('judges the key that signs: an expired or older key under the old secret is not reported', async () => {
    const rows = [
      await jwksRow(OLD_SECRET, new Date('2026-09-01')),
      await jwksRow(NEW_SECRET, new Date('2026-11-01')),
      await jwksRow(OLD_SECRET, new Date('2026-12-01'), new Date('2026-12-02')),
    ];
    const { errors, service } = serviceWith({
      findMany: async ({ model }) => (model === 'jwks' ? rows : []),
      secret: NEW_SECRET,
    });

    await check(service);

    expect(errors).toEqual([]);
  });

  it('skips the JWT key when private key encryption is off or the keys come from a custom adapter', async () => {
    const plainRow = { createdAt: new Date(), id: 'plain', privateKey: JSON.stringify({ d: 'x', kty: 'OKP' }) };
    for (const options of [{ jwks: { disablePrivateKeyEncryption: true } }, { adapter: { getJwks: async () => [] } }]) {
      const { errors, findMany, service } = serviceWith({
        findMany: async () => [plainRow],
        plugins: [{ id: 'jwt', options }],
        secret: NEW_SECRET,
      });
      await check(service);
      expect(errors).toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
    }
  });

  it('logs one error when two-factor secrets were written under another secret, and stays quiet otherwise', async () => {
    const totp = async (secret: string) => ({
      secret: await symmetricEncrypt({ data: 'JBSWY3DPEHPK3PXP', key: secret }),
      userId: 'u1',
    });
    const rows = [await totp(OLD_SECRET), await totp(OLD_SECRET)];
    const failing = serviceWith({
      findMany: async ({ model }) => (model === 'twoFactor' ? rows : []),
      plugins: [{ id: 'two-factor' }],
      secret: NEW_SECRET,
    });
    await check(failing.service);
    expect(failing.errors).toHaveLength(1);
    expect(failing.errors[0]).toContain('`twoFactor`');
    expect(failing.errors[0]).toContain('2 of 2');
    expect(failing.findMany).toHaveBeenCalledWith({ limit: 5, model: 'twoFactor' });

    const quiet = serviceWith({
      findMany: async ({ model }) => (model === 'twoFactor' ? rows : []),
      plugins: [{ id: 'two-factor' }],
      secret: OLD_SECRET,
    });
    await check(quiet.service);
    expect(quiet.errors).toEqual([]);
  });

  it('decrypts with the secretConfig Better-Auth uses, so rotated secrets (BETTER_AUTH_SECRETS) are no false alarm', async () => {
    const rotated = (keys: [number, string][], legacySecret?: string) => ({
      currentVersion: keys[0][0],
      keys: new Map(keys),
      legacySecret,
    });
    const versioned = await jwksRow(rotated([[1, OLD_SECRET]]) as any, new Date('2026-10-01'));
    const bare = await jwksRow(OLD_SECRET, new Date('2026-10-01'));
    const run = async (row: any, secretConfig: object) => {
      const fake = serviceWith({
        findMany: async ({ model }) => (model === 'jwks' ? [row] : []),
        plugins: [{ id: 'jwt' }],
        secret: secretConfig,
      });
      await check(fake.service);
      return fake.errors;
    };

    // The old version is still listed, or the old bare secret is the legacy secret: readable, no report
    expect(
      await run(
        versioned,
        rotated([
          [2, NEW_SECRET],
          [1, OLD_SECRET],
        ]),
      ),
    ).toEqual([]);
    expect(await run(bare, rotated([[2, NEW_SECRET]], OLD_SECRET))).toEqual([]);
    // The old version was dropped: not readable, reported
    expect(await run(versioned, rotated([[2, NEW_SECRET]]))).toHaveLength(1);
  });

  it('runs at application bootstrap', async () => {
    const checkStoredSecretsDecrypt = vi.fn(async () => undefined);
    const service = Object.create(CoreBetterAuthService.prototype, {
      checkStoredSecretsDecrypt: { value: checkStoredSecretsDecrypt },
      prepareOpenApiSchema: { value: async () => undefined },
      startExpirySweep: { value: () => undefined },
      warnUndecidedClientIp: { value: async () => undefined },
    }) as CoreBetterAuthService;

    await service.onApplicationBootstrap();

    expect(checkStoredSecretsDecrypt).toHaveBeenCalledTimes(1);
  });

  it('never breaks the boot: a failing read is skipped, and nothing is read without the plugins', async () => {
    const broken = serviceWith({
      findMany: async () => {
        throw new Error('database unreachable');
      },
      secret: NEW_SECRET,
    });
    await expect(check(broken.service)).resolves.toBeUndefined();
    expect(broken.errors).toEqual([]);

    const none = serviceWith({ plugins: [], secret: NEW_SECRET });
    await check(none.service);
    expect(none.findMany).not.toHaveBeenCalled();
  });
});
