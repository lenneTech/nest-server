/**
 * Unit Tests: a Better-Auth JWT that arrives while the JWT plugin is off is named in the log once (12.16.0).
 *
 * Since 12.16.0 an unset `betterAuth.jwt` is off while cookies are on (`isBetterAuthJwtEnabled()`). A client that
 * relied on the old default — a native app, a frontend on another site that falls back to the JWT — is then served as
 * anonymous. Without a line in the log its operator sees only 401s; the middleware names the case once per process.
 *
 * @regression   12.16.0 — a JWT sent while the plugin is off was ignored without a word, so the default change would
 *   have broken such clients silently.
 * @seen-failing Drop the reportJwtWhileOff() call from CoreBetterAuthMiddleware
 *   (src/core/modules/better-auth/core-better-auth.middleware.ts) — registered as mutation `jwt-while-off-not-reported`
 *   in tests/regression-mutations.json.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  reportJwtWhileOff,
  resetJwtWhileOffReport,
} from '../../src/core/modules/better-auth/core-better-auth-jwt-default.helper';
import { CoreBetterAuthMiddleware } from '../../src/core/modules/better-auth/core-better-auth.middleware';

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** The shape of a Better-Auth JWT: an asymmetric algorithm and the id of the signing key */
const betterAuthJwt = `${segment({ alg: 'EdDSA', kid: 'k1' })}.${segment({ sub: 'u1' })}.c2lnbmF0dXJl`;
const otherJwt = `${segment({ alg: 'HS256', typ: 'JWT' })}.${segment({ sub: 'u1' })}.c2lnbmF0dXJl`;

function middleware(jwtEnabled: boolean) {
  const betterAuthService = {
    getApi: () => null,
    getBasePath: () => '/iam',
    getSessionByToken: async () => ({ session: null, user: null }),
    isEnabled: () => true,
    isJwtEnabled: () => jwtEnabled,
    verifyJwtFromRequest: async () => null,
  };
  const instance = new CoreBetterAuthMiddleware(betterAuthService as any, { mapSessionUser: async () => null } as any);
  const warn = vi.fn();
  (instance as any).logger = { debug: vi.fn(), error: vi.fn(), log: vi.fn(), warn };
  return { instance, warn };
}

const request = (token: string) => ({ cookies: {}, headers: { authorization: `Bearer ${token}` } }) as any;

describe('a Better-Auth JWT while the plugin is off', () => {
  afterEach(() => resetJwtWhileOffReport());

  it('is named once per process, with the setting that brings it back', async () => {
    const { instance, warn } = middleware(false);
    const next = vi.fn();
    await instance.use(request(betterAuthJwt), {} as any, next);
    await instance.use(request(betterAuthJwt), {} as any, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('betterAuth.jwt: true');
  });

  it('paired control: nothing is reported while the plugin is on', async () => {
    const { instance, warn } = middleware(true);
    await instance.use(request(betterAuthJwt), {} as any, vi.fn());
    expect(warn).not.toHaveBeenCalled();
  });

  it('a token without a key id is no Better-Auth JWT and is not reported', () => {
    const warn = vi.fn();
    reportJwtWhileOff(otherJwt, warn);
    reportJwtWhileOff('not.a.jwt', warn);
    expect(warn).not.toHaveBeenCalled();
    reportJwtWhileOff(betterAuthJwt, warn);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
