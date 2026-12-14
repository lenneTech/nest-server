/**
 * The route(s) of the framework's MCP endpoint (12.18.0): `ai.mcp.path`, default `mcp` — the convention of the MCP
 * specification's examples, Claude's connector documentation and `@nestjs/mcp` — and `ai/mcp`, the route every
 * version before 12.18.0 served, as an alias that answers identically. No redirect: a client that does not follow a
 * redirected POST would break, and an OAuth token is bound to the URL it was issued for, so both URLs stay resources
 * of their own that the same token reaches.
 *
 * Imports nothing: read by `CoreAiModule.forRoot()` before any provider exists.
 */

/** The route every version before 12.18.0 served, kept as an alias. */
export const AI_MCP_LEGACY_PATH = 'ai/mcp';

/** The default of `ai.mcp.path`. */
export const AI_MCP_DEFAULT_PATH = 'mcp';

/**
 * The controller routes for an `ai.mcp.path` value: the configured route first (the one OAuth metadata describes
 * first), then `ai/mcp` unless it is the same. Unset or blank means `mcp`. Anything that is not a route of letters,
 * digits, `-`, `_`, `.`, `~` and `/` stops the boot: a typo must not move the endpoint somewhere nobody expects.
 */
export function resolveAiMcpPaths(configured: unknown): string[] {
  let primary = AI_MCP_DEFAULT_PATH;
  if (configured !== undefined && configured !== null && !(typeof configured === 'string' && !configured.trim())) {
    const trimmed = typeof configured === 'string' ? configured.trim().replace(/^\/+|\/+$/g, '') : '';
    if (!trimmed || !/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(trimmed)) {
      throw new Error(
        `ai.mcp.path must be a route such as "mcp" or "api/mcp" (letters, digits, "-", "_", ".", "~" and "/"); got ${JSON.stringify(configured)}`,
      );
    }
    primary = trimmed;
  }
  return primary === AI_MCP_LEGACY_PATH ? [primary] : [primary, AI_MCP_LEGACY_PATH];
}
