/**
 * A deployment starts only with secrets that protect it (`security.secretCheck`, 11.53.0).
 *
 * @regression   11.53.0 — a deployment started with the public fallback secrets of `config.env.ts`, with a short one or
 *   with one secret for access and refresh tokens; only the last case was logged at all.
 * @seen-failing Mutations `deployment-secret-default-accepted`, `deployment-secret-env-example-accepted`,
 *   `deployment-secret-reuse-accepted`, `deployment-secret-unused-jwt-refused`, `deployment-secret-absent-better-auth-skipped`,
 *   `deployed-stage-on-local-block-unchecked`, `default-environment-ignores-node-env`
 *   and `core-module-skips-secret-check` in tests/regression-mutations.json.
 */
import { readFileSync } from 'node:fs';

import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CoreModule } from '../../src';
import { defaultEnvironment, isDeployedEnv } from '../../src/core/common/helpers/cookies.helper';
import { assertDeploymentSecrets, isPublicSecret } from '../../src/core/common/helpers/deployment-secrets.helper';

import type { IServerOptions } from '../../src/core/common/interfaces/server-options.interface';

const A = 'k3Jx9vQm2LpT7wZr5NcY8bHf4GdS6aUe';
const B = 'Wq7Rt2Yp9Lk4Mn6Bv8Cx3Zs5Df1Gh0Jt';
const check = (config: Record<string, unknown>, betterAuthSecret?: string, env: NodeJS.ProcessEnv = {}) =>
  assertDeploymentSecrets({ env: 'production', ...config } as Partial<IServerOptions>, betterAuthSecret, env);

describe('assertDeploymentSecrets', () => {
  it('accepts strong secrets of their own, and settings that are not set', () => {
    expect(check({ jwt: { refresh: { secret: B }, secret: A } })).toBeUndefined();
    expect(check({})).toBeUndefined();
  });

  it.each([
    'SECRET_OR_PRIVATE_KEY_PROD',
    'BETTER_AUTH_SECRET_LOCAL_32_CHARS_M',
    'your-super-secret-key-with-enough-characters',
    'please-change-me-please-change-me-please',
    'change-me-32-bytes-minimum-change-me',
    'K7xR2mN9pQ4wE6tY8uI0oP3aS5dF7gH9jK1lZ2xC4vB6nM8=',
    'a'.repeat(64),
  ])('refuses the public or guessable value %s', (secret) => {
    expect(() => check({ jwt: { secret } })).toThrow(
      /Refusing to start in "production": jwt\.secret is a publicly known/,
    );
  });

  it('refuses every placeholder .env.example puts in place of a secret', () => {
    const placeholders = [...readFileSync('.env.example', 'utf8').matchAll(/(?:SECRET|KEY)=(CHANGE_ME\S+)/g)].map(
      ([, value]) => value,
    );
    expect(placeholders.length).toBeGreaterThan(2);
    expect(placeholders.filter((value) => !isPublicSecret(value))).toEqual([]);
  });

  it('refuses a short secret and never prints a value', () => {
    let message = '';
    try {
      check({ jwt: { secret: 'k3Jx9vQm2LpT' } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('jwt.secret is shorter than 32 characters');
    expect(message).not.toContain('k3Jx9vQm2LpT');
  });

  it('refuses one secret for two purposes', () => {
    expect(() => check({ jwt: { refresh: { secret: A }, secret: A } })).toThrow(
      'jwt.refresh.secret is the same value as jwt.secret',
    );
    expect(() => check({ betterAuth: {}, jwt: { secret: A } }, A)).toThrow(
      'betterAuth.secret is the same value as jwt.secret',
    );
    expect(() => check({ ai: { encryptionSecret: A }, jwt: { secret: A } })).toThrow(
      'ai.encryptionSecret is the same value',
    );
  });

  it('lets the encryption settings share one key, and reads the shared variable only where it is used', () => {
    expect(
      check({ ai: { encryptionSecret: A }, apiTokens: { encryptionKey: A } }, undefined, { SECRETS_ENCRYPTION_KEY: A }),
    ).toBeUndefined();
    expect(check({}, undefined, { SECRETS_ENCRYPTION_KEY: 'short' })).toBeUndefined();
    expect(() => check({ apiTokens: true }, undefined, { SECRETS_ENCRYPTION_KEY: 'short' })).toThrow(
      'SECRETS_ENCRYPTION_KEY',
    );
  });

  it('ignores the secret of a feature that is switched off', () => {
    expect(check({ ai: { enabled: false, encryptionSecret: 'short' }, betterAuth: false }, 'short')).toBeUndefined();
  });

  it('does not check local environments', () => {
    for (const env of ['local', 'ci', 'e2e']) {
      expect(check({ env, jwt: { secret: 'secret' } })).toBeUndefined();
    }
  });

  it('starts with accepted findings only for the settings named, and says so', () => {
    const weak = { jwt: { refresh: { secret: B }, secret: 'short' } };
    expect(check({ ...weak, security: { secretCheck: { allow: ['jwt.secret'] } } })).toMatch(
      /^SECURITY WARNING.*jwt\.secret/,
    );
    expect(check({ ...weak, security: { secretCheck: { allow: 'ai.encryptionSecret, jwt.secret' } } })).toMatch(
      /^SECURITY WARNING/,
    );
    expect(check({ ...weak, security: { secretCheck: false } })).toMatch(/^SECURITY WARNING/);
    expect(() => check({ ...weak, security: { secretCheck: { allow: ['ai.encryptionSecret'] } } })).toThrow(
      'jwt.secret',
    );
    expect(() => check({ ...weak, security: { secretCheck: 'false' as any } })).toThrow('jwt.secret');
  });
});

describe('isDeployedEnv', () => {
  it('lets the configured env decide, else NODE_ENV, and counts nothing set as local', () => {
    expect(isDeployedEnv('production', { NODE_ENV: 'local' })).toBe(true);
    expect(isDeployedEnv('local', { NODE_ENV: 'local' })).toBe(false);
    expect(isDeployedEnv('local', {})).toBe(false);
    expect(isDeployedEnv(undefined, { NODE_ENV: 'develop' })).toBe(true);
    expect(isDeployedEnv(undefined, {})).toBe(false);
  });

  it('takes test as a deployed stage, except under a test runner', () => {
    expect(isDeployedEnv('test', {})).toBe(true);
    expect(isDeployedEnv('test', { VITEST: 'true' })).toBe(false);
    expect(isDeployedEnv('local', { NODE_ENV: 'test', VITEST: 'true' })).toBe(false);
  });

  it('takes a stage that fell back to the local block as deployed, and says so when it refuses', () => {
    for (const NODE_ENV of ['staging', 'prod', 'production', '']) {
      expect(isDeployedEnv('local', { NODE_ENV }), NODE_ENV).toBe(true);
    }
    const weak = { env: 'local', jwt: { secret: 'SECRET_OR_PRIVATE_KEY_LOCAL' } };
    expect(() => check(weak, undefined, { NODE_ENV: 'staging' })).toThrow(
      'Refusing to start in "staging", a NODE_ENV without a block in config.env.ts that runs on the "local" block: jwt.secret',
    );
    expect(check(weak, undefined, { NODE_ENV: 'local' })).toBeUndefined();
  });
});

describe('CoreModule.forRoot()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const config = (extra: Record<string, unknown>) =>
    ({
      betterAuth: false,
      env: 'production',
      graphQl: false,
      jwt: { refresh: { secret: B }, secret: A },
      mongoose: { uri: 'mongodb://127.0.0.1/unit' },
      ...extra,
    }) as unknown as Partial<IServerOptions>;

  class LegacyAuthService {}
  const legacy = (extra: Record<string, unknown>) =>
    CoreModule.forRoot(LegacyAuthService as any, { module: class LegacyAuthModule {} }, config(extra));

  it('refuses a deployment with a weak secret', () => {
    expect(() => legacy({ jwt: { secret: 'SECRET_OR_PRIVATE_KEY_PROD' } })).toThrow('jwt.secret');
    expect(() => CoreModule.forRoot(config({ betterAuth: { secret: 'short' } }))).toThrow('betterAuth.secret');
    expect(CoreModule.forRoot(config({}))).toBeDefined();
  });

  it('looks at jwt.* without the legacy auth only while Better-Auth falls back to it', () => {
    const jwt = { secret: 'SECRET_OR_PRIVATE_KEY_PROD' };
    expect(CoreModule.forRoot(config({ betterAuth: { secret: A }, jwt }))).toBeDefined();
    expect(() => CoreModule.forRoot(config({ betterAuth: {}, jwt }))).toThrow('jwt.secret');
  });

  it('counts an absent betterAuth as on without the legacy auth, as CoreModule does', () => {
    // Long enough for Better-Auth to fall back to it, and written down in config.env.ts
    const jwt = { refresh: { secret: 'SECRET_OR_PRIVATE_KEY_DEV_REFRESH' } };
    expect(() => CoreModule.forRoot(config({ betterAuth: undefined, jwt }))).toThrow('jwt.refresh.secret');
    expect(CoreModule.forRoot(config({ betterAuth: { enabled: false }, jwt }))).toBeDefined();
  });

  it('takes the environment from NODE_ENV when the configuration names none', () => {
    const weak = config({ betterAuth: { secret: 'short' }, env: undefined });
    try {
      for (const name of ['local', 'ci', 'e2e', 'test']) {
        vi.stubEnv('NODE_ENV', name);
        expect(CoreModule.forRoot(weak), name).toBeDefined();
      }
      vi.stubEnv('NODE_ENV', 'production');
      expect(() => CoreModule.forRoot(weak)).toThrow('betterAuth.secret');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(defaultEnvironment({})).toBe('develop');
    expect(defaultEnvironment({ NODE_ENV: 'e2e' })).toBe('e2e');
    expect(defaultEnvironment({ NODE_ENV: 'test' })).toBe('develop');
  });

  it('logs a SECURITY WARNING for every protection that is switched off', () => {
    const warnings: string[] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: any) => void warnings.push(String(message)));

    CoreModule.forRoot(config({}));
    expect(warnings.filter((line) => line.startsWith('SECURITY WARNING'))).toEqual([]);

    CoreModule.forRoot(
      config({
        betterAuth: { secret: 'short' },
        security: { filterFieldRestrictions: false, maskErrorLogs: false, secretCheck: false },
      }),
    );
    const security = warnings.filter((line) => line.startsWith('SECURITY WARNING'));
    for (const setting of ['secretCheck', 'filterFieldRestrictions', 'maskErrorLogs']) {
      expect(
        security.some((line) => line.includes(`security.${setting}`)),
        setting,
      ).toBe(true);
    }
    CoreModule.forRoot(config({}));
  });
});
