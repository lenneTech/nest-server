import type { CryptoKey, JWK } from 'jose';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { JwtRejectionThrottle } from '../../src/core/modules/better-auth/core-better-auth-jwt-rejection.helper';
import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';

/**
 * Rejected JWTs (12.14.1). A project's API rejected thousands of JWTs in production with `unexpected "iss" claim
 * value`, logged at debug level only, so the cause stayed invisible once production stopped writing debug output. A
 * rejected JWT now produces a throttled warning with the facts needed to find its source, never the token itself or
 * the user behind it.
 */
describe('CoreBetterAuthService — warning on rejected JWTs', () => {
  const BASE_URL = 'https://api.example.test';
  const KID = 'kid-primary';
  const SUB = 'user-should-never-be-logged';
  const EMAIL = 'never-logged@test.com';

  let privateKey: CryptoKey;
  let foreignPrivateKey: CryptoKey;
  let publicJwk: JWK;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateKey = pair.privateKey;
    publicJwk = await exportJWK(pair.publicKey);
    foreignPrivateKey = (await generateKeyPair('EdDSA', { extractable: true })).privateKey;
  });

  function createService() {
    const keys: Record<string, { id: string; publicKey: string }> = {
      [KID]: { id: KID, publicKey: JSON.stringify(publicJwk) },
    };
    const connection = {
      collection: () => ({
        find: () => ({ toArray: async () => Object.values(keys) }),
        findOne: async (filter: { id: string }) => keys[filter.id] ?? null,
      }),
    };
    const authInstance = { api: {}, options: { baseURL: BASE_URL } };
    const service = new CoreBetterAuthService(
      authInstance as any,
      connection as any,
      // The plugin on explicitly: unset, it is off while cookies are on (12.16.0)
      { jwt: true, secret: 'a-test-secret-with-at-least-32-characters' } as any,
    );
    const logger = { debug: vi.fn(), error: vi.fn(), log: vi.fn(), warn: vi.fn() };
    (service as any).logger = logger;
    return { logger, service };
  }

  async function signToken(
    options: {
      exp?: number;
      iat?: number;
      iss?: string;
      key?: CryptoKey;
      kid?: string;
    } = {},
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ email: EMAIL, sub: SUB })
      .setProtectedHeader({ alg: 'EdDSA', kid: options.kid ?? KID })
      .setIssuer(options.iss ?? BASE_URL)
      .setAudience(options.iss ?? BASE_URL)
      .setIssuedAt(options.iat ?? now)
      .setExpirationTime(options.exp ?? now + 900)
      .sign(options.key ?? privateKey);
  }

  const context = {
    method: 'POST',
    origin: 'https://app.example.test',
    path: '/iam/sign-out',
    userAgent: 'Mozilla/5.0 (Macintosh) Probe/1.0',
  };

  /** Every warning must leave out the token, the subject and the e-mail. */
  function expectNoSecrets(message: string, token: string) {
    expect(message).not.toContain(token);
    expect(message).not.toContain(token.split('.')[1]);
    expect(message).not.toContain(SUB);
    expect(message).not.toContain(EMAIL);
  }

  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('accepts a token with the expected issuer without a warning', async () => {
    const { logger, service } = createService();
    // 12.11.0 binds a JWT to its session; this case is about the signature and the claims, so the session is live
    vi.spyOn(service as any, 'isJwtSessionLive').mockResolvedValue(true);

    const payload = await service.verifyJwtToken(await signToken(), context);

    expect(payload?.sub).toBe(SUB);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  /**
   * @regression   12.14.1 — a JWT rejected for a foreign issuer or audience was logged at debug level only, so a client
   *   holding tokens of another issuer stayed invisible in production.
   * @seen-failing Log the issuer/audience mismatch at debug level again in CoreBetterAuthService.verifyJwksToken()
   *   (src/core/modules/better-auth/core-better-auth.service.ts) — registered as mutation
   *   `jwt-rejection-issuer-mismatch-silent` in tests/regression-mutations.json.
   */
  it('warns once with the diagnostic facts when the issuer does not match', async () => {
    const { logger, service } = createService();
    const iat = Math.floor(Date.UTC(2026, 9, 14, 8, 40) / 1000);
    const token = await signToken({ exp: iat + 900, iat, iss: 'https://old-issuer.example.test' });

    const payload = await service.verifyJwtToken(token, context);

    expect(payload).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0][0]);
    expect(message).toContain('issuer or audience mismatch');
    expect(message).toContain(`expected "${BASE_URL}"`);
    expect(message).toContain('iss "https://old-issuer.example.test"');
    expect(message).toContain('aud "https://old-issuer.example.test"');
    expect(message).toContain('issued 2026-10-14T08:40:00.000Z');
    expect(message).toContain('expired');
    expect(message).toContain('POST /iam/sign-out');
    expect(message).toContain('origin https://app.example.test');
    expect(message).toContain('Probe/1.0');
    expectNoSecrets(message, token);
  });

  it('throttles the warning per issuer for an hour and then reports the suppressed count', async () => {
    const { logger, service } = createService();
    const start = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(start);
    const token = await signToken({ iss: 'https://old-issuer.example.test' });

    await service.verifyJwtToken(token, context);
    await service.verifyJwtToken(token, context);
    await service.verifyJwtToken(token, context);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    nowSpy.mockReturnValue(start + 61 * 60 * 1000);
    await service.verifyJwtToken(token, context);

    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(String(logger.warn.mock.calls[1][0])).toContain('2 more since the last warning');
  });

  it('reports a second issuer separately', async () => {
    const { logger, service } = createService();

    await service.verifyJwtToken(await signToken({ iss: 'https://first.example.test' }), context);
    await service.verifyJwtToken(await signToken({ iss: 'https://second.example.test' }), context);

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('warns on an invalid signature (a token our key did not sign)', async () => {
    const { logger, service } = createService();
    const token = await signToken({ key: foreignPrivateKey });

    expect(await service.verifyJwtToken(token, context)).toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0][0]);
    expect(message).toContain('invalid signature');
    expect(message).toContain('POST /iam/sign-out');
    expectNoSecrets(message, token);
  });

  /**
   * @regression   12.14.1 (review) — an unknown key id was throttled per key id, which the caller chooses: an anonymous
   *   client rotating the `kid` of a made-up bearer token wrote one production warning per request.
   * @seen-failing Throttle the unknown signing key per key id again in describeRejectedJwt()
   *   (src/core/modules/better-auth/core-better-auth-jwt-rejection.helper.ts) — registered as mutation
   *   `jwt-rejection-unknown-kid-throttled-per-kid` in tests/regression-mutations.json.
   */
  it('throttles unknown key ids as a whole, whatever the caller puts into the kid', async () => {
    const { logger, service } = createService();

    for (let i = 0; i < 25; i++) {
      expect(await service.verifyJwtToken(await signToken({ kid: `kid-made-up-${i}` }), context)).toBeNull();
    }

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain('unknown signing key');
  });

  /**
   * @regression   12.14.1 (review) — the throttle emptied its whole map once it held 500 keys, so filling it reopened
   *   the warning of a real issuer within its hour and lost its held-back count.
   * @seen-failing Clear the map again when it is full in JwtRejectionThrottle.take()
   *   (src/core/modules/better-auth/core-better-auth-jwt-rejection.helper.ts) — registered as mutation
   *   `jwt-rejection-throttle-resets-when-full` in tests/regression-mutations.json.
   */
  it('keeps every key it holds when the throttle is full; further keys share one overflow entry', () => {
    const throttle = new JwtRejectionThrottle(60 * 60 * 1000, 2);

    expect(throttle.take('issuer or audience mismatch|https://real.example.test')).toBe(0);
    expect(throttle.take('invalid signature|kid-primary')).toBe(0);
    expect(throttle.take('issuer or audience mismatch|https://third.example.test')).toBe(0);
    expect(throttle.take('issuer or audience mismatch|https://fourth.example.test')).toBeNull();
    expect(throttle.take('issuer or audience mismatch|https://real.example.test')).toBeNull();
  });

  it('warns on an unknown key id', async () => {
    const { logger, service } = createService();
    const token = await signToken({ kid: 'kid-nobody-knows' });

    expect(await service.verifyJwtToken(token, context)).toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(logger.warn.mock.calls[0][0])).toContain('unknown signing key');
    expectNoSecrets(String(logger.warn.mock.calls[0][0]), token);
  });

  /**
   * @regression   12.14.1 (review) — the warning only replaced C0 controls and DEL, so an anonymous request with an
   *   unknown `kid` (`\u009b…` in the token header) or a user agent carrying header bytes 0x80–0x9F put 8-bit CSI/OSC
   *   sequences, line separators or bidi controls into a production log line that steers the operator's terminal.
   * @seen-failing Narrow isUnsafeLogCharacter() back to C0 and DEL in
   *   src/core/modules/better-auth/core-better-auth-jwt-rejection.helper.ts — registered as mutation
   *   `jwt-rejection-log-c1-controls` in tests/regression-mutations.json.
   */
  it('replaces C1 controls, line separators and bidi controls from the token and the request', async () => {
    const { logger, service } = createService();
    const token = await signToken({ kid: '\u009b1A' });
    const hostileContext = {
      ...context,
      origin: 'https://app.example.test\u2028injected',
      userAgent: 'x\u009b2J\u009d8;;http://evil.example.test\u009c\u202eevil',
    };

    expect(await service.verifyJwtToken(token, hostileContext)).toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const message = String(logger.warn.mock.calls[0][0]);
    expect(message).toContain('unknown signing key');
    // oxlint-disable-next-line no-control-regex -- the point of the assertion is the absence of control characters
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    expectNoSecrets(message, token);
  });

  it('keeps an expired token with the expected issuer at debug level', async () => {
    const { logger, service } = createService();
    const past = Math.floor(Date.now() / 1000) - 3600;

    expect(await service.verifyJwtToken(await signToken({ exp: past + 900, iat: past }), context)).toBeNull();

    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalled();
  });

  it('takes method, path without query string, user agent and origin from the request', async () => {
    const { logger, service } = createService();
    const token = await signToken({ iss: 'https://old-issuer.example.test' });
    const longAgent = `Mozilla/5.0 ${'x'.repeat(300)}`;
    const req = {
      headers: { authorization: `Bearer ${token}`, origin: 'https://app.example.test', 'user-agent': longAgent },
      method: 'GET',
      originalUrl: '/iam/get-session?disableCookieCache=true',
    };

    expect(await service.verifyJwtFromRequest(req as any)).toBeNull();

    const message = String(logger.warn.mock.calls[0][0]);
    expect(message).toContain('GET /iam/get-session;');
    expect(message).not.toContain('disableCookieCache');
    expect(message).not.toContain('x'.repeat(200));
    expectNoSecrets(message, token);
  });
});
