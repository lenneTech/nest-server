/**
 * MCP OAuth under multi-tenancy, on the assembled stack: an OAuth access token reaches the same
 * tenant scope as a Better-Auth JWT.
 *
 * The guards run before the MCP controller, and an MCP OAuth access token is accepted by nothing but
 * that controller. So for such a request `CoreTenantGuard` saw no user: it never checked the tenant
 * header against a membership, and the request carried no tenant context. A generic MCP client
 * registered, passed the consent page, got its tokens, listed its tools — and every tenant-scoped tool
 * then answered "Tenant context required", even with a tenant header naming a tenant the user is an
 * active member of. Found in a consumer project; a session cookie and a Better-Auth JWT worked, only
 * the OAuth token failed.
 *
 * The token is signed through `CoreAiMcpOAuthService` here rather than obtained through the consent
 * flow, which `ai-mcp-oauth.e2e-spec.ts` walks: what is under test is what the RESOURCE does with a
 * valid token, and that does not depend on how the token was issued.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { InjectModel, MongooseModule, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { Db } from 'mongodb';
import { Model } from 'mongoose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, CoreTenantService, hasTenantRole, RequestContext, RoleEnum, TestHelper } from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import { getMountedMcpOAuth } from '../src/core/modules/ai/helpers/ai-mcp-oauth.registry';
import { CoreAiMcpOAuthService } from '../src/core/modules/ai/services/core-ai-mcp-oauth.service';
import { AiTool } from '../src/core/modules/ai/tools/ai-tool.base';
import { AiToolRegistry } from '../src/core/modules/ai/tools/ai-tool.registry';
import {
  apiTokenIamConfig,
  ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { createOwnSqlTestDatabase, type OwnSqlTestDatabase } from './helpers/sql-test-db';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

@Schema({ timestamps: true })
class McpTenantNote {
  @Prop({ type: String })
  tenantId: string;

  @Prop({ required: true, type: String })
  text: string;
}
const McpTenantNoteSchema = SchemaFactory.createForClass(McpTenantNote);

/**
 * A tenant-scoped read, plus what the request context looked like while it ran — the scope the
 * Mongoose plugins and `assertTenantRole()` decide by.
 */
@Injectable()
class ListMcpTenantNotesTool extends AiTool {
  readonly description = 'List the notes of the current tenant.';
  readonly name = 'list_tenant_notes';
  readonly parameters = { properties: {}, type: 'object' };
  readonly roles = [RoleEnum.S_USER];

  constructor(
    registry: AiToolRegistry,
    @InjectModel('McpTenantNote') private readonly noteModel: Model<McpTenantNote>,
  ) {
    super(registry);
  }

  async execute() {
    const notes = await this.noteModel.find().sort({ text: 1 }).lean().exec();
    const context = RequestContext.get();
    return {
      currentUserId: context?.currentUser?.id ?? null,
      isMember: hasTenantRole('member'),
      notes: notes.map((note) => note.text),
      tenantId: context?.tenantId ?? null,
      tenantRole: context?.tenantRole ?? null,
    };
  }
}

/** Tenants a confirmed run of the destructive tool below ran in */
const archivedIn: string[] = [];

/** A destructive tool: on the 2026 path it asks first, with a confirmation bound to user, tool, arguments and tenant */
@Injectable()
class ArchiveMcpTenantNoteTool extends AiTool {
  readonly description = 'Archives a note of the current tenant.';
  readonly destructive = true;
  readonly name = 'archive_tenant_note';
  readonly parameters = { properties: { id: { type: 'string' } }, required: ['id'], type: 'object' };
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>) {
    archivedIn.push(`${RequestContext.get()?.tenantId ?? 'none'}:${args.id}`);
    return { archived: args.id };
  }
}

/** A slow read: on the 2026 path it becomes an MCP task (`ai.mcp.tasks`) for a client that declared the extension */
@Injectable()
class SlowMcpTenantReportTool extends AiTool {
  readonly description = 'Builds a report of the current tenant slowly.';
  readonly name = 'slow_tenant_report';
  readonly parameters = { properties: {}, type: 'object' };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { tenantId: RequestContext.get()?.tenantId ?? null };
  }
}

@Module({
  imports: [MongooseModule.forFeature([{ name: 'McpTenantNote', schema: McpTenantNoteSchema }])],
  providers: [ListMcpTenantNotesTool, ArchiveMcpTenantNoteTool, SlowMcpTenantReportTool],
})
class McpTenantNotesModule {}

describe('MCP OAuth — tenant context for an OAuth access token (e2e)', () => {
  let app: NestExpressApplication;
  let db: Db;
  let helper: TestHelper;
  let iamDb: IamTestDb;
  let oauth: CoreAiMcpOAuthService;
  let previousConfig: any;
  // In the SQL projects: a database of this suite's own on the project's server. Its configuration (multiTenancy)
  // isolates the tenant-scoped AI tables, and the project's shared database is used by suites without multiTenancy
  let sqlDatabase: OwnSqlTestDatabase | undefined;

  const suffix = `${Date.now()}`;
  const tenantA = `mcp-tenant-a-${suffix}`;
  const tenantB = `mcp-tenant-b-${suffix}`;

  let member: ApiTokenTestUser;
  let outsider: ApiTokenTestUser;

  const asTenant = (tenantId: string) => ({ 'x-tenant-id': tenantId });
  const oauthToken = (user: ApiTokenTestUser) => oauth.signAccessToken(user.id, 'e2e-mcp-client');

  /** One `tools/call` of the notes tool in a fresh MCP session. */
  async function listNotes(token: string, headers: Record<string, string> = {}) {
    const session = await helper.mcpSession({ headers, token });
    try {
      return await session.callTool('list_tenant_notes');
    } finally {
      await session.close();
    }
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    sqlDatabase = await createOwnSqlTestDatabase(`mcp-oauth-tenant-${process.pid}`);
    const config = apiTokenIamConfig('mcp-oauth-tenant', {
      ...(sqlDatabase
        ? {
            database: {
              ownerUrl: sqlDatabase.ownerUrl,
              sqlEngine: process.env.NSC__DATABASE__SQL_ENGINE,
              url: sqlDatabase.appUrl,
            },
          }
        : {}),
      ai: {
        ...(envConfig as any).ai,
        mcp: {
          oauth: true,
          oauthSecret: 'e2e-mcp-oauth-tenant-signing-secret-32-plus-chars',
          tasks: { afterMs: 300, pollIntervalMs: 50 },
        },
      },
      multiTenancy: { cacheTtlMs: 0 },
    });
    app = await bootApiTokenIamApp(config, { imports: [McpTenantNotesModule] });
    helper = new TestHelper(app);
    // CoreModule.forRoot() alone registers no user model: users and Better-Auth stay on MongoDB
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    db = iamDb.mongo;
    oauth = app.get(CoreAiMcpOAuthService);

    member = await signUpAndSignIn(helper, iamDb, 'mcp-member');
    outsider = await signUpAndSignIn(helper, iamDb, 'mcp-outsider');
    await app.get(CoreTenantService).addMember(tenantA, member.id, 'member');

    await db.collection('mcptenantnotes').insertMany([
      { tenantId: tenantA, text: 'a-1' },
      { tenantId: tenantA, text: 'a-2' },
      { tenantId: tenantB, text: 'b-1' },
    ]);
  });

  afterAll(async () => {
    await app?.close();
    const server = app?.getHttpServer();
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await iamDb?.close();
    await sqlDatabase?.drop();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  /**
   * @regression   11.43.2 and earlier — an MCP OAuth access token is resolved inside the MCP controller,
   *   after the guards, so `CoreTenantGuard` never turned the tenant header into a context: every
   *   tenant-scoped tool answered "Tenant context required" to an active member of that tenant.
   * @seen-failing Drop the `scopeLateResolvedUser()` call from `resolveScopedUser()` in
   *   src/core/modules/ai/core-ai-mcp.controller.ts — registered as mutation
   *   `mcp-oauth-user-tenant-unscoped` in tests/regression-mutations.json.
   */
  it('gives an active member the tenant the header names, as for a Better-Auth JWT', async () => {
    const viaOAuth = await listNotes(oauthToken(member), asTenant(tenantA));

    expect(viaOAuth.isError, viaOAuth.content?.[0]?.text).toBeFalsy();
    expect(viaOAuth.json).toMatchObject({ notes: ['a-1', 'a-2'], tenantId: tenantA, tenantRole: 'member' });

    // The credential does not change the answer.
    const viaJwt = await listNotes(member.token, asTenant(tenantA));
    expect(viaJwt.isError, viaJwt.content?.[0]?.text).toBeFalsy();
    expect(viaOAuth.json).toEqual(viaJwt.json);
  });

  /**
   * @regression   11.43.2 and earlier — for a user resolved by the MCP controller, `RequestContext`
   *   carried no current user, which the Mongoose plugins read as SYSTEM work (no audit fields,
   *   `mongooseRoleGuardPlugin` not applied) and `assertTenantRole()` as an anonymous caller.
   * @seen-failing Drop `(req as any).user = user;` from `scopeLateResolvedUser()` in
   *   src/core/modules/ai/core-ai-mcp.controller.ts — registered as mutation
   *   `mcp-oauth-user-not-on-request` in tests/regression-mutations.json.
   */
  it('runs the tool with the OAuth user as the current user of the request', async () => {
    const result = await listNotes(oauthToken(member), asTenant(tenantA));

    expect(result.isError, result.content?.[0]?.text).toBeFalsy();
    expect(result.json).toMatchObject({ currentUserId: member.id, isMember: true });
  });

  /**
   * @regression   11.43.2 fix, refusal half — the tenant must come from a membership, never from the
   *   header alone; a freely chosen tenant id is harmless only because of that.
   * @seen-failing Make `resolveMembershipContext()` in src/core/modules/tenant/core-tenant.guard.ts
   *   return the header's tenant without a membership — registered as mutation
   *   `mcp-oauth-tenant-from-header` in tests/regression-mutations.json.
   */
  describe('keeps every other tenant closed', () => {
    it('refuses a tenant the user is not a member of', async () => {
      const result = await listNotes(oauthToken(member), asTenant(tenantB));

      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain('Tenant context required');
    });

    it('refuses an outsider naming a tenant with data', async () => {
      const result = await listNotes(oauthToken(outsider), asTenant(tenantA));

      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain('Tenant context required');
    });
  });

  it('establishes no tenant without a header — for either credential', async () => {
    // What the guard gives an @Roles(S_EVERYONE) route without a header: nothing. The MCP endpoint
    // stays exactly as narrow for an OAuth token as for a JWT.
    for (const token of [oauthToken(member), member.token]) {
      const result = await listNotes(token);
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain('Tenant context required');
    }
  });

  /**
   * @regression   DEV-3832 (db-agnostic phase 4, review) — CoreAiPromptService wrote `tenantId: undefined` after the
   *   insert. MongoDB drops the key; a SQL store wrote NULL, row-level security refused the row the insert had stamped
   *   with the member's tenant, and creating a personal prompt inside a tenant answered 403 with an orphan row left.
   *   Since DEV-3833 the SQL update compiler skips a field given as `undefined` as well, so the service's guard is what
   *   this test pins: a personal prompt gets no tenant written at all, not even an explicit `null`.
   * @seen-failing Write `tenantId: tenantId ?? null` in CoreAiPromptService.create() in
   *   src/core/modules/ai/services/core-ai-prompt.service.ts — registered as mutation `ai-prompt-tenant-written-as-null`
   *   in tests/regression-mutations.json.
   */
  it('lets a member create a personal prompt inside the tenant and take a shared one back', async () => {
    const name = `tenant-prompt-${Date.now()}`;
    const created: any = await helper.rest('/ai/prompts', {
      headers: asTenant(tenantA),
      method: 'POST',
      payload: { content: 'Summarize the notes', name },
      statusCode: 201,
      token: member.token,
    });
    expect(created).toMatchObject({ name, ownerId: member.id, scope: 'user' });

    // Scope changes write the tenant only when there is one: back to `user` must not write it as NULL either
    const personal: any = await helper.rest(`/ai/prompts/${created.id}`, {
      headers: asTenant(tenantA),
      method: 'PUT',
      payload: { scope: 'user' },
      statusCode: 200,
      token: member.token,
    });
    expect(personal).toMatchObject({ id: created.id, scope: 'user' });
  });

  /**
   * @regression   12.17.0 — a connection bound to a tenant at the consent must stay in that tenant: on every request the
   *   membership and the tenant are checked again, and a header naming another tenant is refused. Without the check a
   *   removed member kept the tenant for the token's lifetime.
   * @seen-failing Skip the membership check of a bound token in scopeLateResolvedUser()
   *   (src/core/modules/ai/core-ai-mcp.controller.ts) — registered as mutation `mcp-bound-tenant-unchecked` in
   *   tests/regression-mutations.json.
   */
  describe('a connection bound to a tenant at the consent (12.17.0)', () => {
    const tenantC = `mcp-tenant-c-${suffix}`;
    const boundToken = (user: ApiTokenTestUser, tenant: string) =>
      oauth.signAccessToken(user.id, 'e2e-mcp-client', 3600, undefined, tenant);
    const initialize = (token: string, headers: Record<string, string>, statusCode: number) =>
      helper.mcp(
        {
          id: 1,
          jsonrpc: '2.0',
          method: 'initialize',
          params: { capabilities: {}, clientInfo: { name: 'e2e', version: '1' }, protocolVersion: '2025-06-18' },
        },
        { headers, statusCode, token },
      );

    it('works in its tenant without any header — what a remote connector needs', async () => {
      const result = await listNotes(boundToken(member, tenantA));
      expect(result.isError, result.content?.[0]?.text).toBeFalsy();
      expect(result.json).toMatchObject({ notes: ['a-1', 'a-2'], tenantId: tenantA, tenantRole: 'member' });
      // A header naming the same tenant is fine
      const same = await listNotes(boundToken(member, tenantA), asTenant(tenantA));
      expect(same.json).toMatchObject({ tenantId: tenantA });
    });

    it('refuses a header naming another tenant, and a tenant the user is not a member of', async () => {
      await initialize(boundToken(member, tenantA), asTenant(tenantB), 403);
      await initialize(boundToken(outsider, tenantA), {}, 403);
    });

    it('ends the access with the next request once the membership is gone', async () => {
      await app.get(CoreTenantService).addMember(tenantC, member.id, 'member');
      const token = boundToken(member, tenantC);
      const before = await listNotes(token);
      expect(before.json).toMatchObject({ tenantId: tenantC });

      await app.get(CoreTenantService).removeMember(tenantC, member.id);
      await initialize(token, {}, 403);
    });

    /**
     * @regression   12.19.1 — a tenant purge left the MCP OAuth grants bound to that tenant behind; checked here on the
     *   real stores of every database the suite runs on (the unit spec pins the reference table).
     * @seen-failing Drop the MCP OAuth grants from TENANT_REFERENCES in src/core/modules/tenant/core-tenant.service.ts —
     *   registered as mutation `tenant-purge-keeps-mcp-grants-e2e` in tests/regression-mutations.json.
     */
    it("ends the tenant's bound grants when the tenant is purged, and no other grant", async () => {
      const doomed = `mcp-tenant-purged-${suffix}`;
      const doomedToken = await oauth.issueRefreshToken(member.id, 'e2e-mcp-client', undefined, doomed);
      const keptToken = await oauth.issueRefreshToken(member.id, 'e2e-mcp-client', undefined, tenantA);

      await app.get(CoreTenantService).purgeTenantData(doomed);

      expect(await oauth.rotateRefreshToken(doomedToken, 'e2e-mcp-client')).toBeNull();
      expect(await oauth.rotateRefreshToken(keptToken, 'e2e-mcp-client')).toMatchObject({ tenant: tenantA });
    });

    it('keeps the binding through the code and refresh token stores, on every database', async () => {
      const code = `bound-code-${Date.now()}`;
      await oauth.saveAuthorizationCode(code, {
        clientId: 'e2e-mcp-client',
        codeChallenge: 'challenge',
        tenant: tenantA,
        userId: member.id,
      });
      expect(await oauth.consumeAuthorizationCode(code, 'e2e-mcp-client')).toMatchObject({ tenant: tenantA });

      for (const tenant of [tenantA, '']) {
        const refresh = await oauth.issueRefreshToken(member.id, 'e2e-mcp-client', undefined, tenant);
        const rotated = await oauth.rotateRefreshToken(refresh, 'e2e-mcp-client');
        expect(rotated, tenant).toMatchObject({ tenant });
      }
      // An unbound grant takes the tenant the consent page would bind without asking: the only active membership of a
      // user without a global role (`member`: tenantA, the tenantC membership above has ended) ...
      const adopted = await oauth.rotateRefreshToken(
        await oauth.issueRefreshToken(member.id, 'e2e-mcp-client'),
        'e2e-mcp-client',
      );
      expect(adopted?.tenant).toBe(tenantA);
      // ... and stays unbound where the consent page would have nothing to bind (`outsider`: no membership)
      const unbound = await oauth.rotateRefreshToken(
        await oauth.issueRefreshToken(outsider.id, 'e2e-mcp-client'),
        'e2e-mcp-client',
      );
      expect(unbound?.tenant).toBeUndefined();
    });

    it('bound to "no tenant": no tenant context, and no header may add one', async () => {
      const token = boundToken(member, '');
      const result = await listNotes(token);
      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain('Tenant context required');
      await initialize(token, asTenant(tenantA), 403);
    });
  });

  /**
   * The same tenant rules on the MCP 2026-07-28 path (12.18.0): the controller resolves the user and the tenant before
   * it hands a 2026 request to @nestjs/mcp, so the tool runs in exactly the scope the 2025 path gives it.
   */
  describe('on the MCP 2026-07-28 path (12.18.0)', () => {
    let baseUrl: string;
    const boundToken = (user: ApiTokenTestUser, tenant: string) =>
      oauth.signAccessToken(user.id, 'e2e-mcp-client', 3600, undefined, tenant);

    beforeAll(async () => {
      const server = app.getHttpServer();
      if (!server.listening) {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      }
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    /** One `tools/call` of the notes tool with a 2026 client; rejects when the endpoint refuses the connection */
    async function listNotes2026(token: string, headers: Record<string, string> = {}, route = '/ai/mcp') {
      const client = new Client({ name: 'e2e-2026', version: '1' }, { versionNegotiation: { mode: 'auto' } } as any);
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}${route}`), {
        requestInit: { headers: { ...headers, authorization: `Bearer ${token}` } },
      } as any);
      await client.connect(transport as any);
      try {
        expect((client as any).getNegotiatedProtocolVersion?.()).toBe('2026-07-28');
        const result: any = await client.callTool({ arguments: {}, name: 'list_tenant_notes' });
        return { ...result, json: result.content?.[0]?.text ? JSON.parse(result.content[0].text) : undefined };
      } finally {
        await client.close();
      }
    }

    it('gives an unbound OAuth token the tenant of an active membership the header names', async () => {
      const result = await listNotes2026(oauthToken(member), asTenant(tenantA));
      expect(result.json).toMatchObject({ notes: ['a-1', 'a-2'], tenantId: tenantA });
    });

    it('works in the bound tenant without a header, and refuses a header naming another tenant', async () => {
      const result = await listNotes2026(boundToken(member, tenantA));
      expect(result.json).toMatchObject({ notes: ['a-1', 'a-2'], tenantId: tenantA, tenantRole: 'member' });
      await expect(listNotes2026(boundToken(member, tenantA), asTenant(tenantB))).rejects.toThrow();
    });

    it('refuses a token bound to a tenant the user is not a member of', async () => {
      await expect(listNotes2026(boundToken(outsider, tenantA))).rejects.toThrow();
    });

    /**
     * @regression   12.18.0 (publish-gate test review) — a confirmation is asked for in one tenant; replayed with a
     *   header naming another tenant of the same user, it would run the destructive tool there, unconfirmed.
     * @seen-failing Drop the tenant check in readConfirmation() in
     *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
     *   `mcp-modern-confirmation-ignores-tenant` in tests/regression-mutations.json.
     */
    it('does not let a confirmation asked for in one tenant run the tool in another', async () => {
      const tenantD = `mcp-tenant-d-${suffix}`;
      await app.get(CoreTenantService).addMember(tenantD, member.id, 'member');
      const token = oauthToken(member);
      const open = async (tenant: string) => {
        const client = new Client({ name: 'e2e-2026-manual', version: '1' }, {
          capabilities: { elicitation: { form: {} } },
          inputRequired: { autoFulfill: false },
          versionNegotiation: { mode: 'auto' },
        } as any);
        const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/ai/mcp`), {
          requestInit: { headers: { ...asTenant(tenant), authorization: `Bearer ${token}` } },
        } as any);
        await client.connect(transport as any);
        const call = (params: Record<string, unknown>) =>
          client.callTool(params as any, { allowInputRequired: true } as any) as Promise<any>;
        return { call, close: () => client.close() };
      };
      const accept = { confirm: { action: 'accept', content: { confirm: true } } };

      const inA = await open(tenantA);
      const inD = await open(tenantD);
      try {
        const asked = await inA.call({ arguments: { id: 'n-1' }, name: 'archive_tenant_note' });
        expect(asked.resultType).toBe('input_required');
        const elsewhere = await inD.call({
          arguments: { id: 'n-1' },
          inputResponses: accept,
          name: 'archive_tenant_note',
          requestState: asked.requestState,
        });
        expect(elsewhere.resultType).toBe('input_required');
        expect(archivedIn).toEqual([]);

        // The fixture can confirm: the same answer in the tenant it was asked for runs the tool there
        const confirmed = await inA.call({
          arguments: { id: 'n-1' },
          inputResponses: accept,
          name: 'archive_tenant_note',
          requestState: asked.requestState,
        });
        expect(confirmed.isError).toBeFalsy();
        expect(archivedIn).toEqual([`${tenantA}:n-1`]);
      } finally {
        await inA.close();
        await inD.close();
      }
    });

    /**
     * @regression   12.19.0 — an MCP task belongs to the user AND the tenant of the request that created it: read from
     *   another tenant of the same user, its result (computed with the first tenant's data) would cross the boundary.
     * @seen-failing Skip the tenant comparison in ownTask() in
     *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
     *   `mcp-task-tenant-unchecked` in tests/regression-mutations.json.
     */
    it('keeps an MCP task in the tenant that created it', async () => {
      const tenantE = `mcp-tenant-e-${suffix}`;
      await app.get(CoreTenantService).addMember(tenantE, member.id, 'member');
      const token = oauthToken(member);
      let id = 1;
      const rpc = async (tenant: string, method: string, params: Record<string, unknown>, name: string) => {
        const response = await fetch(`${baseUrl}/mcp`, {
          body: JSON.stringify({
            id: id++,
            jsonrpc: '2.0',
            method,
            params: {
              ...params,
              _meta: {
                'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              },
            },
          }),
          headers: {
            ...asTenant(tenant),
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'mcp-method': method,
            'mcp-name': name,
            'mcp-protocol-version': '2026-07-28',
          },
          method: 'POST',
        });
        const text = await response.text();
        const data = text.includes('data:')
          ? text
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
              .pop()!
          : text;
        return JSON.parse(data) as { error?: { code: number }; result?: any };
      };

      const created = await rpc(
        tenantA,
        'tools/call',
        { arguments: {}, name: 'slow_tenant_report' },
        'slow_tenant_report',
      );
      expect(created.result?.resultType).toBe('task');
      const taskId = created.result.taskId;

      const elsewhere = await rpc(tenantE, 'tasks/get', { taskId }, taskId);
      expect(elsewhere.error?.code).toBe(-32602);
      expect(elsewhere.result).toBeUndefined();

      // The tenant that created it reads it, with the result computed in that tenant
      let task: any;
      for (let attempt = 0; attempt < 100; attempt++) {
        task = (await rpc(tenantA, 'tasks/get', { taskId }, taskId)).result;
        if (task?.status !== 'working') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(task?.status).toBe('completed');
      expect(task.result?.content?.[0]?.text).toContain(tenantA);
    });

    /**
     * @regression   12.18.0 — the endpoint answers at `ai.mcp.path` (default `/mcp`) and at the `/ai/mcp` alias: one
     *   endpoint, so a token issued for either route must work at both, and each route needs metadata naming itself.
     * @seen-failing Count the primary route only in mcpResources() in
     *   src/core/modules/ai/services/core-ai-mcp-oauth.service.ts — registered as mutation
     *   `mcp-alias-resources-primary-only` in tests/regression-mutations.json.
     */
    it('serves both routes as one resource: metadata per route, a token for either works at both', async () => {
      const mounted = getMountedMcpOAuth()!;
      const base = mounted.baseUrl;
      expect(mounted.resourceUrl).toBe(`${base}/mcp`);
      expect(mounted.aliases?.map((alias) => alias.resourceUrl)).toEqual([`${base}/ai/mcp`]);

      for (const route of ['/mcp', '/ai/mcp']) {
        const metadata = await fetch(`${baseUrl}/.well-known/oauth-protected-resource${route}`).then((r) => r.json());
        expect(metadata).toMatchObject({ authorization_servers: [expect.any(String)], resource: `${base}${route}` });
        const refused = await fetch(`${baseUrl}${route}`, {
          body: '{}',
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        });
        expect(refused.status).toBe(401);
        expect(refused.headers.get('www-authenticate')).toContain(`/.well-known/oauth-protected-resource${route}"`);
      }

      const forAlias = oauth.signAccessToken(member.id, 'e2e-mcp-client', 3600, `${base}/ai/mcp`, tenantA);
      const forPrimary = oauth.signAccessToken(member.id, 'e2e-mcp-client', 3600, `${base}/mcp`, tenantA);
      expect((await listNotes2026(forAlias, {}, '/mcp')).json).toMatchObject({ tenantId: tenantA });
      expect((await listNotes2026(forPrimary, {}, '/ai/mcp')).json).toMatchObject({ tenantId: tenantA });
      // A token for an endpoint this server does not serve is refused at both
      const foreign = oauth.signAccessToken(member.id, 'e2e-mcp-client', 3600, `${base}/other`, tenantA);
      await expect(listNotes2026(foreign, {}, '/mcp')).rejects.toThrow();
    });
  });
});
