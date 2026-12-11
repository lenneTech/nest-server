/**
 * nest-server signs the session cookies it sets and forwards with the secret Better-Auth signs with (11.46.15).
 *
 * With Better-Auth's secret rotation (`betterAuth.secrets`, `betterAuth.options.secrets`, or the environment variable
 * `BETTER_AUTH_SECRETS`) Better-Auth signs with the FIRST entry, and `betterAuth.secret` only reads data written before
 * the rotation. nest-server used to sign with `betterAuth.secret`, so Better-Auth's own routes (`get-session`,
 * `/token`, two-factor, passkey) refused every cookie nest-server set: after a sign-in through nest-server the frontend
 * saw nobody signed in. Every case compares with the secret a REAL instance signs with, and the cookie signature with
 * Better-Auth's own `makeSignature()`.
 */
import { makeSignature } from 'better-auth/crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { createBetterAuthInstance } from '../../src/core/modules/better-auth/better-auth.config';
import {
  betterAuthRotationSecret,
  normalizeBetterAuthSecrets,
  resolveBetterAuthSigningSecret,
} from '../../src/core/modules/better-auth/core-better-auth-signing-secret.helper';
import { signCookieValue } from '../../src/core/modules/better-auth/core-better-auth-web.helper';

const OLD_SECRET = 'old-secret-the-data-was-written-under-Xq7#Lm2!';
const NEW_SECRET = 'new-secret-current-after-the-rotation-Pz9$Kw4&';
const OTHER_SECRET = 'a-third-secret-of-an-earlier-rotation-Hb3%Rt8*';

const fakeDb: any = {
  collection: () => ({
    createIndex: async () => undefined,
    findOne: async () => null,
    insertOne: async () => ({ insertedId: 'x' }),
  }),
};

/** The secret a real instance signs with, and the one nest-server resolves for the same configuration */
async function signingSecrets(config: Record<string, unknown>, env?: string) {
  if (env !== undefined) {
    process.env.BETTER_AUTH_SECRETS = env;
  }
  const instance = createBetterAuthInstance({ config: { enabled: true, ...config } as any, db: fakeDb })!
    .instance as any;
  // Better-Auth reads BETTER_AUTH_SECRETS while it builds its context, so the variable stays set until then
  const context = await instance.$context;
  return { betterAuth: context.secret as string, nestServer: resolveBetterAuthSigningSecret(instance, config as any) };
}

describe('nest-server signs with the secret Better-Auth signs with (11.46.15)', () => {
  afterEach(() => {
    delete process.env.BETTER_AUTH_SECRETS;
  });

  it('is betterAuth.secret without rotation, as before', async () => {
    const { betterAuth, nestServer } = await signingSecrets({ secret: OLD_SECRET });

    expect(nestServer).toBe(betterAuth);
    expect(nestServer).toBe(OLD_SECRET);
  });

  /**
   * @regression   11.46.15 — with Better-Auth's secret rotation, nest-server signed its session cookies with
   *   `betterAuth.secret` (the OLD secret) while Better-Auth verified them with the current one: after a sign-in through
   *   nest-server, `/iam/get-session` found no session and `/iam/token` answered 401.
   * @seen-failing Drop the rotation branch from resolveBetterAuthSigningSecret()
   *   (src/core/modules/better-auth/core-better-auth-signing-secret.helper.ts) — registered as mutation
   *   `better-auth-signing-secret-ignores-rotation` in tests/regression-mutations.json.
   */
  it('is the current secret with rotation, from every source Better-Auth reads', async () => {
    const sources = [
      await signingSecrets({ secret: OLD_SECRET, secrets: [{ value: NEW_SECRET, version: 1 }] }),
      await signingSecrets({ secret: OLD_SECRET, secrets: `2:${NEW_SECRET},1:${OTHER_SECRET}` }),
      await signingSecrets({ options: { secrets: [{ value: NEW_SECRET, version: 3 }] }, secret: OLD_SECRET }),
      await signingSecrets({ secret: OLD_SECRET }, `1:${NEW_SECRET}`),
    ];

    for (const { betterAuth, nestServer } of sources) {
      expect(betterAuth).toBe(NEW_SECRET);
      expect(nestServer).toBe(betterAuth);
    }
  });

  it('lets betterAuth.options.secrets win over betterAuth.secrets, as Better-Auth does', async () => {
    const { betterAuth, nestServer } = await signingSecrets({
      options: { secrets: [{ value: NEW_SECRET, version: 5 }] },
      secret: OLD_SECRET,
      secrets: [{ value: OTHER_SECRET, version: 4 }],
    });

    expect(betterAuth).toBe(NEW_SECRET);
    expect(nestServer).toBe(NEW_SECRET);
  });

  /**
   * @regression   11.46.15 — a `betterAuth.options.secrets` value with surrounding whitespace (a secret file read with
   *   its trailing newline) reaches Better-Auth verbatim, while nest-server trimmed it: both signed with different
   *   secrets again, and every cookie nest-server set was refused by Better-Auth's own routes.
   * @seen-failing Trim the options.secrets value in betterAuthRotationSecret()
   *   (src/core/modules/better-auth/core-better-auth-signing-secret.helper.ts) — registered as mutation
   *   `better-auth-signing-secret-trims-options-secrets` in tests/regression-mutations.json.
   */
  it('takes a betterAuth.options.secrets value verbatim, as Better-Auth does', async () => {
    const padded = `${NEW_SECRET}\n`;
    const { betterAuth, nestServer } = await signingSecrets({
      options: { secrets: [{ value: padded, version: 1 }] },
      secret: OLD_SECRET,
    });

    expect(betterAuth).toBe(padded);
    expect(nestServer).toBe(betterAuth);
  });

  it('signs a cookie exactly as Better-Auth verifies it', async () => {
    const { betterAuth, nestServer } = await signingSecrets({
      secret: OLD_SECRET,
      secrets: [{ value: NEW_SECRET, version: 1 }],
    });
    const token = 'session-token-value';

    const [value, signature] = signCookieValue(token, nestServer!).split(/\.(?=[^.]*$)/);

    expect(value).toBe(token);
    expect(signature).toBe(await makeSignature(token, betterAuth));
  });

  it('reads BETTER_AUTH_SECRETS like Better-Auth: the first entry, trimmed', () => {
    expect(betterAuthRotationSecret(undefined, { BETTER_AUTH_SECRETS: ` 2: ${NEW_SECRET} , 1:${OLD_SECRET}` })).toBe(
      NEW_SECRET,
    );
    expect(betterAuthRotationSecret(undefined, {})).toBeUndefined();
    // options.secrets decides as soon as it is set, the environment is not read then
    expect(
      betterAuthRotationSecret([{ value: OLD_SECRET, version: 1 }], { BETTER_AUTH_SECRETS: `2:${NEW_SECRET}` }),
    ).toBe(OLD_SECRET);
  });

  it('refuses a betterAuth.secrets it cannot read, without naming a secret', () => {
    expect(normalizeBetterAuthSecrets(undefined)).toBeUndefined();
    expect(normalizeBetterAuthSecrets('  ')).toBeUndefined();
    expect(normalizeBetterAuthSecrets(`2:${NEW_SECRET}, 1:${OLD_SECRET}`)).toEqual([
      { value: NEW_SECRET, version: 2 },
      { value: OLD_SECRET, version: 1 },
    ]);

    for (const invalid of [
      NEW_SECRET,
      `x:${NEW_SECRET}`,
      '-1:abc',
      '1:',
      `1:${NEW_SECRET},1:${OLD_SECRET}`,
      [{ value: NEW_SECRET }],
      [{ value: '', version: 1 }],
      7,
    ]) {
      let message = '';
      try {
        normalizeBetterAuthSecrets(invalid);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(typeof invalid)).toMatch(/^betterAuth\.secrets/);
      expect(message).not.toContain(NEW_SECRET);
      expect(message).not.toContain(OLD_SECRET);
    }
  });
});
