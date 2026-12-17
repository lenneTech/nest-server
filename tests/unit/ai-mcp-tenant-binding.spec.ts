/**
 * Unit Tests: an MCP OAuth connection is bound to the tenant its user chooses at the consent (12.17.0).
 *
 * Remote connectors (claude.ai, Claude Desktop) cannot send a tenant header. Before the binding every tenant-scoped
 * tool answered "Tenant context required" there. Now the consent page offers the user's own active memberships — and
 * nothing else, a choice list naming another tenant would disclose it —, the tokens carry the choice, and a refresh
 * whose tenant the user can no longer enter fails with `invalid_grant`.
 *
 * @regression   12.17.0 — the consent accepted a tenant the page never offered, which would let a user bind a
 *   connection to any tenant id they typed into the form.
 * @seen-failing Make chosenConsentTenant() in src/core/modules/ai/services/core-ai-mcp-oauth.service.ts accept any
 *   string — registered as mutation `mcp-consent-tenant-not-from-choices` in tests/regression-mutations.json; keep a
 *   refresh token alive after its tenant became unreachable — mutation `mcp-refresh-ignores-bound-tenant`.
 */
import { INestApplication, MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import { setTenantContextResolver } from '../../src/core/common/services/core-tenant-context.registry';
import { CoreAiMcpOAuthInitializer } from '../../src/core/modules/ai/core-ai-mcp-oauth.initializer';
import { CoreAiMcpController } from '../../src/core/modules/ai/core-ai-mcp.controller';
import { setBetterAuthTokenService } from '../../src/core/modules/better-auth/core-better-auth.registry';
import { CoreAiMcpOAuthService } from '../../src/core/modules/ai/services/core-ai-mcp-oauth.service';
import { CoreAiMcpService } from '../../src/core/modules/ai/services/core-ai-mcp.service';
import { createMcpOAuthMemoryConnection } from '../helpers/mcp-oauth-memory-connection';

import type { Request, Response } from 'express';

import type { BetterAuthTokenService } from '../../src/core/modules/better-auth/better-auth-token.service';

const BASE_URL = 'https://api.example.com';
const REDIRECT_URI = 'https://app.example.com/callback';
const CODE_VERIFIER = 'mcp-tenant-binding-code-verifier-0123456789abcdefghijk';
const CODE_CHALLENGE = createHash('sha256').update(CODE_VERIFIER).digest('base64url');

/** Memberships the stub resolver answers with: user id → tenant ids it can enter */
let memberships: Record<string, string[]> = {};

function useConfig(mcp: Record<string, unknown> = {}, multiTenancy: unknown = { cacheTtlMs: 0 }): void {
  ConfigService.setConfig(
    {
      ai: { mcp: { oauth: true, oauthSecret: 'unit-mcp-tenant-binding-secret-32-chars!!', ...mcp } },
      baseUrl: BASE_URL,
      env: 'production',
      ...(multiTenancy ? { multiTenancy } : {}),
    },
    { reInit: true, warn: false },
  );
}

function stubTenantResolver(): void {
  setTenantContextResolver({
    listActiveTenantIds: async (user) => memberships[user.id] ?? [],
    resolve: async () => ({}),
    resolveMembership: async (user, tenantId) =>
      tenantId && (memberships[user.id] ?? []).includes(tenantId) ? { tenantId, tenantRole: 'member' } : {},
  });
}

@Module({
  controllers: [CoreAiMcpController],
  providers: [
    { provide: getConnectionToken(), useValue: createMcpOAuthMemoryConnection() },
    { provide: CoreAiMcpService, useValue: {} },
    CoreAiMcpOAuthService,
    CoreAiMcpOAuthInitializer,
  ],
})
class McpTestModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply((req: Request & { user?: unknown }, _res: Response, next: () => void) => {
        // Stands in for the Better-Auth middleware
        const user = req.headers['x-test-user'];
        if (typeof user === 'string') {
          req.user = JSON.parse(user);
        }
        next();
      })
      .forRoutes({ method: RequestMethod.ALL, path: '*path' });
  }
}

let app: INestApplication | undefined;
const http = () => request(app!.getHttpServer());

async function boot(): Promise<void> {
  const fixture = await Test.createTestingModule({ imports: [McpTestModule] }).compile();
  app = fixture.createNestApplication();
  await app.init();
  // The users the token endpoint loads
  const db = app.get(getConnectionToken()).db;
  await db.collection('users').insertOne({ _id: 'user-ada', roles: [] });
  await db.collection('users').insertOne({ _id: 'user-root', roles: ['admin'] });
  await db.collection('users').insertOne({ _id: 'user-bea', roles: ['user'] });
  await db.collection('users').insertOne({ _id: 'user-audit', roles: ['auditor'] });
}

const ada = { email: 'ada@example.com', id: 'user-ada', roles: [] };
const root = { email: 'root@example.com', id: 'user-root', roles: ['admin'] };
/** The ordinary role most accounts carry: no platform authority */
const bea = { email: 'bea@example.com', id: 'user-bea', roles: ['user'] };
/** A role the project declares platform-wide (`multiTenancy.globalOnlyRoles`) */
const auditor = { email: 'audit@example.com', id: 'user-audit', roles: ['auditor'] };
const signedIn = (who: object) => ({ 'x-test-user': JSON.stringify(who) });

function formOf(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[name] = value.replace(/&amp;/g, '&').replace(/&quot;/g, '"');
  }
  return fields;
}

async function consentPage(who: object, query: Record<string, string> = {}) {
  const registered = await http()
    .post('/register')
    .send({ client_name: 'MCP client', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' });
  const clientId: string = registered.body.client_id;
  const page = await http()
    .get('/authorize')
    .set(signedIn(who))
    .query({
      client_id: clientId,
      code_challenge: CODE_CHALLENGE,
      code_challenge_method: 'S256',
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      state: 'state-1',
      ...query,
    });
  return { clientId, page };
}

async function approve(who: object, extra: Record<string, string> = {}, query: Record<string, string> = {}) {
  const { clientId, page } = await consentPage(who, query);
  const form = { ...formOf(page.text), ...extra };
  const answer = await http()
    .post('/authorize')
    .set(signedIn(who))
    .type('form')
    .send({ ...form, lt_mcp_consent: 'approve' });
  return { answer, clientId, page };
}

async function tokensFor(clientId: string, code: string, extra: Record<string, string> = {}) {
  const tokens = await http()
    .post('/token')
    .type('form')
    .send({ client_id: clientId, code, code_verifier: CODE_VERIFIER, grant_type: 'authorization_code', ...extra });
  expect(tokens.status, JSON.stringify(tokens.body)).toBe(200);
  return tokens.body as { access_token: string; refresh_token: string };
}

const service = () => app!.get(CoreAiMcpOAuthService);

describe('MCP OAuth — tenant binding at the consent', () => {
  beforeEach(() => {
    useConfig();
    memberships = { 'user-ada': ['tenant-a', 'tenant-b'], 'user-root': ['tenant-a'] };
    stubTenantResolver();
    setBetterAuthTokenService({} as BetterAuthTokenService);
  });

  afterEach(async () => {
    setBetterAuthTokenService(null);
    setTenantContextResolver(undefined);
    await app?.close();
    app = undefined;
    ConfigService.setConfig({}, { reInit: true, warn: false });
  });

  it('offers the own active memberships only, and binds the chosen one into both tokens', async () => {
    await boot();
    const { page } = await consentPage(ada);
    expect(page.text).toContain('<select id="lt-mcp-tenant" name="lt_mcp_tenant" required>');
    expect(page.text).toContain('<option value="tenant-a">tenant-a</option>');
    expect(page.text).toContain('<option value="tenant-b">tenant-b</option>');
    // No global role: no "no tenant" choice
    expect(page.text).not.toContain('~none');

    const { answer, clientId } = await approve(ada, { lt_mcp_tenant: 'tenant-b' });
    expect(answer.status).toBe(302);
    const code = new URL(answer.headers.location).searchParams.get('code')!;
    const tokens = await tokensFor(clientId, code);
    expect(service().verifyAccessToken(tokens.access_token)?.tid).toBe('tenant-b');

    const refreshed = await http()
      .post('/token')
      .type('form')
      .send({ client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(service().verifyAccessToken(refreshed.body.access_token)?.tid).toBe('tenant-b');
  });

  it('refuses a tenant the page did not offer and shows the form again, issuing nothing', async () => {
    await boot();
    const codes = () =>
      app!.get(getConnectionToken()).db.collection('aiMcpOAuthCodes').docs as Array<Record<string, unknown>>;
    const before = codes().length;
    for (const choice of ['tenant-c', '', undefined]) {
      const { answer } = await approve(ada, choice === undefined ? {} : { lt_mcp_tenant: choice });
      expect(answer.status, String(choice)).toBe(200);
      expect(answer.text).toContain('Please choose the tenant this connection may access.');
    }
    // No code was issued for any of them
    expect(codes()).toHaveLength(before);
  });

  it('binds the only membership without asking', async () => {
    memberships['user-ada'] = ['tenant-a'];
    await boot();
    const { page, answer, clientId } = await approve(ada);
    expect(page.text).not.toContain('<select');
    expect(page.text).toContain('Tenant: <strong>tenant-a</strong>');
    const code = new URL(answer.headers.location).searchParams.get('code')!;
    expect(service().verifyAccessToken((await tokensFor(clientId, code)).access_token)?.tid).toBe('tenant-a');
  });

  it('offers "no tenant" to a user with a global role', async () => {
    await boot();
    const { page } = await consentPage(root);
    expect(page.text).toContain('<option value="~none">No tenant (global permissions only)</option>');

    const { answer, clientId } = await approve(root, { lt_mcp_tenant: '~none' });
    const code = new URL(answer.headers.location).searchParams.get('code')!;
    expect(service().verifyAccessToken((await tokensFor(clientId, code)).access_token)?.tid).toBe('');
  });

  /**
   * @regression   12.19.3 — every role without the `s_` prefix counted as global: a user with the ordinary `user` role
   *   was offered "no tenant", had to choose although they belong to one tenant only, and a refresh never bound their
   *   unbound grant. A global role is one the framework resolves against `user.roles` in every tenant
   *   (`RoleScope.GLOBAL`: ADMIN and `multiTenancy.globalOnlyRoles`).
   * @seen-failing Make hasGlobalRole() in src/core/modules/ai/services/core-ai-mcp-oauth.service.ts count every role
   *   without the `s_` prefix — registered as mutation `mcp-tenant-binding-any-role-global` in
   *   tests/regression-mutations.json.
   */
  it('counts only a role with platform authority as global, not the ordinary user role', async () => {
    const multiTenancy = { cacheTtlMs: 0, globalOnlyRoles: ['auditor'] };
    useConfig({}, multiTenancy);
    memberships['user-bea'] = ['tenant-a'];
    memberships['user-audit'] = ['tenant-a'];
    await boot();

    // The ordinary role: bound to the only membership without asking, like a user without roles
    const plain = await approve(bea);
    expect(plain.page.text).not.toContain('~none');
    expect(plain.page.text).toContain('Tenant: <strong>tenant-a</strong>');
    const plainCode = new URL(plain.answer.headers.location).searchParams.get('code')!;
    expect(service().verifyAccessToken((await tokensFor(plain.clientId, plainCode)).access_token)?.tid).toBe(
      'tenant-a',
    );

    // A role the project declared platform-wide: "no tenant" is offered beside the membership
    const declared = await consentPage(auditor);
    expect(declared.page.text).toContain('<option value="~none">');

    // An unbound grant of the ordinary role is bound on its next refresh
    useConfig({ tenantBinding: false }, multiTenancy);
    const unbound = await approve(bea);
    const unboundCode = new URL(unbound.answer.headers.location).searchParams.get('code')!;
    const tokens = await tokensFor(unbound.clientId, unboundCode);
    expect(service().verifyAccessToken(tokens.access_token)?.tid).toBeUndefined();
    useConfig({}, multiTenancy);
    const refreshed = await http()
      .post('/token')
      .type('form')
      .send({ client_id: unbound.clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(service().verifyAccessToken(refreshed.body.access_token)?.tid).toBe('tenant-a');
  });

  it('ends a refresh whose tenant the user can no longer enter, and revokes what it issued', async () => {
    await boot();
    const { answer, clientId } = await approve(ada, { lt_mcp_tenant: 'tenant-b' });
    const tokens = await tokensFor(clientId, new URL(answer.headers.location).searchParams.get('code')!);

    const stored = () =>
      app!.get(getConnectionToken()).db.collection('aiMcpOAuthRefreshTokens').docs as Array<Record<string, unknown>>;
    const before = stored().length;
    memberships['user-ada'] = ['tenant-a'];
    const refused = await http()
      .post('/token')
      .type('form')
      .send({ client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
    // The presented token is consumed and the one the rotation issued revoked: one token fewer, neither left
    expect(stored()).toHaveLength(before - 1);
    expect(stored().some((doc) => doc.token === tokens.refresh_token)).toBe(false);
  });

  /**
   * A connection made before 12.17.0 (or while the binding was off) is unbound. Its next refresh binds it to the tenant
   * the consent page would have bound without asking — the only membership of a user without a global role — so a
   * remote connector reaches its tenant without connecting again. Every other user keeps the unbound grant.
   *
   * @regression   12.17.0 — binding an unbound grant on refresh must never pick a tenant where the consent page asks:
   *   a user with several memberships, or one with a global role, would be confined to a tenant nobody chose.
   * @seen-failing Make tenantForUnboundGrant() in src/core/modules/ai/services/core-ai-mcp-oauth.service.ts take the
   *   first of several memberships — registered as mutation `mcp-refresh-binds-tenant-with-choice` in
   *   tests/regression-mutations.json.
   */
  it('binds an unbound grant on refresh where the consent page would not ask, and only there', async () => {
    const refresh = async (clientId: string, refreshToken: string) => {
      const answer = await http()
        .post('/token')
        .type('form')
        .send({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refreshToken });
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return answer.body as { access_token: string; refresh_token: string };
    };
    const storedBinding = (token: string) =>
      (
        app!.get(getConnectionToken()).db.collection('aiMcpOAuthRefreshTokens').docs as Array<Record<string, unknown>>
      ).find((doc) => doc.token === token)?.boundTenant;

    // Connected while the binding was off: unbound
    useConfig({ tenantBinding: false });
    memberships['user-ada'] = ['tenant-a'];
    await boot();
    const ada1 = await approve(ada);
    const adaTokens = await tokensFor(ada1.clientId, new URL(ada1.answer.headers.location).searchParams.get('code')!);
    const root1 = await approve(root);
    const rootTokens = await tokensFor(
      root1.clientId,
      new URL(root1.answer.headers.location).searchParams.get('code')!,
    );
    expect(service().verifyAccessToken(adaTokens.access_token)?.tid).toBeUndefined();

    // The binding switched on (the update): the only membership of a user without a global role is bound
    useConfig();
    const adaRefreshed = await refresh(ada1.clientId, adaTokens.refresh_token);
    expect(service().verifyAccessToken(adaRefreshed.access_token)?.tid).toBe('tenant-a');
    expect(storedBinding(adaRefreshed.refresh_token)).toBe('tenant-a');

    // A user with a global role stays unbound — the consent page would offer "no tenant" beside the membership
    const rootRefreshed = await refresh(root1.clientId, rootTokens.refresh_token);
    expect(service().verifyAccessToken(rootRefreshed.access_token)?.tid).toBeUndefined();
    expect(storedBinding(rootRefreshed.refresh_token)).toBeUndefined();

    // A user with several memberships stays unbound — the consent page would ask
    memberships['user-ada'] = ['tenant-a', 'tenant-b'];
    useConfig({ tenantBinding: false });
    const ada2 = await approve(ada);
    const ada2Tokens = await tokensFor(ada2.clientId, new URL(ada2.answer.headers.location).searchParams.get('code')!);
    useConfig();
    const ada2Refreshed = await refresh(ada2.clientId, ada2Tokens.refresh_token);
    expect(service().verifyAccessToken(ada2Refreshed.access_token)?.tid).toBeUndefined();
    expect(storedBinding(ada2Refreshed.refresh_token)).toBeUndefined();
  });

  /**
   * @regression   12.17.0 (release review) — the consent page bound every grant, also one for a project's own
   *   `@nestjs/mcp` endpoint, whose verifier does not read the binding: the page said "tenant A" and the token reached
   *   every tenant of the user there by header.
   * @seen-failing Make bindsTenantFor() in src/core/modules/ai/services/core-ai-mcp-oauth.service.ts answer true for
   *   every resource — registered as mutation `mcp-project-resource-grant-bound` in tests/regression-mutations.json.
   */
  it('binds only a grant for /ai/mcp — a project endpoint keeps the header, as before', async () => {
    const projectResource = `${BASE_URL}/mcp`;
    memberships['user-ada'] = ['tenant-a'];
    await boot();
    service().createMcpTokenVerifier({ resource: projectResource });

    const { page, answer, clientId } = await approve(ada, {}, { resource: projectResource });
    expect(page.text).not.toContain('lt_mcp_tenant');
    expect(page.text).not.toContain('Tenant:');
    const code = new URL(answer.headers.location).searchParams.get('code')!;
    const tokens = await tokensFor(clientId, code, { resource: projectResource });
    expect(service().verifyAccessToken(tokens.access_token)?.tid).toBeUndefined();

    // Nor does a refresh bind it, although the consent page would bind the only membership for /ai/mcp
    const refreshed = await http()
      .post('/token')
      .type('form')
      .send({ client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(service().verifyAccessToken(refreshed.body.access_token)?.tid).toBeUndefined();

    // The same user's grant for /ai/mcp is bound
    const mcp = await approve(ada);
    const mcpTokens = await tokensFor(mcp.clientId, new URL(mcp.answer.headers.location).searchParams.get('code')!);
    expect(service().verifyAccessToken(mcpTokens.access_token)?.tid).toBe('tenant-a');
  });

  it('binds nothing with the binding switched off, or without multiTenancy', async () => {
    for (const setup of [() => useConfig({ tenantBinding: false }), () => useConfig({}, null)]) {
      setup();
      await boot();
      const { page, answer, clientId } = await approve(ada);
      expect(page.text).not.toContain('lt_mcp_tenant');
      const code = new URL(answer.headers.location).searchParams.get('code')!;
      expect(service().verifyAccessToken((await tokensFor(clientId, code)).access_token)?.tid).toBeUndefined();
      await app!.close();
      app = undefined;
    }
  });
});
