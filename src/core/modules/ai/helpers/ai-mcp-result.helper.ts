import { Logger } from '@nestjs/common';

import { ConfigService } from '../../../common/services/config.service.js';

/**
 * What an MCP tool result may carry beyond its JSON text (12.17.0, `ai.mcp.resultTypes`). The JSON text of the
 * sanitized result is always sent; each further kind is opt-in, so a server answers exactly as before unless a project
 * asks for more.
 */
export type AiMcpResultType = 'image' | 'resource' | 'structuredContent' | 'ui';

const RESULT_TYPES: readonly AiMcpResultType[] = ['image', 'resource', 'structuredContent', 'ui'];

/** Unknown `ai.mcp.resultTypes` entries already reported, so a typo is named once per process, not per call */
const reportedUnknownResultTypes = new Set<string>();

/** The MIME type of an MCP App's HTML resource (MCP Apps extension, `io.modelcontextprotocol/ui`) */
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** The MCP Apps extension identifier, announced in the server capabilities' `extensions` (12.17.2) */
export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';

/** An image a tool attaches to its MCP result */
export interface IAiMcpImageContent {
  /** base64 */
  data: string;
  mimeType: string;
  type: 'image';
}

/** A resource a tool attaches to its MCP result: embedded (text or base64 blob) or as a link */
export type AiMcpResourceContent =
  | { resource: { blob?: string; mimeType?: string; text?: string; uri: string }; type: 'resource' }
  | { description?: string; mimeType?: string; name: string; type: 'resource_link'; uri: string };

export type AiMcpExtraContent = AiMcpResourceContent | IAiMcpImageContent;

/** Non-enumerable marker on a tool result: the content it carries for MCP beyond its JSON text */
const MCP_EXTRA_CONTENT = Symbol.for('lt.nest-server.ai-mcp-extra-content');

/**
 * Attaches images or resources to a tool result for MCP clients (12.17.0). The result itself stays what the chat loop
 * and the JSON text of the MCP answer carry; the attachments travel only to MCP, and only the kinds
 * `ai.mcp.resultTypes` allows (`image`, `resource` — the latter for embedded resources and links alike).
 *
 * ```typescript
 * async execute(args) {
 *   const report = await this.reportService.summary(args.id);
 *   return withMcpContent(report, [{ data: chart.toString('base64'), mimeType: 'image/png', type: 'image' }]);
 * }
 * ```
 *
 * The attachments are NOT run through `sanitizeToolResultForModel()` — they are bytes or text the tool chose to send.
 * Attach only what the user may see. A result that is no object is wrapped as `{ result }`.
 */
export function withMcpContent<T>(result: T, content: AiMcpExtraContent[]): T | { result: T } {
  const carrier: T | { result: T } = result !== null && typeof result === 'object' ? result : { result };
  Object.defineProperty(carrier as object, MCP_EXTRA_CONTENT, { configurable: true, value: [...content] });
  return carrier;
}

/** The content {@link withMcpContent} attached to a tool result, if any */
export function mcpExtraContentOf(result: unknown): AiMcpExtraContent[] {
  const extra =
    result !== null && typeof result === 'object' ? (result as Record<symbol, unknown>)[MCP_EXTRA_CONTENT] : undefined;
  return Array.isArray(extra) ? (extra as AiMcpExtraContent[]) : [];
}

/**
 * The result types `ai.mcp.resultTypes` allows: a list or a comma-separated string (`NSC__AI__MCP__RESULT_TYPES`). Unset
 * or empty: none beyond the JSON text. An unknown entry is ignored and named once in a warning — a typo (`'images'`)
 * would otherwise leave the kind switched off without a hint.
 */
export function allowedMcpResultTypes(): Set<AiMcpResultType> {
  const mcp = ConfigService.get<{ resultTypes?: unknown } | boolean>('ai.mcp');
  const raw = mcp && typeof mcp === 'object' ? mcp.resultTypes : undefined;
  const entries = typeof raw === 'string' ? raw.split(',') : Array.isArray(raw) ? raw : [];
  const allowed = new Set<AiMcpResultType>();
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry.trim() : '';
    if ((RESULT_TYPES as readonly string[]).includes(name)) {
      allowed.add(name as AiMcpResultType);
    } else if (name || typeof entry !== 'string') {
      const label = name || JSON.stringify(entry) || String(entry);
      if (!reportedUnknownResultTypes.has(label)) {
        reportedUnknownResultTypes.add(label);
        new Logger('CoreAiMcpService').warn(
          `ai.mcp.resultTypes: ignoring unknown entry ${JSON.stringify(label)} — known are ${RESULT_TYPES.join(', ')}`,
        );
      }
    }
  }
  return allowed;
}

/** Whether an attachment is well-formed and of a kind `allowed` lets through */
export function isAllowedMcpContent(item: unknown, allowed: Set<AiMcpResultType>): item is AiMcpExtraContent {
  if (!item || typeof item !== 'object') {
    return false;
  }
  const content = item as Record<string, unknown>;
  if (content.type === 'image') {
    return (
      allowed.has('image') &&
      typeof content.data === 'string' &&
      typeof content.mimeType === 'string' &&
      content.mimeType.startsWith('image/')
    );
  }
  if (content.type === 'resource') {
    const resource = content.resource as Record<string, unknown> | null | undefined;
    return (
      allowed.has('resource') &&
      !!resource &&
      typeof resource.uri === 'string' &&
      (typeof resource.text === 'string' || typeof resource.blob === 'string')
    );
  }
  if (content.type === 'resource_link') {
    return allowed.has('resource') && typeof content.uri === 'string' && typeof content.name === 'string';
  }
  return false;
}
