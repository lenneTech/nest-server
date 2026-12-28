/**
 * Unit Tests: the indices `CoreBetterAuthService` ensures at boot, beside the ones Better-Auth creates itself.
 *
 * @regression   12.24.4 — an index Better-Auth had created under its own name was reported as a failure on every boot,
 *   in one warning for all indexes that hid a missing TTL index.
 * @seen-failing Make `ensureIndices()` never accept an existing index in
 *   src/core/modules/better-auth/core-better-auth.service.ts — registered as mutation
 *   `iam-index-conflict-reported` in tests/regression-mutations.json.
 */
import { describe, expect, it, vi } from 'vitest';

import { CoreBetterAuthService } from '../../src/core/modules/better-auth/core-better-auth.service';

type Index = { key: Record<string, number>; name: string } & Record<string, unknown>;

/** Behaves like MongoDB: refuses a second index with the same key and options under another name. */
function build(existing: Record<string, Index[]> = {}, fail?: (collection: string, key: object) => Error | undefined) {
  const created: string[] = [];
  const collection = (name: string) => ({
    createIndex: async (key: Record<string, number>, options: Record<string, unknown> = {}) => {
      const error = fail?.(name, key);
      if (error) throw error;
      const same = (existing[name] ?? []).find((index) => JSON.stringify(index.key) === JSON.stringify(key));
      if (same && !same.unique) {
        throw Object.assign(new Error(`Index already exists with a different name: ${same.name}`), { code: 85 });
      }
      (existing[name] ??= []).push({ ...options, key, name: Object.entries(key).flat().join('_') });
      created.push(`${name}(${Object.keys(key).join(',')})`);
    },
    indexes: async () => {
      if (!existing[name]) throw Object.assign(new Error('ns does not exist'), { code: 26 });
      return existing[name];
    },
  });
  const service = new CoreBetterAuthService({} as never, { db: { collection } } as never, { enabled: true } as never);
  const warn = vi.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  return { created, existing, run: () => (service as any).ensureIndices() as Promise<void>, warn };
}

const ALL = [
  'account(providerId,userId)',
  'account(userId)',
  'session(token)',
  'session(userId,expiresAt)',
  'users(iamId)',
  'verification(expiresAt)',
  'verification(identifier)',
];

describe('CoreBetterAuthService.ensureIndices()', () => {
  it('creates every index on an empty database, the TTL included, and nothing on the next boot', async () => {
    const { created, existing, run, warn } = build();
    await run();
    expect([...created].sort()).toEqual(ALL);
    expect(existing.verification.find((index) => index.key.expiresAt)?.expireAfterSeconds).toBe(0);

    await run();
    expect(created).toHaveLength(ALL.length);
    expect(warn).not.toHaveBeenCalled();
  });

  it("uses Better-Auth's own indices and creates the others without a warning", async () => {
    const { created, run, warn } = build({
      account: [{ key: { userId: 1 }, name: 'account_userId_idx' }],
      session: [{ key: { token: 1 }, name: 'session_token_uidx', unique: true }],
      verification: [{ key: { identifier: 1 }, name: 'verification_identifier_idx' }],
    });
    await run();
    expect([...created].sort()).toEqual([
      'account(providerId,userId)',
      'session(userId,expiresAt)',
      'users(iamId)',
      'verification(expiresAt)',
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts an index that appears between the check and the creation', async () => {
    const existing: Record<string, Index[]> = { account: [] };
    const { run, warn } = build(existing, (name, key) => {
      if (name !== 'account' || JSON.stringify(key) !== '{"userId":1}') return undefined;
      existing.account.push({ key: { userId: 1 }, name: 'account_userId_idx' });
      return new Error('Index already exists with a different name: account_userId_idx');
    });
    await run();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['without an expiry', {}],
    ['with another expiry', { expireAfterSeconds: 3600 }],
  ])('names the TTL index when one on the same key exists %s', async (_case, options) => {
    const { run, warn } = build({ verification: [{ key: { expiresAt: 1 }, name: 'foreign', ...options }] });
    await run();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('verification(expiresAt)');
  });

  it.each([
    ['a partial index', { partialFilterExpression: { active: true } }],
    ['a sparse index', { sparse: true }],
    ['an index with a collation', { collation: { locale: 'de' } }],
    ['a hidden index', { hidden: true }],
  ])('does not take %s for the wanted one', async (_case, options) => {
    const { run, warn } = build({ account: [{ key: { userId: 1 }, name: 'foreign', ...options }] });
    await run();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('account(userId)');
  });

  it('reports a real failure for its index alone and still creates the others', async () => {
    const { created, run, warn } = build({}, (name, key) =>
      name === 'verification' && 'expiresAt' in key ? new Error('not authorized') : undefined,
    );
    await run();
    expect(warn.mock.calls).toEqual([['Could not create the index on verification(expiresAt): not authorized']]);
    expect(created).toHaveLength(ALL.length - 1);
  });
});
