/**
 * Unit Tests: what an MCP tool result may carry beyond its JSON text is opt-in (12.17.0, `ai.mcp.resultTypes`).
 *
 * The default stays JSON text only, exactly as before. A project can allow images, resources, `structuredContent` and
 * MCP Apps (`ui`) one by one; an attachment of a kind not allowed, or not well-formed, is left out, and an App is served
 * only to a user who may use its tool.
 *
 * @regression   12.17.0 — a tool's attachments must pass the allow-list; passed through unchecked, a server configured
 *   for JSON only would send whatever a tool attached.
 * @seen-failing Make isAllowedMcpContent() ignore `allowed` in src/core/modules/ai/helpers/ai-mcp-result.helper.ts
 *   (images) — registered as mutation `mcp-result-types-not-enforced` in tests/regression-mutations.json; serve an App
 *   whatever the user's rights in CoreAiMcpService.mcpReadResource() — mutation `mcp-app-served-to-anyone`.
 */
import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RoleEnum } from '../../src/core/common/enums/role.enum';
import { ConfigService } from '../../src/core/common/services/config.service';
import {
  allowedMcpResultTypes,
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION_ID,
  withMcpContent,
} from '../../src/core/modules/ai/helpers/ai-mcp-result.helper';
import { CoreAiMcpService } from '../../src/core/modules/ai/services/core-ai-mcp.service';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

const IMAGE = { data: 'iVBORw0KGgo=', mimeType: 'image/png', type: 'image' as const };
const RESOURCE = {
  resource: { mimeType: 'text/csv', text: 'a,b', uri: 'file:///report.csv' },
  type: 'resource' as const,
};
const LINK = { name: 'report.pdf', type: 'resource_link' as const, uri: 'https://api.example.com/files/1' };
const user = { id: 'u1', roles: [] as string[] };
const admin = { id: 'u2', roles: [RoleEnum.ADMIN] };

function useResultTypes(resultTypes?: unknown): void {
  ConfigService.setConfig({ ai: { mcp: { resultTypes } } } as any, { reInit: true, warn: false });
}

function service() {
  const registry = new AiToolRegistry();
  registry.register({
    description: 'A report with a chart',
    execute: async () =>
      withMcpContent({ password: 'secret', total: 3 }, [
        IMAGE,
        RESOURCE,
        LINK,
        { data: 'x', mimeType: 'text/plain', type: 'image' } as any,
      ]),
    name: 'report',
    parameters: { properties: {}, type: 'object' },
    roles: [RoleEnum.S_USER],
    ui: { html: () => '<!doctype html><p>chart</p>', uri: 'ui://report/app.html' },
  } as any);
  registry.register({
    description: 'Admin dashboard',
    execute: async () => ({ ok: true }),
    name: 'admin_dashboard',
    parameters: { properties: {}, type: 'object' },
    roles: [RoleEnum.ADMIN],
    ui: { html: () => '<p>admin</p>', uri: 'ui://admin/app.html' },
  } as any);
  return new CoreAiMcpService(registry);
}

describe('ai.mcp.resultTypes', () => {
  afterEach(() => ConfigService.setConfig({} as any, { reInit: true, warn: false }));

  it('sends the JSON text only by default, as before', async () => {
    useResultTypes(undefined);
    const mcp = service();
    const result = await mcp.mcpCallTool(user, 'report', {});
    expect(result.content).toEqual([{ text: JSON.stringify({ total: 3 }), type: 'text' }]);
    expect(result.structuredContent).toBeUndefined();
    expect(mcp.mcpListTools(user).find((tool) => tool.name === 'report')?.['_meta']).toBeUndefined();
    expect(mcp.mcpListResources(user)).toEqual([]);
    expect(await mcp.mcpReadResource(user, 'ui://report/app.html')).toBeUndefined();
  });

  it('ignores an unknown entry and names it once, so a typo does not switch a kind off unnoticed', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      useResultTypes(['image', 'images-typo-for-test', 42]);
      expect([...allowedMcpResultTypes()]).toEqual(['image']);
      expect([...allowedMcpResultTypes()]).toEqual(['image']);
      const lines = warn.mock.calls.map(([message]) => String(message));
      expect(lines.filter((line) => line.includes('"images-typo-for-test"'))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('"42"'))).toHaveLength(1);

      useResultTypes('image, ,ui,');
      expect([...allowedMcpResultTypes()]).toEqual(['image', 'ui']);
      expect(warn.mock.calls).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('lets through exactly the allowed, well-formed attachments', async () => {
    useResultTypes(['image']);
    expect((await service().mcpCallTool(user, 'report', {})).content.slice(1)).toEqual([IMAGE]);

    useResultTypes('resource');
    expect((await service().mcpCallTool(user, 'report', {})).content.slice(1)).toEqual([RESOURCE, LINK]);
  });

  it('sends the sanitized result as structuredContent, never a secret field', async () => {
    useResultTypes(['structuredContent']);
    const result = await service().mcpCallTool(user, 'report', {});
    expect(result.structuredContent).toEqual({ total: 3 });
  });

  it('serves an MCP App only to a user who may use its tool', async () => {
    useResultTypes('ui, image');
    const mcp = service();
    expect(mcp.mcpListTools(user).find((tool) => tool.name === 'report')?.['_meta']).toEqual({
      'ui/resourceUri': 'ui://report/app.html',
      ui: { resourceUri: 'ui://report/app.html' },
    });
    expect(mcp.mcpListResources(user)).toEqual([
      { mimeType: MCP_APP_MIME_TYPE, name: 'report', uri: 'ui://report/app.html' },
    ]);
    expect(await mcp.mcpReadResource(user, 'ui://report/app.html')).toEqual({
      contents: [{ mimeType: MCP_APP_MIME_TYPE, text: '<!doctype html><p>chart</p>', uri: 'ui://report/app.html' }],
    });
    // The admin's App: answered like one that does not exist
    expect(await mcp.mcpReadResource(user, 'ui://admin/app.html')).toBeUndefined();
    expect(await mcp.mcpReadResource(admin, 'ui://admin/app.html')).toBeDefined();
  });

  /**
   * @regression   12.17.2 — MCP Apps were served without announcing the extension: MCP clients detect them through
   *   `extensions["io.modelcontextprotocol/ui"]` in the server capabilities (since 2026-07-28 part of the protocol,
   *   read from the `initialize` result before it).
   * @seen-failing Drop `extensions` from the capabilities in createServer() in
   *   src/core/modules/ai/services/core-ai-mcp.service.ts — registered as mutation `mcp-apps-extension-not-announced`
   *   in tests/regression-mutations.json.
   */
  it('announces the resources capability and the MCP Apps extension only with Apps allowed', async () => {
    useResultTypes(undefined);
    const plain = await service().createServer(user);
    const plainCapabilities = plain.getCapabilities?.() ?? (plain as any)['_capabilities'];
    expect(plainCapabilities).not.toHaveProperty('resources');
    expect(plainCapabilities).not.toHaveProperty('extensions');

    useResultTypes(['ui']);
    const withApps = await service().createServer(user);
    const capabilities = withApps.getCapabilities?.() ?? (withApps as any)['_capabilities'];
    expect(capabilities).toHaveProperty('resources');
    expect(capabilities.extensions).toEqual({ [MCP_APPS_EXTENSION_ID]: {} });
  });
});
