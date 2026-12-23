/**
 * MCP OAuth refresh tokens end after a period without use (11.49.0, as 12.19.0: `ai.mcp.refreshTokenIdleDays`,
 * default 30 days).
 *
 * Before 11.49.0 a refresh token never expired: a token a client stopped using (an uninstalled connector, a lost
 * laptop) kept refreshing access tokens for good. Every exchange issues a new token, so its `createdAt` is the grant's
 * last use; a token older than the idle lifetime is refused (`invalid_grant` at the token endpoint) and deleted.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import { AI_MCP_REFRESH_TOKEN_IDLE_DAYS } from '../../src/core/modules/ai/core-ai.constants';
import { resolveMcpRefreshTokenIdleLifetime } from '../../src/core/modules/ai/helpers/ai-mcp-refresh-token.helper';
import { CoreAiMcpOAuthService } from '../../src/core/modules/ai/services/core-ai-mcp-oauth.service';
import { createMcpOAuthMemoryConnection } from '../helpers/mcp-oauth-memory-connection';

const DAY = 24 * 60 * 60 * 1000;

function configure(refreshTokenIdleDays?: unknown): void {
  ConfigService.setConfig(
    {
      ai: {
        mcp: {
          oauth: true,
          oauthSecret: 'unit-mcp-refresh-idle-oauth-secret-0123456789abcdef',
          ...(refreshTokenIdleDays === undefined ? {} : { refreshTokenIdleDays }),
        },
      },
      baseUrl: 'https://api.example.com',
      env: 'production',
    } as any,
    { reInit: true, warn: false },
  );
}

/** A service on an in-memory connection, and a refresh token of `user-1` / `client-1` last used `ageMs` ago */
async function grantUsed(ageMs: number | 'never') {
  const connection = createMcpOAuthMemoryConnection();
  const svc = new CoreAiMcpOAuthService(connection as any);
  const token = await svc.issueRefreshToken('user-1', 'client-1');
  const stored = (connection.db.collection('aiMcpOAuthRefreshTokens') as any).docs as Record<string, unknown>[];
  if (ageMs === 'never') {
    delete stored[0].createdAt;
  } else {
    stored[0].createdAt = new Date(Date.now() - ageMs);
  }
  return { stored, svc, token };
}

describe('ai.mcp.refreshTokenIdleDays — resolution', () => {
  it('defaults to 30 days and reads a positive number of days, also as a numeric string', () => {
    expect(AI_MCP_REFRESH_TOKEN_IDLE_DAYS).toBe(30);
    expect(resolveMcpRefreshTokenIdleLifetime(undefined)).toEqual({ idleMs: 30 * DAY, invalid: false });
    expect(resolveMcpRefreshTokenIdleLifetime(null)).toEqual({ idleMs: 30 * DAY, invalid: false });
    expect(resolveMcpRefreshTokenIdleLifetime(14)).toEqual({ idleMs: 14 * DAY, invalid: false });
    expect(resolveMcpRefreshTokenIdleLifetime(' 14 ')).toEqual({ idleMs: 14 * DAY, invalid: false });
    expect(resolveMcpRefreshTokenIdleLifetime(0.5)).toEqual({ idleMs: DAY / 2, invalid: false });
  });

  it('switches the limit off only for an explicit 0 or false', () => {
    for (const off of [0, false, '0']) {
      expect(resolveMcpRefreshTokenIdleLifetime(off), JSON.stringify(off)).toEqual({ idleMs: 0, invalid: false });
    }
  });

  /**
   * @regression   11.49.0 (Family C) — a credential's lifetime must not be switched off by a typo: an unreadable value
   *   (a negative number, NaN, an empty string — `Number('')` is 0 —, a word, `true`) falls back to the default.
   * @seen-failing Answer an unreadable value with "no limit" in resolveMcpRefreshTokenIdleLifetime() in
   *   src/core/modules/ai/helpers/ai-mcp-refresh-token.helper.ts — registered as mutation
   *   `mcp-refresh-token-idle-invalid-unlimited` in tests/regression-mutations.json.
   */
  it('falls back to the default for any value it cannot read, never to "no limit"', () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, '', '  ', 'thirty', true, {}, []]) {
      expect(resolveMcpRefreshTokenIdleLifetime(invalid), String(invalid)).toEqual({
        idleMs: 30 * DAY,
        invalid: true,
      });
    }
  });
});

describe('MCP OAuth refresh tokens — idle lifetime', () => {
  afterEach(() => configure());

  /**
   * @regression   11.49.0 — an MCP OAuth refresh token never expired, so a token a client stopped using kept issuing
   *   access tokens for good.
   * @seen-failing Skip the idle check in rotateRefreshToken() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-refresh-token-idle-unchecked` in tests/regression-mutations.json.
   */
  it('refuses and deletes a token unused for longer than the idle lifetime, and rotates a recent one', async () => {
    configure();
    const idle = await grantUsed(31 * DAY);
    expect(await idle.svc.rotateRefreshToken(idle.token, 'client-1')).toBeNull();
    expect(idle.stored).toEqual([]);

    // The fixture rotates: a token used within the lifetime is exchanged for a new one
    const recent = await grantUsed(29 * DAY);
    const rotated = await recent.svc.rotateRefreshToken(recent.token, 'client-1');
    expect(rotated).toMatchObject({ clientId: 'client-1', userId: 'user-1' });
    expect(rotated?.newToken).not.toBe(recent.token);
  });

  it('follows the configured number of days, and 0 switches the limit off', async () => {
    configure(7);
    const week = await grantUsed(8 * DAY);
    expect(await week.svc.rotateRefreshToken(week.token, 'client-1')).toBeNull();

    configure(0);
    const old = await grantUsed(400 * DAY);
    expect(await old.svc.rotateRefreshToken(old.token, 'client-1')).toMatchObject({ userId: 'user-1' });

    // An unreadable value keeps the default: a 31-day-old token is refused, not admitted for good
    configure('thirty');
    const typo = await grantUsed(31 * DAY);
    expect(await typo.svc.rotateRefreshToken(typo.token, 'client-1')).toBeNull();
  });

  /**
   * @regression   11.49.0 — the 11.x NSC__ reader turns an empty value into 0, the explicit opt-out: a blank
   *   NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS (an unset variable in a compose file) switched the expiry off, silently.
   * @seen-failing Drop the blank-variable check in refreshTokenIdleMs() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-refresh-token-idle-blank-env-unlimited` in tests/regression-mutations.json.
   */
  it('reads a blank NSC__ variable as unreadable, not as the opt-out the env reader makes of it', async () => {
    const previous = process.env.NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS;
    try {
      // What getEnvironmentObject() makes of `NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS=`: the number 0
      process.env.NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS = ' ';
      configure(0);
      const blank = await grantUsed(31 * DAY);
      expect(await blank.svc.rotateRefreshToken(blank.token, 'client-1')).toBeNull();

      // An explicit 0 stays the opt-out
      process.env.NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS = '0';
      const explicit = await grantUsed(400 * DAY);
      expect(await explicit.svc.rotateRefreshToken(explicit.token, 'client-1')).toMatchObject({ userId: 'user-1' });
    } finally {
      if (previous === undefined) {
        delete process.env.NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS;
      } else {
        process.env.NSC__AI__MCP__REFRESH_TOKEN_IDLE_DAYS = previous;
      }
    }
  });

  /**
   * @regression   11.49.0 — a stored token without a readable timestamp must count as idle: reading "no timestamp" as
   *   "valid for good" would keep exactly the tokens nobody can date.
   * @seen-failing Treat a token without a readable createdAt as fresh in isRefreshTokenIdle() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-refresh-token-idle-no-timestamp-valid` in tests/regression-mutations.json.
   */
  it('refuses a token without a readable timestamp', async () => {
    configure();
    const undated = await grantUsed('never');
    expect(await undated.svc.rotateRefreshToken(undated.token, 'client-1')).toBeNull();
  });
});
