/**
 * A service without authentication of its own (`betterAuth: false`, one-argument `CoreModule.forRoot()`) with GraphQL on.
 *
 * The IAM-only GraphQL driver injects `CoreBetterAuthService` and `CoreBetterAuthUserMapper`; with Better-Auth switched
 * off nobody provides them. `graphQl: false` never builds the driver, which is how `betterAuth: false` passed elsewhere.
 */
import { Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { createClient } from 'graphql-ws';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import ws = require('ws');

import { CoreBetterAuthModule } from '../src';
import { ConfigService } from '../src/core/common/services/config.service';
import { apiTokenIamConfig, bootApiTokenIamApp } from './helpers/api-token-e2e.helpers';

describe('GraphQL without Better-Auth (e2e)', () => {
  let app: NestExpressApplication | undefined;
  let previousConfig: any;

  const boot = async (betterAuth: unknown, graphQl: Record<string, unknown> = {}) => {
    app = await bootApiTokenIamApp(
      apiTokenIamConfig('graphql-no-iam', {
        ai: undefined,
        betterAuth,
        // A driver object of its own: the shared one of envConfig carries the previous boot's `onConnect`
        graphQl: { driver: { introspection: true }, maxComplexity: 1000, ...graphQl },
        hub: undefined,
      }),
    );
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    return server;
  };

  /** Opens one WebSocket and answers how it went: `connected`, or the close code */
  const handshake = (server: any, connectionParams?: Record<string, unknown>) =>
    new Promise<'connected' | number>((resolve) => {
      const client = createClient({
        connectionParams,
        lazy: false,
        on: {
          closed: (event: any) => resolve(event?.code),
          connected: () => {
            resolve('connected');
            void client.dispose();
          },
        },
        onNonLazyError: () => undefined,
        retryAttempts: 0,
        url: `ws://127.0.0.1:${server.address().port}/graphql`,
        webSocketImpl: ws,
      });
    });

  beforeAll(() => {
    previousConfig = ConfigService.configFastButReadOnly;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  /**
   * @regression   12.20.2 — with Better-Auth off and GraphQL on the application did not start: "Nest can't resolve
   *   dependencies of the GqlModuleOptions".
   * @seen-failing Build the injecting driver although Better-Auth is off (src/core.module.ts) — registered as mutation
   *   `graphql-without-better-auth-injects-service` in tests/regression-mutations.json.
   */
  it.each([
    ['false', false],
    ['{ enabled: false }', { enabled: false }],
  ])('starts with betterAuth: %s and answers GraphQL, without Better-Auth routes', async (_label, betterAuth) => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const server = await boot(betterAuth);

    const answer = await request(server).post('/graphql').send({ query: '{ __typename }' });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ data: { __typename: 'Query' } });
    expect((await request(server).get('/iam/features')).status).toBe(404);

    // @Roles() is enforced without an auth module (12.21.0), so there is nothing to warn about
    expect(warn.mock.calls.flat().join('\n')).not.toMatch(/no built-in guard enforces @Roles\(\)/);
  });

  /**
   * @regression   12.20.2 — nobody can be authenticated without Better-Auth, so the handshake is refused, not opened.
   * @seen-failing Accept the handshake when Better-Auth is missing (src/core.module.ts) — registered as mutation
   *   `graphql-without-better-auth-ws-open` in tests/regression-mutations.json.
   */
  it('refuses every WebSocket handshake with 4401 while subscriptions need authentication', async () => {
    const server = await boot(false);

    expect(await handshake(server)).toBe(4401);
    expect(await handshake(server, { Authorization: 'Bearer anything' })).toBe(4401);
  });

  it('accepts the handshake once the project switches subscription authentication off', async () => {
    const server = await boot(false, { enableSubscriptionAuth: false });

    expect(await handshake(server)).toBe('connected');
  });
});
