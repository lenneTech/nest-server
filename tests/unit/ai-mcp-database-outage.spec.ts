/**
 * `/ai/mcp` during a database outage: the request answers 503, never 401.
 *
 * 12.16.0 stopped the authentication path from reading an unreachable database as "no session" — a signed-in user got
 * 401 and every frontend signed them out. `/ai/mcp` authenticates its caller itself and was left out: the session-token
 * lookup and `CoreAiMcpOAuthService.loadUser()` both caught every error. An outage became 401, which an MCP client
 * (claude.ai, Claude Desktop) answers by asking the user to connect again, and a refresh under `ai.mcp.roles` read the
 * unloadable user as one without roles and refused the grant.
 */
import { MongoServerSelectionError } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CoreAiMcpController } from '../../src/core/modules/ai/core-ai-mcp.controller';
import { CoreAiMcpOAuthService } from '../../src/core/modules/ai/services/core-ai-mcp-oauth.service';
import { CoreBetterAuthModule } from '../../src/core/modules/better-auth/core-better-auth.module';

const outage = () =>
  new MongoServerSelectionError('connect ECONNREFUSED 192.0.2.10:27017', {
    servers: new Map(),
    type: 'Unknown',
  } as any);

/** An OAuth service whose `users` lookup fails with the given error. */
function serviceFailingWith(error: Error) {
  const connection: any = {
    db: {
      collection: () => ({
        findOne: async () => {
          throw error;
        },
      }),
    },
  };
  return new CoreAiMcpOAuthService(connection);
}

/** A controller whose session-token lookup fails with the given error, MCP OAuth switched off. */
function controllerWithTokenLookupFailing(error: Error) {
  vi.spyOn(CoreBetterAuthModule, 'getTokenServiceInstance').mockReturnValue({
    extractTokenFromRequest: () => ({ token: 'session-token' }),
    verifyAndLoadUser: async () => {
      throw error;
    },
  } as any);
  const controller: any = new CoreAiMcpController({} as any, {
    checkMcpAccess: vi.fn(async () => true),
    loadUser: vi.fn(),
    verifyAccessToken: vi.fn(() => null),
  } as any);
  vi.spyOn(controller, 'oauthEnabled').mockReturnValue(false);
  return controller;
}

const request = (): any => ({ headers: { authorization: 'Bearer session-token' } });

describe('/ai/mcp during a database outage', () => {
  afterEach(() => vi.restoreAllMocks());

  /**
   * @regression   12.17.0 — the session-token lookup of `/ai/mcp` caught every error, so a database outage read as
   *   "no session" and the request answered 401: the MCP client asked the user to connect again.
   * @seen-failing Drop `rethrowDatabaseOutage(error)` from the token catch in
   *   src/core/modules/ai/core-ai-mcp.controller.ts — registered as mutation `mcp-session-token-outage-as-no-session`
   *   in tests/regression-mutations.json.
   */
  it('passes an outage of the session-token lookup on instead of reading it as no session', async () => {
    const error = outage();
    const controller = controllerWithTokenLookupFailing(error);

    await expect(controller.resolveUser(request())).rejects.toBe(error);
  });

  it('paired: a token the lookup refuses still falls through to the next credential', async () => {
    const controller = controllerWithTokenLookupFailing(new Error('invalid token'));

    await expect(controller.resolveUser(request())).resolves.toBeNull();
  });

  /**
   * @regression   12.17.0 — `CoreAiMcpOAuthService.loadUser()` answered `null` for every error, so an OAuth token
   *   whose user could not be read during an outage got 401 on `/ai/mcp`, and a refresh under `ai.mcp.roles` checked a
   *   user without roles and was refused.
   * @seen-failing Drop `rethrowDatabaseOutage(error)` from the catch of loadUser() in
   *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
   *   `mcp-oauth-load-user-outage-as-missing` in tests/regression-mutations.json.
   */
  it('loadUser() passes an outage on instead of answering "no such user"', async () => {
    const error = outage();

    await expect(serviceFailingWith(error).loadUser('user-1')).rejects.toBe(error);
  });

  it('paired: loadUser() still answers null for any other failure', async () => {
    await expect(serviceFailingWith(new Error('unexpected document shape')).loadUser('user-1')).resolves.toBeNull();
  });
});
