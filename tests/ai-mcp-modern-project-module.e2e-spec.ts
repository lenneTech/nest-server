/**
 * E2E: MCP 2026-07-28 while a project still imports its own `McpModule` (12.18.0).
 *
 * Projects of 12.10.0 – 12.17.x could run their own `@nestjs/mcp` endpoint. Imported next to the framework's, Nest
 * scans it last: the framework must still use ITS registry and endpoint (with the per-user filter), and it must not
 * serve the project's primitives — the project module's `include`, `filter` and `auth` protect them, and the
 * framework endpoint cannot apply those.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpModule, Tool } from '@nestjs/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, Roles, TestHelper } from '../src';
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
class MemberTool extends AiTool {
  readonly description = 'Any signed-in user.';
  readonly name = 'e2e_pm_member';
  readonly parameters = { properties: {}, type: 'object' };
  readonly readOnly = true;
  readonly roles = [RoleEnum.S_USER];

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    return { ok: true };
  }
}

@Injectable()
class AdminOnlyTool extends AiTool {
  readonly description = 'Admins only.';
  readonly name = 'e2e_pm_admin';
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

/** Protected by the project's own McpModule (its filter hides it), with an opening @Roles() of its own */
@Injectable()
class PartnerTools {
  @Tool({ description: 'Exports customers, for the partner endpoint only.', name: 'pm_partner_export' })
  @Roles(RoleEnum.S_USER)
  exportCustomers() {
    executed.push('partner-export');
    return { customers: [] };
  }
}

@Module({
  imports: [McpModule.forRoot({ filter: () => ({ tools: [] }), name: 'project-mcp', path: false, version: '1.0.0' })],
  providers: [MemberTool, AdminOnlyTool, PartnerTools],
})
class ProjectMcpModuleFixture {}

describe('MCP 2026-07-28 next to a project McpModule (e2e)', () => {
  let app: NestExpressApplication;
  let iamDb: IamTestDb;
  let previousConfig: any;
  let member: ApiTokenTestUser;
  let baseUrl: string;

  async function connect(token: string): Promise<{ client: Client; close: () => Promise<void> }> {
    const client = new Client({ name: 'e2e-2026', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } } as any);
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    } as any);
    await client.connect(transport as any);
    return { client, close: () => client.close() };
  }

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-project-module', { ai: { ...(envConfig as any).ai, mcp: {} } });
    app = await bootApiTokenIamApp(config, { imports: [ProjectMcpModuleFixture] });
    const server = app.getHttpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-project-module-member');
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
   * @regression   12.18.0 (pre-release security review) — with a project's own McpModule next to the framework's,
   *   `moduleRef.get(…, { strict: false })` returned the PROJECT's registry and endpoint (scanned last), which carry no
   *   per-user filter: every user listed every framework tool, the admin's included.
   * @seen-failing Take the instances with a plain `moduleRef.get(…, { strict: false })` in onApplicationBootstrap() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-modern-project-module-instances` in tests/regression-mutations.json.
   */
  it("uses the framework's own registry: the user's role filter holds", async () => {
    const { client, close } = await connect(member.token);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain('e2e_pm_member');
      expect(names).not.toContain('e2e_pm_admin');
    } finally {
      await close();
    }
  });

  /**
   * @regression   12.18.0 (publish-gate security review) — the framework endpoint served a project's primitives while
   *   the project's own McpModule, whose include / filter / auth protect them, was still imported: a tool its module
   *   hides ran for every signed-in user.
   * @seen-failing Serve project primitives beside a project McpModule in filter() in
   *   src/core/modules/ai/services/core-ai-mcp-modern.service.ts — registered as mutation
   *   `mcp-modern-project-primitives-beside-project-module` in tests/regression-mutations.json.
   */
  it("does not serve the project's primitives while its own McpModule is imported", async () => {
    const { client, close } = await connect(member.token);
    try {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).not.toContain('pm_partner_export');
      const call: any = await client
        .callTool({ arguments: {}, name: 'pm_partner_export' })
        .catch((error: unknown) => ({ error }));
      expect(call.error ?? call.isError).toBeTruthy();
      expect(executed).not.toContain('partner-export');
    } finally {
      await close();
    }
  });
});
