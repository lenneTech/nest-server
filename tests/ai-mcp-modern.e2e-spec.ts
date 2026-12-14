/**
 * E2E: MCP 2026-07-28 on the framework's endpoint (12.18.0), with the 2026 client of `@modelcontextprotocol/client`.
 *
 * One URL, two paths: a 2026-07-28 client (`server/discover`, a `_meta` envelope on every request) is served by
 * `@nestjs/mcp`; a 2025 client keeps the SDK v1 path. These cases prove the 2026 path keeps what the 2025 path
 * enforces: authentication, the role filter, `authorize()`, confirmation (MRTR, signed and bound to the call) and the
 * sanitized result.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Tool } from '@nestjs/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, Roles } from '../src';
import { withMcpContent } from '../src/core/modules/ai/helpers/ai-mcp-result.helper';
import { TestHelper } from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import { AiTool } from '../src/core/modules/ai/tools/ai-tool.base';
import { AiToolRegistry } from '../src/core/modules/ai/tools/ai-tool.registry';
import {
  apiTokenIamConfig,
  ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

const executed: string[] = [];

@Injectable()
class ReadNotesTool extends AiTool {
  readonly description = 'Reads the notes.';
  readonly name = 'e2e_read_notes';
  readonly parameters = { properties: { topic: { type: 'string' } }, type: 'object' };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>) {
    executed.push(`read:${args.topic ?? ''}`);
    return { notes: ['a', 'b'], password: 'never-sent' };
  }
}

@Injectable()
class DeleteNoteTool extends AiTool {
  readonly description = 'Deletes a note.';
  readonly destructive = true;
  readonly name = 'e2e_delete_note';
  readonly parameters = { properties: { id: { type: 'string' } }, required: ['id'], type: 'object' };
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>) {
    executed.push(`delete:${args.id}`);
    return { deleted: args.id };
  }
}

@Injectable()
class AdminTool extends AiTool {
  readonly description = 'Admins only.';
  readonly name = 'e2e_admin_only';
  readonly parameters = { properties: {}, type: 'object' };
  readonly roles = [RoleEnum.ADMIN];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    executed.push('admin');
    return { ok: true };
  }
}

const IMAGE = { data: 'iVBORw0KGgo=', mimeType: 'image/png', type: 'image' };

@Injectable()
class ChartTool extends AiTool {
  readonly description = 'A chart.';
  readonly name = 'e2e_chart';
  readonly parameters = { properties: {}, type: 'object' };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];
  readonly ui = { html: () => '<p>chart</p>', uri: 'ui://e2e-modern-chart/app.html' };

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    return withMcpContent({ total: 3 }, [IMAGE as any]);
  }
}

/** A project's own @nestjs/mcp tools, served on the same endpoint and guarded by their own @Roles() */
@Injectable()
class ProjectMcpTools {
  @Tool({ description: 'Any signed-in user.', name: 'project_ping' })
  @Roles(RoleEnum.S_USER)
  ping() {
    executed.push('project:ping');
    return { pong: true };
  }

  @Tool({ description: 'Admins only.', name: 'project_admin' })
  @Roles(RoleEnum.ADMIN)
  admin() {
    executed.push('project:admin');
    return { ok: true };
  }

  /** Scopes cannot be checked on the framework endpoint (its credentials carry none): not served there */
  @Tool({ description: 'Needs a scope.', name: 'project_scoped', scopes: ['payments:write'] })
  @Roles(RoleEnum.S_USER)
  scoped() {
    executed.push('project:scoped');
    return { refunded: true };
  }
}

@Injectable()
class ArchiveNoteTool extends AiTool {
  readonly description = 'Archives a note.';
  readonly destructive = true;
  readonly name = 'e2e_archive_note';
  readonly parameters = { properties: { id: { type: 'string' } }, required: ['id'], type: 'object' };
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>) {
    executed.push(`archive:${args.id}`);
    return { archived: args.id };
  }
}

/** A project tool without @Roles(): written for stdio, say — never served by the framework endpoint */
@Injectable()
class UnguardedProjectTools {
  @Tool({ description: 'An operator tool with no roles.', name: 'project_unguarded' })
  purge() {
    executed.push('project:unguarded');
    return { purged: true };
  }
}

@Module({
  providers: [
    ReadNotesTool,
    DeleteNoteTool,
    ArchiveNoteTool,
    AdminTool,
    ChartTool,
    ProjectMcpTools,
    UnguardedProjectTools,
  ],
})
class ModernToolsModule {}

describe('MCP 2026-07-28 on the framework endpoint (e2e)', () => {
  let app: NestExpressApplication;
  let helper: TestHelper;
  let iamDb: IamTestDb;
  let previousConfig: any;
  let member: ApiTokenTestUser;
  let other: ApiTokenTestUser;
  let baseUrl: string;

  /** A client that answers nothing itself: the test sends the retry with the state and answer it chooses */
  async function manual(token: string) {
    const client = new Client({ name: 'e2e-2026-manual', version: '1.0.0' }, {
      capabilities: { elicitation: { form: {} } },
      inputRequired: { autoFulfill: false },
      versionNegotiation: { mode: 'auto' },
    } as any);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/ai/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    } as any);
    await client.connect(transport as any);
    const call = (params: Record<string, unknown>) =>
      client.callTool(params as any, { allowInputRequired: true } as any) as Promise<any>;
    return { call, close: () => client.close() };
  }

  const ACCEPT = { confirm: { action: 'accept', content: { confirm: true } } };

  async function connect(
    token: string | undefined,
    answer?: (request: any) => any,
  ): Promise<{ client: Client; close: () => Promise<void> }> {
    const client = new Client({ name: 'e2e-2026', version: '1.0.0' }, {
      capabilities: answer ? { elicitation: { form: {} } } : {},
      versionNegotiation: { mode: 'auto' },
    } as any);
    if (answer) {
      (client as any).setRequestHandler('elicitation/create', async (request: any) => answer(request));
    }
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/ai/mcp`), {
      requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : {},
    } as any);
    await client.connect(transport as any);
    return { client, close: () => client.close() };
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-modern', {
      ai: { ...(envConfig as any).ai, mcp: { resultTypes: ['image', 'structuredContent', 'ui'] } },
    });
    app = await bootApiTokenIamApp(config, { imports: [ModernToolsModule] });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-modern-member');
    other = await signUpAndSignIn(helper, iamDb, 'mcp-modern-other');
  });

  afterAll(async () => {
    const server = app?.getHttpServer();
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await app?.close();
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  /**
   * @regression   12.18.0 — the 2026-07-28 path lists the framework's tools through @nestjs/mcp; without the filter
   *   every user would see every tool, the admin's included.
   * @seen-failing Serve every tool in filter() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts —
   *   registered as mutation `mcp-modern-filter-ignores-roles` in tests/regression-mutations.json.
   */
  it('negotiates 2026-07-28 and lists only the tools the user may use, with annotations', async () => {
    const { client, close } = await connect(member.token);
    try {
      expect((client as any).getNegotiatedProtocolVersion?.() ?? (client as any).protocolVersion).toBe('2026-07-28');
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(['e2e_read_notes', 'e2e_delete_note']));
      expect(names).not.toContain('e2e_admin_only');
      expect(tools.find((tool) => tool.name === 'e2e_read_notes')?.annotations).toMatchObject({ readOnlyHint: true });
      expect(tools.find((tool) => tool.name === 'e2e_delete_note')?.annotations).toMatchObject({
        destructiveHint: true,
        readOnlyHint: false,
      });
    } finally {
      await close();
    }
  });

  it('refuses a request without credentials with 401', async () => {
    await expect(connect(undefined)).rejects.toThrow();
  });

  it('runs a read tool and sanitizes its result', async () => {
    const { client, close } = await connect(member.token);
    try {
      const result: any = await client.callTool({ arguments: { topic: 'x' }, name: 'e2e_read_notes' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('"notes"');
      expect(result.content[0].text).not.toContain('never-sent');
    } finally {
      await close();
    }
  });

  it('refuses a tool the user may not use', async () => {
    const { client, close } = await connect(member.token);
    try {
      const result: any = await client
        .callTool({ arguments: {}, name: 'e2e_admin_only' })
        .catch((error: unknown) => ({ error }));
      expect(result.error ?? result.isError).toBeTruthy();
      expect(executed).not.toContain('admin');
    } finally {
      await close();
    }
  });

  it('asks for confirmation (MRTR) and runs a destructive tool only after an explicit yes', async () => {
    const asked: any[] = [];
    const yes = await connect(member.token, (request) => {
      asked.push(request);
      return { action: 'accept', content: { confirm: true } };
    });
    try {
      const result: any = await yes.client.callTool({ arguments: { id: 'n-1' }, name: 'e2e_delete_note' });
      expect(result.isError).toBeFalsy();
      expect(asked).toHaveLength(1);
      expect(executed).toContain('delete:n-1');
    } finally {
      await yes.close();
    }

    const no = await connect(member.token, () => ({ action: 'decline' }));
    try {
      const result: any = await no.client.callTool({ arguments: { id: 'n-2' }, name: 'e2e_delete_note' });
      expect(result.isError).toBe(true);
      expect(executed).not.toContain('delete:n-2');
    } finally {
      await no.close();
    }
  });

  /**
   * @regression   12.18.0 — the confirmation of a 2026-07-28 call rides through the client (MRTR); an answer that is not
   *   bound to the exact call would let a client confirm one call and run another.
   * @seen-failing Drop the arguments check in readConfirmation() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-modern-confirmation-ignores-arguments` in tests/regression-mutations.json.
   */
  it('does not run a call whose arguments differ from the confirmed ones', async () => {
    const { call, close } = await manual(member.token);
    try {
      const asked = await call({ arguments: { id: 'n-4' }, name: 'e2e_delete_note' });
      expect(asked.resultType).toBe('input_required');
      const retried = await call({
        arguments: { id: 'n-5' },
        inputResponses: ACCEPT,
        name: 'e2e_delete_note',
        requestState: asked.requestState,
      });
      expect(retried.resultType).toBe('input_required');
      expect(executed).not.toContain('delete:n-5');
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 — a confirmed answer replayed with the same state would run the destructive call again.
   * @seen-failing Accept a used nonce in useNonce() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts —
   *   registered as mutation `mcp-modern-confirmation-replayed` in tests/regression-mutations.json.
   */
  it('runs a confirmed call once: the same answer replayed asks again', async () => {
    const { call, close } = await manual(member.token);
    try {
      const asked = await call({ arguments: { id: 'n-6' }, name: 'e2e_delete_note' });
      const params = {
        arguments: { id: 'n-6' },
        inputResponses: ACCEPT,
        name: 'e2e_delete_note',
        requestState: asked.requestState,
      };
      const first = await call(params);
      expect(first.isError).toBeFalsy();
      const replayed = await call(params);
      expect(replayed.resultType).toBe('input_required');
      expect(executed.filter((entry) => entry === 'delete:n-6')).toHaveLength(1);
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 — a confirmation state minted for one user, answered by another, must not confirm.
   * @seen-failing Drop the user check in readConfirmation() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts
   *   — registered as mutation `mcp-modern-confirmation-ignores-user` in tests/regression-mutations.json.
   */
  it("does not accept another user's confirmation state", async () => {
    const mine = await manual(member.token);
    const theirs = await manual(other.token);
    try {
      const asked = await mine.call({ arguments: { id: 'n-7' }, name: 'e2e_delete_note' });
      const replayed = await theirs.call({
        arguments: { id: 'n-7' },
        inputResponses: ACCEPT,
        name: 'e2e_delete_note',
        requestState: asked.requestState,
      });
      expect(replayed.resultType).toBe('input_required');
      expect(executed).not.toContain('delete:n-7');
    } finally {
      await mine.close();
      await theirs.close();
    }
  });

  /**
   * @regression   12.18.0 — an `accept` the client sends without the server's signed state must not confirm anything.
   * @seen-failing Treat a missing state as confirmed in readConfirmation() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-modern-confirmation-without-state` in tests/regression-mutations.json.
   */
  it('does not run on an answer without the signed state', async () => {
    const { call, close } = await manual(member.token);
    try {
      const forged = await call({ arguments: { id: 'n-8' }, inputResponses: ACCEPT, name: 'e2e_delete_note' });
      expect(forged.resultType).toBe('input_required');
      const tampered = await call({
        arguments: { id: 'n-8' },
        inputResponses: ACCEPT,
        name: 'e2e_delete_note',
        requestState: 'v1.e30.AAAA',
      });
      expect(tampered.resultType ?? (tampered.isError ? 'error' : 'run')).not.toBe('run');
      expect(executed).not.toContain('delete:n-8');
    } finally {
      await close();
    }
  });

  it('serves result types and MCP Apps as on the 2025 path', async () => {
    const { client, close } = await connect(member.token);
    try {
      const { tools } = await client.listTools();
      expect(tools.find((tool) => tool.name === 'e2e_chart')).toMatchObject({
        _meta: { ui: { resourceUri: 'ui://e2e-modern-chart/app.html' } },
      });
      const result: any = await client.callTool({ arguments: {}, name: 'e2e_chart' });
      expect(result.content).toEqual([{ text: JSON.stringify({ total: 3 }), type: 'text' }, IMAGE]);
      expect(result.structuredContent).toEqual({ total: 3 });
      const read: any = await client.readResource({ uri: 'ui://e2e-modern-chart/app.html' });
      expect(read.contents[0]).toMatchObject({ mimeType: 'text/html;profile=mcp-app', text: '<p>chart</p>' });
    } finally {
      await close();
    }
  });

  it("serves a project's own @Tool() methods, guarded by their @Roles()", async () => {
    const { client, close } = await connect(member.token);
    try {
      const ping: any = await client.callTool({ arguments: {}, name: 'project_ping' });
      expect(ping.isError).toBeFalsy();
      expect(executed).toContain('project:ping');
      const admin: any = await client
        .callTool({ arguments: {}, name: 'project_admin' })
        .catch((error: unknown) => ({ error }));
      expect(admin.error ?? admin.isError).toBeTruthy();
      expect(executed).not.toContain('project:admin');
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 — the Server Card is public: it must name the endpoint from the configured base URL, never from
   *   the request's Host header, which the caller controls and a shared cache would keep for everyone.
   * @seen-failing Build the card's URL from the Host header in serverCardEndpointUrl() in
   *   src/core/modules/ai/core-ai-mcp.controller.ts — registered as mutation `mcp-server-card-url-from-host` in
   *   tests/regression-mutations.json.
   */
  it('serves a public Server Card under both routes, named from the configured base URL', async () => {
    for (const route of ['/mcp', '/ai/mcp']) {
      const response = await fetch(`${baseUrl}${route}/server-card`, { headers: { host: 'attacker.example' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/mcp-server-card+json');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      const card: any = await response.json();
      expect(card).toMatchObject({
        $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
        name: expect.stringMatching(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/),
      });
      expect(card.remotes[0].url).toBe(
        `${(ConfigService.get<string>('baseUrl') || 'http://localhost:3000').replace(/\/+$/, '')}${route}`,
      );
      expect(card.remotes[0].url).not.toContain('attacker.example');
      expect(card.remotes[0].supportedProtocolVersions[0]).toBe('2026-07-28');
      expect(JSON.stringify(card)).not.toMatch(/e2e_read_notes|tools/);

      const etag = response.headers.get('etag')!;
      const revalidated = await fetch(`${baseUrl}${route}/server-card`, { headers: { 'if-none-match': etag } });
      expect(revalidated.status).toBe(304);
    }
  });

  it('offers no HTTP+SSE transport unless ai.mcp.sse is on', async () => {
    const stream = await fetch(`${baseUrl}/mcp/sse`, { headers: { authorization: `Bearer ${member.token}` } });
    expect(stream.status).toBe(404);
  });

  /**
   * @regression   12.18.0 (pre-release security review) — a project @Tool() with `scopes` ran for any signed-in user on
   *   the framework endpoint: its credentials carry no OAuth scopes, and the SDK's scope check passes a request without
   *   a verified token.
   * @seen-failing Keep scoped primitives in filter() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts —
   *   registered as mutation `mcp-modern-scoped-primitive-served` in tests/regression-mutations.json.
   */
  it('does not serve a project tool that declares scopes', async () => {
    const { client, close } = await connect(member.token);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).not.toContain('project_scoped');
      const call: any = await client
        .callTool({ arguments: {}, name: 'project_scoped' })
        .catch((error: unknown) => ({ error }));
      expect(call.error ?? call.isError).toBeTruthy();
      expect(executed).not.toContain('project:scoped');
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 (publish-gate security review) — the framework's McpModule finds every @Tool() of the
   *   application; one without @Roles(), written for stdio or a separately authenticated endpoint, would be open to
   *   every signed-in MCP user.
   * @seen-failing Serve project primitives without roles in filter() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-modern-unguarded-primitive-served` in tests/regression-mutations.json.
   */
  it('does not serve a project tool without @Roles()', async () => {
    const { client, close } = await connect(member.token);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).not.toContain('project_unguarded');
      const call: any = await client
        .callTool({ arguments: {}, name: 'project_unguarded' })
        .catch((error: unknown) => ({ error }));
      expect(call.error ?? call.isError).toBeTruthy();
      expect(executed).not.toContain('project:unguarded');
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 (publish-gate test review) — a signed confirmation must confirm the tool it was asked for only:
   *   replayed against another destructive tool with the same arguments, it would run that tool unconfirmed.
   * @seen-failing Drop the tool check in readConfirmation() in src/core/modules/ai/services/core-ai-mcp-modern.service.ts
   *   — registered as mutation `mcp-modern-confirmation-ignores-tool` in tests/regression-mutations.json.
   */
  it('does not let a confirmation for one tool run another', async () => {
    const { call, close } = await manual(member.token);
    try {
      const asked = await call({ arguments: { id: 'n-9' }, name: 'e2e_delete_note' });
      expect(asked.resultType).toBe('input_required');
      const transplanted = await call({
        arguments: { id: 'n-9' },
        inputResponses: ACCEPT,
        name: 'e2e_archive_note',
        requestState: asked.requestState,
      });
      expect(transplanted.resultType).toBe('input_required');
      expect(executed).not.toContain('archive:n-9');
    } finally {
      await close();
    }
  });

  it('refuses a destructive tool when the client cannot be asked', async () => {
    const { client, close } = await connect(member.token);
    try {
      const result: any = await client.callTool({ arguments: { id: 'n-3' }, name: 'e2e_delete_note' });
      expect(result.isError).toBe(true);
      expect(executed).not.toContain('delete:n-3');
    } finally {
      await close();
    }
  });
});
