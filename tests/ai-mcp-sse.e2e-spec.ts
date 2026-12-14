/**
 * E2E: the opt-in HTTP+SSE transport of MCP revision 2024-11-05 (12.18.0, `ai.mcp.sse`).
 *
 * Old clients open `GET <endpoint>/sse` and post to the URL its first event names. Both routes pass the endpoint's
 * authentication, and a session answers only the user who opened it.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, TestHelper } from '../src';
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

@Injectable()
class EchoTool extends AiTool {
  readonly description = 'Echoes.';
  readonly name = 'e2e_sse_echo';
  readonly parameters = { properties: { text: { type: 'string' } }, type: 'object' };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute(args: Record<string, any>) {
    return { echo: args.text ?? '' };
  }
}

@Injectable()
class SseAdminTool extends AiTool {
  readonly description = 'Admins only.';
  readonly name = 'e2e_sse_admin';
  readonly parameters = { properties: {}, type: 'object' };
  readonly roles = [RoleEnum.ADMIN];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    return { ok: true };
  }
}

@Module({ providers: [EchoTool, SseAdminTool] })
class SseToolsModule {}

describe('MCP HTTP+SSE transport, opt-in (e2e)', () => {
  let app: NestExpressApplication;
  let helper: TestHelper;
  let iamDb: IamTestDb;
  let previousConfig: any;
  let member: ApiTokenTestUser;
  let other: ApiTokenTestUser;
  let baseUrl: string;

  async function connect(token: string): Promise<{ client: Client; transport: SSEClientTransport }> {
    const authorization = `Bearer ${token}`;
    const transport = new SSEClientTransport(new URL(`${baseUrl}/mcp/sse`), {
      eventSourceInit: {
        fetch: (url: string | URL, init?: RequestInit) =>
          fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization } }),
      },
      requestInit: { headers: { authorization } },
    } as any);
    const client = new Client({ name: 'e2e-2024', version: '1.0.0' });
    await client.connect(transport);
    return { client, transport };
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-sse', { ai: { ...(envConfig as any).ai, mcp: { sse: true } } });
    app = await bootApiTokenIamApp(config, { imports: [SseToolsModule] });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-sse-member');
    other = await signUpAndSignIn(helper, iamDb, 'mcp-sse-other');
  });

  afterAll(async () => {
    const server = app?.getHttpServer();
    if (server?.listening) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await app?.close();
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('serves an old client over HTTP+SSE with the role filter of the other paths', async () => {
    const { client } = await connect(member.token);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      expect(names).toContain('e2e_sse_echo');
      expect(names).not.toContain('e2e_sse_admin');
      const result: any = await client.callTool({ arguments: { text: 'hi' }, name: 'e2e_sse_echo' });
      expect(result.content[0].text).toBe(JSON.stringify({ echo: 'hi' }));
    } finally {
      await client.close();
    }
  });

  it('refuses the stream without credentials', async () => {
    const response = await fetch(`${baseUrl}/mcp/sse`);
    expect(response.status).toBe(401);
  });

  /**
   * @regression   12.18.0 — an HTTP+SSE session id travels in the message URL; a message from another user naming it
   *   must not reach that session (it would run tools as the session's user and read the answer off its stream).
   * @seen-failing Drop the owner check in handleSseMessage() in src/core/modules/ai/core-ai-mcp.controller.ts —
   *   registered as mutation `mcp-sse-session-owner-unchecked` in tests/regression-mutations.json.
   */
  it("refuses a message to another user's session", async () => {
    const { client, transport } = await connect(member.token);
    try {
      const sessionId = (transport as any)._endpoint?.searchParams?.get('sessionId');
      expect(sessionId).toBeTruthy();
      const foreign = await fetch(`${baseUrl}/mcp/messages?sessionId=${encodeURIComponent(sessionId)}`, {
        body: JSON.stringify({ id: 9, jsonrpc: '2.0', method: 'tools/list', params: {} }),
        headers: { authorization: `Bearer ${other.token}`, 'content-type': 'application/json' },
        method: 'POST',
      });
      expect(foreign.status).toBe(404);
    } finally {
      await client.close();
    }
  });
});
