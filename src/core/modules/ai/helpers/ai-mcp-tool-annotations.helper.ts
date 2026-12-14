import type { IAiTool } from '../interfaces/ai-tool.interface.js';

/**
 * The MCP `ToolAnnotations` of a tool (12.17.2). Every tool carries a `title` and a `readOnlyHint`: Claude's connector
 * directory flags a tool without them, and a client reads a missing `readOnlyHint` the same way as `false` anyway.
 */
export interface McpToolAnnotations {
  /** `true`: the tool deletes or overwrites (`IAiTool.destructive`); `false`: it only adds or changes (`mutating`) */
  destructiveHint?: boolean;
  /** Calling it again with the same arguments has no further effect (`IAiTool.idempotent`) */
  idempotentHint?: boolean;
  /** It reaches systems beyond the server's own data (`IAiTool.openWorld`) */
  openWorldHint?: boolean;
  /** It only reads (`IAiTool.readOnly`, and neither `mutating` nor `destructive`) */
  readOnlyHint: boolean;
  /** The human-readable name (`IAiTool.title`, else derived from the name) */
  title: string;
}

type AnnotatedTool = Pick<
  IAiTool,
  'destructive' | 'idempotent' | 'mutating' | 'name' | 'openWorld' | 'readOnly' | 'title'
>;

/**
 * Whether a tool is advertised as read-only: it says so (`readOnly: true`) and declares no write (`mutating`,
 * `destructive`). A client may run a read-only tool without asking, so a contradiction counts as a write.
 */
export function isReadOnlyTool(tool: AnnotatedTool): boolean {
  return tool.readOnly === true && tool.mutating !== true && tool.destructive !== true;
}

/**
 * The title a client shows for a tool: `IAiTool.title`, else the name in words (`find_users`, `find-users` and
 * `findUsers` become "Find users").
 */
export function mcpToolTitle(tool: Pick<IAiTool, 'name' | 'title'>): string {
  if (typeof tool.title === 'string' && tool.title.trim()) {
    return tool.title.trim();
  }
  const words = String(tool.name ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.\s]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : String(tool.name ?? '');
}

/**
 * The MCP annotations of a tool. A tool that is not read-only never claims `destructiveHint: false` unless it declared
 * `mutating`: the MCP default for a writing tool is destructive, and an unflagged tool may write.
 */
export function mcpToolAnnotations(tool: AnnotatedTool): McpToolAnnotations {
  const title = mcpToolTitle(tool);
  const openWorld = typeof tool.openWorld === 'boolean' ? { openWorldHint: tool.openWorld } : {};
  if (isReadOnlyTool(tool)) {
    return { readOnlyHint: true, title, ...openWorld };
  }
  return {
    readOnlyHint: false,
    title,
    ...(tool.destructive === true
      ? { destructiveHint: true }
      : tool.mutating === true
        ? { destructiveHint: false }
        : {}),
    ...(typeof tool.idempotent === 'boolean' ? { idempotentHint: tool.idempotent } : {}),
    ...openWorld,
  };
}
