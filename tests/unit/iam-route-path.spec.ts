/**
 * Unit Tests: the IAM API middleware matches its route tables on a path an unauthenticated client chose.
 */
import { describe, expect, it } from 'vitest';

import { normalizeIamRoutePath } from '../../src/core/modules/better-auth/core-better-auth-api.middleware';

describe('IAM route matching on a hostile path', () => {
  it('trims trailing slashes and case the way the route tables are written', () => {
    expect(normalizeIamRoutePath('/Reset-Password//')).toBe('/reset-password');
    expect(normalizeIamRoutePath('/revoke-session')).toBe('/revoke-session');
    expect(normalizeIamRoutePath('///')).toBe('');
  });

  /**
   * @regression   11.47.1 — the matchers for the password reset and revoke-session trimmed with
   *   `relativePath.replace(/\/+$/, '')`, which backtracks quadratically on a run of slashes followed by another
   *   character. Every `/iam/*` request passes them before authentication or rate limiting: a 16 KB path blocked the
   *   event loop for about 0.1 s (fixed on the 12.x line in 12.0.0).
   * @seen-failing Put the regex back into normalizeIamRoutePath() in
   *   src/core/modules/better-auth/core-better-auth-api.middleware.ts — registered as mutation
   *   `iam-route-path-quadratic-regex` in tests/regression-mutations.json.
   */
  it('trims a path of 60,000 slashes in linear time', () => {
    const started = performance.now();
    expect(normalizeIamRoutePath(`/${'/'.repeat(60_000)}x`)).toBe(`/${'/'.repeat(60_000)}x`);
    expect(normalizeIamRoutePath(`/revoke-session${'/'.repeat(60_000)}`)).toBe('/revoke-session');
    expect(performance.now() - started).toBeLessThan(250);
  });
});
