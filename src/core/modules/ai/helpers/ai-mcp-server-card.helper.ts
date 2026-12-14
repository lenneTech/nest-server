import { createHash } from 'node:crypto';

/**
 * The MCP Server Card (12.18.0, SEP-2127, extension `ext-server-card` v1): public metadata a client or registry reads
 * before it connects — identity, the endpoint URL, the protocol versions. No primitives, no capabilities, nothing a
 * user or a session decides: those stay with the live `server/discover` and `tools/list`.
 */

/** The `$schema` every v1 Server Card names. */
export const MCP_SERVER_CARD_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';

/** The media type of a Server Card. */
export const MCP_SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';

/** `ai.mcp.serverCard`: what the card says about the server; `false` serves no card. */
export interface IAiMcpServerCardConfig {
  /** 1–100 characters. Default: a sentence naming the endpoint. */
  description?: string;
  /** Default `true` while `ai.mcp` is on; `false` answers the card's route with 404. */
  enabled?: boolean;
  /** Reverse-DNS `namespace/name`. Default: the base URL's host reversed, then `/mcp` (`com.example.api/mcp`). */
  name?: string;
  /** Source repository (`{ url, source }`), for transparency. */
  repository?: { id?: string; source: string; subfolder?: string; url: string };
  /** Display name, 1–100 characters. */
  title?: string;
  /** Version of the server. Default: the project's `package.json` version. */
  version?: string;
  /** Homepage or documentation. */
  websiteUrl?: string;
}

/** What {@link buildMcpServerCard} needs besides the configuration. */
export interface McpServerCardInput {
  /** The endpoint's public URL, or `undefined` when no base URL is configured (the card then names no remote). */
  endpointUrl?: string;
  /** The project's version, used when the configuration names none. */
  projectVersion?: string;
  /** The protocol versions the endpoint answers, newest first. */
  protocolVersions: string[];
}

const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/;

/** Whether `ai.mcp.serverCard` serves a card: unless `false` or `{ enabled: false }`. */
export function isMcpServerCardEnabled(config: unknown): boolean {
  if (config === false) {
    return false;
  }
  return !(config && typeof config === 'object' && (config as IAiMcpServerCardConfig).enabled === false);
}

/**
 * Builds the card. Values outside the schema's bounds are replaced by the defaults (a configured name that is not
 * `namespace/name`, a description over 100 characters) rather than served: a client validating the card would
 * otherwise reject the whole document.
 */
export function buildMcpServerCard(config: unknown, input: McpServerCardInput): Record<string, unknown> {
  const card = (config && typeof config === 'object' ? config : {}) as IAiMcpServerCardConfig;
  const text = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : undefined;
  const host = (() => {
    try {
      return input.endpointUrl ? new URL(input.endpointUrl).hostname : undefined;
    } catch {
      return undefined;
    }
  })();
  const derivedName = `${host ? host.split('.').reverse().join('.') : 'local'}/mcp`;
  const name = typeof card.name === 'string' && NAME_PATTERN.test(card.name) ? card.name : derivedName;
  const version = text(card.version, 255) ?? text(input.projectVersion, 255) ?? '1.0.0';
  const title = text(card.title, 100);
  const description = text(card.description, 100) ?? `MCP server${title ? ` of ${title}` : ''}`.slice(0, 100);
  return {
    $schema: MCP_SERVER_CARD_SCHEMA,
    name,
    version,
    description,
    ...(title ? { title } : {}),
    ...(typeof card.websiteUrl === 'string' && /^https?:\/\//.test(card.websiteUrl)
      ? { websiteUrl: card.websiteUrl }
      : {}),
    ...(card.repository && typeof card.repository.url === 'string' && typeof card.repository.source === 'string'
      ? { repository: card.repository }
      : {}),
    ...(input.endpointUrl
      ? {
          remotes: [
            {
              supportedProtocolVersions: input.protocolVersions,
              type: 'streamable-http',
              url: input.endpointUrl,
            },
          ],
        }
      : {}),
  };
}

/** A weak ETag of the card, so a client revalidates with `If-None-Match` instead of reading it again. */
export function mcpServerCardEtag(card: Record<string, unknown>): string {
  return `W/"${createHash('sha256').update(JSON.stringify(card)).digest('base64url').slice(0, 27)}"`;
}
