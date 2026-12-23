import { describe, expect, it } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import { CoreAiMcpOAuthService } from '../../src/core/modules/ai/services/core-ai-mcp-oauth.service';

/**
 * Dynamic client registrations that never led to a grant are removed (12.17.2).
 *
 * With Dynamic Client Registration a client registers anew for every fresh connection — Claude does — so every sign-in
 * somebody started and did not finish left a client record for good. `pruneAbandonedClients()` removes registrations
 * older than a day that hold neither a refresh token nor a pending authorization code; a client with a refresh token
 * stays, because its user may still refresh.
 */

type Doc = Record<string, any>;

/** A MongoDB collection that answers the queries the prune and the registration send */
function collection(docs: Doc[]) {
  const lt = (value: unknown, bound: { $lt?: Date }) => !bound?.$lt || (value instanceof Date && value < bound.$lt);
  const inList = (value: unknown, bound: { $in?: unknown[] }) => !bound?.$in || bound.$in.includes(value);
  return {
    createIndex: async () => 'ok',
    deleteMany: async (query: Doc) => {
      const before = docs.length;
      for (let i = docs.length - 1; i >= 0; i--) {
        if (
          inList(docs[i].client_id, query.client_id) &&
          inList(docs[i].token, query.token) &&
          lt(docs[i].createdAt, query.createdAt)
        ) {
          docs.splice(i, 1);
        }
      }
      return { deletedCount: before - docs.length };
    },
    distinct: async (field: string, query: Doc) => [
      ...new Set(docs.filter((d) => inList(d.clientId, query.clientId)).map((d) => d[field])),
    ],
    find: (query: Doc) => ({
      limit: (n: number) => ({ toArray: async () => docs.filter((d) => lt(d.createdAt, query.createdAt)).slice(0, n) }),
    }),
    insertOne: async (doc: Doc) => {
      docs.push(doc);
      return { insertedId: doc.client_id };
    },
  };
}

function service() {
  const data: Record<string, Doc[]> = { aiMcpOAuthClients: [], aiMcpOAuthCodes: [], aiMcpOAuthRefreshTokens: [] };
  const collections = Object.fromEntries(Object.entries(data).map(([name, docs]) => [name, collection(docs)]));
  const svc = new CoreAiMcpOAuthService({ db: { collection: (name: string) => collections[name] } } as any);
  return { data, svc };
}

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);

describe('MCP OAuth: abandoned client registrations', () => {
  /**
   * @regression   12.17.2 — every client registration was kept for good, also the many that never led to a grant
   *   (a fresh registration per connection under Dynamic Client Registration).
   * @seen-failing Treat every stale registration as abandoned in pruneAbandonedClients() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-oauth-prune-removes-clients-in-use` in tests/regression-mutations.json.
   */
  it('removes a day-old registration without a grant and keeps every client that is or may be in use', async () => {
    const { data, svc } = service();
    data.aiMcpOAuthClients.push(
      { client_id: 'abandoned', createdAt: ago(2 * DAY) },
      { client_id: 'refreshing', createdAt: ago(30 * DAY) },
      { client_id: 'mid-flow', createdAt: ago(2 * DAY) },
      { client_id: 'fresh', createdAt: ago(60 * 1000) },
    );
    data.aiMcpOAuthRefreshTokens.push({ clientId: 'refreshing', createdAt: ago(DAY), token: 't' });
    data.aiMcpOAuthCodes.push({ clientId: 'mid-flow', code: 'c', createdAt: ago(60 * 1000) });

    expect(await svc.pruneAbandonedClients()).toBe(1);

    expect(data.aiMcpOAuthClients.map((c) => c.client_id).sort()).toEqual(['fresh', 'mid-flow', 'refreshing']);
  });

  it('removes refresh tokens unused beyond the idle lifetime first, so their registrations go in the same run', async () => {
    const { data, svc } = service();
    data.aiMcpOAuthClients.push(
      { client_id: 'gone-quiet', createdAt: ago(90 * DAY) },
      { client_id: 'active', createdAt: ago(90 * DAY) },
    );
    data.aiMcpOAuthRefreshTokens.push(
      { clientId: 'gone-quiet', createdAt: ago(31 * DAY), token: 'idle' },
      { clientId: 'active', createdAt: ago(DAY), token: 'recent' },
    );

    await svc.registerClient({ client_id: 'new-1', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } as any);
    for (let tick = 0; tick < 10; tick++) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    expect(data.aiMcpOAuthRefreshTokens.map((t) => t.token)).toEqual(['recent']);
    expect(data.aiMcpOAuthClients.map((c) => c.client_id).sort()).toEqual(['active', 'new-1']);
  });

  it('prunes at most once per hour, started by a registration that does not wait for it', async () => {
    const { data, svc } = service();
    data.aiMcpOAuthClients.push({ client_id: 'abandoned-1', createdAt: ago(2 * DAY) });

    await svc.registerClient({ client_id: 'new-1', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } as any);
    await new Promise((resolve) => setImmediate(resolve));
    expect(data.aiMcpOAuthClients.map((c) => c.client_id)).toEqual(['new-1']);

    data.aiMcpOAuthClients.push({ client_id: 'abandoned-2', createdAt: ago(2 * DAY) });
    await svc.registerClient({ client_id: 'new-2', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] } as any);
    await new Promise((resolve) => setImmediate(resolve));
    expect(data.aiMcpOAuthClients.map((c) => c.client_id)).toContain('abandoned-2');
  });

  /**
   * @regression   12.19.0 — the idle prune deletes refresh tokens in bulk; a wrong cutoff (a date in the future) would
   *   delete every live token at the next registration, and every MCP connector would have to sign in again.
   * @seen-failing Compute the cutoff as now + the idle lifetime in pruneIdleRefreshTokens() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-refresh-token-prune-removes-live-tokens` in tests/regression-mutations.json.
   */
  it('removes only refresh tokens unused for longer than the idle lifetime, and none without a limit', async () => {
    const previous = ConfigService.configFastButReadOnly;
    try {
      const { data, svc } = service();
      data.aiMcpOAuthRefreshTokens.push(
        { clientId: 'c-idle', createdAt: ago(31 * DAY), token: 'idle', userId: 'u1' },
        { clientId: 'c-live', createdAt: ago(29 * DAY), token: 'live', userId: 'u1' },
        { clientId: 'c-fresh', createdAt: ago(60_000), token: 'fresh', userId: 'u2' },
      );
      expect(await svc.pruneIdleRefreshTokens()).toBe(1);
      expect(data.aiMcpOAuthRefreshTokens.map((t) => t.token)).toEqual(['live', 'fresh']);

      ConfigService.setConfig({ ai: { mcp: { refreshTokenIdleDays: 0 } } } as any, { reInit: true, warn: false });
      data.aiMcpOAuthRefreshTokens.push({ clientId: 'c-old', createdAt: ago(400 * DAY), token: 'old', userId: 'u3' });
      expect(await svc.pruneIdleRefreshTokens()).toBe(0);
      expect(data.aiMcpOAuthRefreshTokens).toHaveLength(3);
    } finally {
      ConfigService.setConfig((previous ?? {}) as any, { reInit: true, warn: false });
    }
  });
});
