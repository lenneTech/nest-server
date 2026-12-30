/**
 * `betterAuth.emailAndPassword.revokeSessionsOnPasswordReset`: a password reset ends the sessions that already existed.
 *
 * On by default since 11.53.0. A reset is what somebody reaches for after a takeover, and until then the attacker's
 * session outlived it. Only an explicit `false` switches it off: a near-miss from the environment (`'false'`, `'yes'`)
 * keeps the safe value.
 *
 * The instance is built with a fake MongoDB `db`: `betterAuth()` only wraps the adapter at construction time, so this
 * stays a pure unit test.
 *
 * @regression   11.53.0 — existing sessions survived a password reset unless a project switched the option on.
 * @seen-failing Read the option as an opt-in again in the `emailAndPassword` block of
 *   src/core/modules/better-auth/better-auth.config.ts — registered as mutation
 *   `betterauth-revoke-sessions-not-wired` in tests/regression-mutations.json.
 */
import { describe, expect, it } from 'vitest';

import { createBetterAuthInstance } from '../../src/core/modules/better-auth/better-auth.config';

/** Minimal MongoDB `Db` stand-in — `mongodbAdapter(db)` only stores the reference. */
const fakeDb: any = {
  collection: () => ({
    createIndex: async () => undefined,
    findOne: async () => null,
    insertOne: async () => ({ insertedId: 'x' }),
  }),
};

const VALID_SECRET = 'a-very-long-secret-that-is-at-least-32-characters-long-for-testing';

/** Read back the `emailAndPassword` block Better-Auth was actually constructed with. */
function buildEmailAndPassword(config: Record<string, unknown>): Record<string, any> {
  const result = createBetterAuthInstance({ config: { enabled: true, secret: VALID_SECRET, ...config } as any, db: fakeDb });
  expect(result).not.toBeNull();
  return (result!.instance as any).options.emailAndPassword as Record<string, any>;
}

describe('betterAuth.emailAndPassword.revokeSessionsOnPasswordReset', () => {
  it('is on when nothing is configured', () => {
    expect(buildEmailAndPassword({}).revokeSessionsOnPasswordReset).toBe(true);
  });

  it('is on when emailAndPassword is configured without the flag', () => {
    const block = buildEmailAndPassword({ emailAndPassword: { disableSignUp: true } });

    expect(block.revokeSessionsOnPasswordReset).toBe(true);
    expect(block.disableSignUp).toBe(true);
  });

  it('is off on an explicit false only', () => {
    const configured = (value: unknown) =>
      buildEmailAndPassword({ emailAndPassword: { revokeSessionsOnPasswordReset: value } }).revokeSessionsOnPasswordReset;

    expect(configured(false)).toBe(false);
    expect(configured(true)).toBe(true);
    expect(configured('false')).toBe(true);
  });

  it('does not disturb the scrypt password pair', () => {
    // The pair is what verifies every stored credential. It has to survive alongside the new key.
    const block = buildEmailAndPassword({ emailAndPassword: { revokeSessionsOnPasswordReset: true } });

    expect(typeof block.password?.hash).toBe('function');
    expect(typeof block.password?.verify).toBe('function');
  });

  describe('the hazard the deep-merge closes', () => {
    it('keeps the scrypt pair when the flag is routed through options instead', () => {
      // This used to assert `password` was UNDEFINED — the shallow-merge contract, pinned as a
      // known hazard. Going through `options` took the password functions with it and broke every
      // login, silently and at runtime. `emailAndPassword` is deep-merged now and `password` is
      // re-applied as the base, so the wrong-but-plausible config no longer costs a deployment its
      // logins. Reaching for the named field is still the better habit.
      const block = buildEmailAndPassword({
        options: { emailAndPassword: { enabled: true, revokeSessionsOnPasswordReset: true } },
      });

      expect(block.revokeSessionsOnPasswordReset).toBe(true);
      expect(typeof block.password?.hash).toBe('function');
      expect(typeof block.password?.verify).toBe('function');
    });
  });
});
