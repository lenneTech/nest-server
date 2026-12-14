import { describe, expect, it } from 'vitest';

import { RoleEnum } from '../../src/core/common/enums/role.enum';
import type { IAiTool } from '../../src/core/modules/ai/interfaces/ai-tool.interface';
import { CoreAiMcpService } from '../../src/core/modules/ai/services/core-ai-mcp.service';
import { AiToolRegistry } from '../../src/core/modules/ai/tools/ai-tool.registry';

/**
 * Every MCP tool carries a `title` and annotations (11.48.2).
 *
 * `tools/list` listed name, description and schema only. Claude's connector directory flags every tool without a
 * title and a readOnlyHint or destructiveHint, and on this line MCP runs a tool without the server's confirmation gate,
 * so `destructiveHint` is what lets a client ask before a destructive tool.
 */

const user = { id: 'user-1', roles: [] };

function tool(
  name: string,
  flags: Partial<Pick<IAiTool, 'destructive' | 'idempotent' | 'mutating' | 'openWorld' | 'readOnly' | 'title'>> = {},
): IAiTool {
  return {
    description: `tool ${name}`,
    execute: async () => ({ success: true }),
    name,
    parameters: { properties: {}, type: 'object' },
    roles: [RoleEnum.S_USER],
    ...flags,
  };
}

function listed(...tools: IAiTool[]) {
  const registry = new AiToolRegistry();
  tools.forEach((t) => registry.register(t));
  return Object.fromEntries(new CoreAiMcpService(registry).mcpListTools(user as any).map((t) => [t.name, t]));
}

describe('MCP tool annotations', () => {
  /**
   * @regression   11.48.2 — tools/list carried no title and no annotations, so no client could tell a destructive tool
   *   from one that only reads, and Claude's connector directory flagged every tool.
   * @seen-failing Leave the title out of mcpToolAnnotations() in
   *   src/core/modules/ai/helpers/ai-mcp-tool-annotations.helper.ts — registered as mutation
   *   `ai-mcp-tool-annotations-without-title`; let `readOnly` win over a write flag in isReadOnlyTool() — mutation
   *   `ai-mcp-read-only-beats-write-flag`; advertise every unflagged tool as read-only — mutation
   *   `ai-mcp-unflagged-tool-read-only`.
   */
  it('gives every tool a title and declares read-only only where nothing says the tool writes', () => {
    const byName = listed(
      tool('read_record'),
      tool('update_record', { mutating: true }),
      tool('delete_record', { destructive: true }),
      tool('list_records', { openWorld: false, readOnly: true }),
      tool('sync_records', { idempotent: true, mutating: true, readOnly: true }),
      tool('purgeRecords', { destructive: true, title: '  Purge every record  ' }),
    );

    expect(byName.read_record.annotations).toEqual({ readOnlyHint: false, title: 'Read record' });
    expect(byName.update_record.annotations).toEqual({ destructiveHint: false, readOnlyHint: false, title: 'Update record' });
    expect(byName.delete_record.annotations).toEqual({ destructiveHint: true, readOnlyHint: false, title: 'Delete record' });
    expect(byName.list_records.annotations).toEqual({ openWorldHint: false, readOnlyHint: true, title: 'List records' });
    // readOnly next to mutating: the write flag wins, a client must not run it unasked
    expect(byName.sync_records.annotations).toEqual({
      destructiveHint: false,
      idempotentHint: true,
      readOnlyHint: false,
      title: 'Sync records',
    });
    expect(byName.purgeRecords.annotations).toEqual({ destructiveHint: true, readOnlyHint: false, title: 'Purge every record' });
    for (const descriptor of Object.values(byName)) {
      expect(descriptor.title, `${descriptor.name} carries a top-level title`).toBe(descriptor.annotations.title);
    }
  });
});
