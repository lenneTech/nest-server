/**
 * E2E: MCP result types and MCP Apps over the real transport (12.17.0, `ai.mcp.resultTypes`).
 *
 * The unit suite (tests/unit/ai-mcp-result-types.spec.ts) checks what the service answers; this one checks that the
 * MCP server announces and serves it: the App's URI on `tools/list`, `resources/list` / `resources/read` for a user who
 * may use the tool, an attached image in `tools/call` — and a refused read for a user who may not.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CoreBetterAuthModule, RoleEnum, TestHelper } from '../src';
import envConfig from '../src/config.env';
import { ConfigService } from '../src/core/common/services/config.service';
import { withMcpContent } from '../src/core/modules/ai/helpers/ai-mcp-result.helper';
import { AiTool } from '../src/core/modules/ai/tools/ai-tool.base';
import { AiToolRegistry } from '../src/core/modules/ai/tools/ai-tool.registry';
import {
  apiTokenIamConfig,
  ApiTokenTestUser,
  bootApiTokenIamApp,
  signUpAndSignIn,
} from './helpers/api-token-e2e.helpers';
import { type IamTestDb, openIamTestDb } from './helpers/iam-test-db';

const IMAGE = { data: 'iVBORw0KGgo=', mimeType: 'image/png', type: 'image' };

@Injectable()
class ChartTool extends AiTool {
  readonly description = 'A chart of the numbers.';
  readonly name = 'e2e_chart';
  readonly parameters = { properties: {}, type: 'object' };
  readonly roles = [RoleEnum.S_USER];
  readonly ui = { html: () => '<!doctype html><title>chart</title><p>chart</p>', uri: 'ui://e2e-chart/app.html' };

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    return withMcpContent({ total: 3 }, [IMAGE as any]);
  }
}

@Injectable()
class AdminChartTool extends AiTool {
  readonly description = 'The admin chart.';
  readonly name = 'e2e_admin_chart';
  readonly parameters = { properties: {}, type: 'object' };
  readonly roles = [RoleEnum.ADMIN];
  readonly ui = { html: () => '<p>admin</p>', uri: 'ui://e2e-admin-chart/app.html' };

  // oxlint-disable-next-line no-useless-constructor -- Nest reads the injected registry from this class's parameter types
  constructor(registry: AiToolRegistry) {
    super(registry);
  }

  async execute() {
    return { ok: true };
  }
}

@Module({ providers: [ChartTool, AdminChartTool] })
class ChartToolsModule {}

describe('MCP result types and Apps over the transport (e2e)', () => {
  let app: NestExpressApplication;
  let helper: TestHelper;
  let iamDb: IamTestDb;
  let previousConfig: any;
  let member: ApiTokenTestUser;

  beforeAll(async () => {
    previousConfig = ConfigService.configFastButReadOnly;
    const config = apiTokenIamConfig('mcp-result-types', {
      ai: { ...(envConfig as any).ai, mcp: { resultTypes: ['ui', 'image'] } },
    });
    app = await bootApiTokenIamApp(config, { imports: [ChartToolsModule] });
    helper = new TestHelper(app);
    iamDb = await openIamTestDb(config.mongoose.uri, { users: 'mongodb' });
    member = await signUpAndSignIn(helper, iamDb, 'mcp-result-member');
  });

  afterAll(async () => {
    await app?.close();
    await iamDb?.close();
    CoreBetterAuthModule.reset();
    if (previousConfig) {
      ConfigService.setConfig(previousConfig, { reInit: true, warn: false });
    }
  });

  it('announces the App on tools/list and serves it to a user who may use the tool', async () => {
    const session = await helper.mcpSession({ token: member.token });
    try {
      const tools = await session.listTools();
      expect(tools.find((tool) => tool.name === 'e2e_chart')).toMatchObject({
        _meta: { 'ui/resourceUri': 'ui://e2e-chart/app.html', ui: { resourceUri: 'ui://e2e-chart/app.html' } },
      });

      const listed: any = await session.request('resources/list', {});
      expect(listed?.result?.resources).toEqual([
        { mimeType: 'text/html;profile=mcp-app', name: 'e2e_chart', uri: 'ui://e2e-chart/app.html' },
      ]);

      const read: any = await session.request('resources/read', { uri: 'ui://e2e-chart/app.html' });
      expect(read?.result?.contents?.[0]).toMatchObject({
        mimeType: 'text/html;profile=mcp-app',
        text: '<!doctype html><title>chart</title><p>chart</p>',
      });

      // The admin's App is answered like one that does not exist
      const refused: any = await session.request(
        'resources/read',
        { uri: 'ui://e2e-admin-chart/app.html' },
        { logError: false },
      );
      expect(refused?.error).toBeDefined();
      expect(refused?.result).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it('sends the attached image next to the JSON text', async () => {
    const session = await helper.mcpSession({ token: member.token });
    try {
      const result: any = await session.callTool('e2e_chart');
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ text: JSON.stringify({ total: 3 }), type: 'text' }, IMAGE]);
    } finally {
      await session.close();
    }
  });
});
