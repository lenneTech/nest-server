import { Logger } from '@nestjs/common';

import { isLocalEnv } from '../../../common/helpers/cookies.helper.js';
import { outboundFetch } from '../../../common/helpers/outbound-url.helper.js';
import { ConfigService } from '../../../common/services/config.service.js';

/**
 * OAuth Client ID Metadata Documents (CIMD, draft-ietf-oauth-client-id-metadata-document; MCP 2025-11-25+, preferred
 * over Dynamic Client Registration) for the MCP OAuth authorization server (12.18.0).
 *
 * A client uses an HTTPS URL as its `client_id`; that URL serves a JSON document with the client's metadata, whose
 * `client_id` equals the URL exactly. The authorization server fetches and checks it instead of looking up a
 * registration. What a client may do is therefore decided by whoever controls the URL's domain — which is why the
 * consent page names that domain next to the client's self-chosen name.
 *
 * The URL is chosen by whoever starts an authorization, so the fetch is the SSRF surface of this feature:
 * {@link outboundFetch} (internal targets refused on deployed stages, checked again per connection), no redirect
 * followed, a timeout, and a read limit that does not trust `Content-Length`. Results — refusals too — are cached, so
 * one client id costs at most one request per cache lifetime.
 */

/** The most bytes a document may have; a longer one is refused while it is read. */
export const MCP_CLIENT_METADATA_MAX_BYTES = 5 * 1024;

/** How long a fetch may take, connection and body together. */
export const MCP_CLIENT_METADATA_TIMEOUT_MS = 5000;

/** Cache lifetime of a document without `Cache-Control: max-age`, in seconds. */
export const MCP_CLIENT_METADATA_DEFAULT_TTL_SECONDS = 300;

/** Lower and upper bound of a document's cache lifetime, in seconds — whatever `max-age` says. */
export const MCP_CLIENT_METADATA_MIN_TTL_SECONDS = 60;
export const MCP_CLIENT_METADATA_MAX_TTL_SECONDS = 24 * 60 * 60;

/** How long a refused or unreachable document is remembered, in seconds. */
export const MCP_CLIENT_METADATA_FAILURE_TTL_SECONDS = 60;

/** How many client ids the cache holds; the oldest entry goes first. */
export const MCP_CLIENT_METADATA_MAX_ENTRIES = 500;

/** Longest client id and redirect URI accepted. */
const MAX_URL_LENGTH = 2048;

/** Longest `client_name` accepted. */
const MAX_CLIENT_NAME_LENGTH = 200;

/** Most redirect URIs a document may list. */
const MAX_REDIRECT_URIS = 20;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A client described by its metadata document, in the shape the MCP SDK's clients store returns. */
export interface IMcpClientMetadataClient {
  client_id: string;
  client_name?: string;
  grant_types: string[];
  redirect_uris: string[];
  response_types: string[];
  token_endpoint_auth_method: 'none';
}

/** Knobs of {@link McpClientMetadataDocumentResolver}; the defaults are the constants above. */
export interface IMcpClientMetadataResolverOptions {
  /** Most cached client ids */
  maxEntries?: number;
  /** Clock in milliseconds, for the cache */
  now?: () => number;
  /** Timeout of one fetch in milliseconds */
  timeoutMs?: number;
}

const logger = new Logger('McpClientMetadataDocument');

/**
 * Whether a client id is meant as a Client ID Metadata Document: an `https://` or `http://` URL. Registered clients
 * get a UUID (the SDK's `/register`), so the two never overlap. Whether such an id is then accepted is decided by
 * {@link McpClientMetadataDocumentResolver.resolve}.
 */
export function looksLikeMcpClientMetadataUrl(clientId: unknown): clientId is string {
  return typeof clientId === 'string' && /^https?:\/\//i.test(clientId);
}

/**
 * Why `clientId` cannot name a metadata document, or `undefined` when it can: `https:` with a path, in the canonical
 * form a URL parser writes (no dot segments, no stray encoding), without fragment or credentials. `http:` only to a
 * loopback host in `local` / `ci` / `e2e`, for tests and local development.
 */
export function mcpClientMetadataUrlRefusal(clientId: string): string | undefined {
  if (clientId.length > MAX_URL_LENGTH) {
    return 'longer than 2048 characters';
  }
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'not a URL';
  }
  if (url.protocol === 'http:') {
    if (!LOOPBACK_HOSTS.has(url.hostname) || !isLocalEnv(ConfigService.get<string>('env') ?? process.env.NODE_ENV)) {
      return 'not https (http only to a loopback host in local / ci / e2e)';
    }
  } else if (url.protocol !== 'https:') {
    return 'not https';
  }
  if (url.username || url.password) {
    return 'carries credentials';
  }
  if (clientId.includes('#')) {
    return 'carries a fragment';
  }
  if (url.pathname === '/') {
    return 'has no path';
  }
  if (url.href !== clientId) {
    return 'not in canonical form (dot segments, encoding or case)';
  }
  return undefined;
}

/**
 * Checks a fetched document against the client id it was fetched for. Returns the client, or the reason it is refused.
 * Refused: anything but an object; a `client_id` other than the URL (string comparison); no, too many or unusable
 * `redirect_uris` (each an absolute `https` URL, or `http` to a loopback host, without fragment); a
 * `token_endpoint_auth_method` other than `none`; a `client_secret` or `client_secret_expires_at` (a document is
 * public, a secret in it is none); `grant_types` without `authorization_code`, `response_types` without `code`; an
 * over-long `client_name`.
 */
export function validateMcpClientMetadataDocument(
  clientId: string,
  document: unknown,
): { client: IMcpClientMetadataClient } | { reason: string } {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { reason: 'not a JSON object' };
  }
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== clientId) {
    return { reason: 'its client_id is not the URL it was fetched from' };
  }
  const redirectUris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [];
  if (!redirectUris.length || redirectUris.length > MAX_REDIRECT_URIS || !redirectUris.every(isAllowedRedirectUri)) {
    return { reason: `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} https (or loopback http) URLs` };
  }
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') {
    return { reason: 'token_endpoint_auth_method must be none (a public client)' };
  }
  if ('client_secret' in doc || 'client_secret_expires_at' in doc) {
    return { reason: 'a public document carries no client_secret' };
  }
  const grantTypes = stringList(doc.grant_types);
  if (doc.grant_types !== undefined && !grantTypes?.includes('authorization_code')) {
    return { reason: 'grant_types must be a list including authorization_code' };
  }
  const responseTypes = stringList(doc.response_types);
  if (doc.response_types !== undefined && !responseTypes?.includes('code')) {
    return { reason: 'response_types must be a list including code' };
  }
  if (
    doc.client_name !== undefined &&
    (typeof doc.client_name !== 'string' || doc.client_name.length > MAX_CLIENT_NAME_LENGTH)
  ) {
    return { reason: `client_name must be a string of at most ${MAX_CLIENT_NAME_LENGTH} characters` };
  }
  return {
    client: {
      client_id: clientId,
      ...(typeof doc.client_name === 'string' && doc.client_name.trim() ? { client_name: doc.client_name } : {}),
      grant_types: grantTypes ?? ['authorization_code', 'refresh_token'],
      redirect_uris: [...(redirectUris as string[])],
      response_types: responseTypes ?? ['code'],
      token_endpoint_auth_method: 'none',
    },
  };
}

/**
 * Fetches, checks and caches Client ID Metadata Documents. One instance per `CoreAiMcpOAuthService`.
 *
 * Cache: per client id, as long as the document's `Cache-Control: max-age` says, held to
 * [{@link MCP_CLIENT_METADATA_MIN_TTL_SECONDS}, {@link MCP_CLIENT_METADATA_MAX_TTL_SECONDS}]
 * ({@link MCP_CLIENT_METADATA_DEFAULT_TTL_SECONDS} without it); a refusal for
 * {@link MCP_CLIENT_METADATA_FAILURE_TTL_SECONDS}; at most {@link MCP_CLIENT_METADATA_MAX_ENTRIES} entries, the oldest
 * dropped first. Concurrent resolutions of one client id share one fetch.
 */
export class McpClientMetadataDocumentResolver {
  protected readonly cache = new Map<string, { client?: IMcpClientMetadataClient; expiresAt: number }>();
  protected readonly pending = new Map<string, Promise<IMcpClientMetadataClient | undefined>>();
  protected readonly maxEntries: number;
  protected readonly now: () => number;
  protected readonly timeoutMs: number;

  constructor(options: IMcpClientMetadataResolverOptions = {}) {
    this.maxEntries = positiveOr(options.maxEntries, MCP_CLIENT_METADATA_MAX_ENTRIES);
    this.now = options.now ?? Date.now;
    this.timeoutMs = positiveOr(options.timeoutMs, MCP_CLIENT_METADATA_TIMEOUT_MS);
  }

  /** The client `clientId` describes, or `undefined` when it names no usable document. Never throws. */
  async resolve(clientId: string): Promise<IMcpClientMetadataClient | undefined> {
    const refusal = mcpClientMetadataUrlRefusal(clientId);
    if (refusal) {
      // Nothing fetched, nothing cached: refusing costs as little as a cache lookup
      logger.debug(`Client id refused as metadata document URL: ${refusal}`);
      return undefined;
    }
    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > this.now()) {
      return copyClient(cached.client);
    }
    let pending = this.pending.get(clientId);
    if (!pending) {
      pending = this.fetchAndCache(clientId).finally(() => this.pending.delete(clientId));
      this.pending.set(clientId, pending);
    }
    return copyClient(await pending);
  }

  /** Forgets every cached document. */
  clear(): void {
    this.cache.clear();
  }

  protected async fetchAndCache(clientId: string): Promise<IMcpClientMetadataClient | undefined> {
    let client: IMcpClientMetadataClient | undefined;
    let ttlSeconds = MCP_CLIENT_METADATA_FAILURE_TTL_SECONDS;
    try {
      const fetched = await this.fetchDocument(clientId);
      const result = validateMcpClientMetadataDocument(clientId, fetched.document);
      if ('reason' in result) {
        throw new Error(result.reason);
      }
      client = result.client;
      ttlSeconds = cacheSeconds(fetched.cacheControl);
    } catch (error) {
      logger.warn(`Client ID Metadata Document ${clientId} refused: ${(error as Error)?.message ?? error}`);
    }
    this.remember(clientId, client, ttlSeconds);
    return client;
  }

  /** Fetches the document: guarded, no redirect followed, bounded in time and size, JSON only. */
  protected async fetchDocument(clientId: string): Promise<{ cacheControl: null | string; document: unknown }> {
    const response = await outboundFetch(clientId, {
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`answered ${response.status}, expected 200 (redirects are not followed)`);
    }
    const mediaType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json' && !/^application\/[^/]+\+json$/.test(mediaType)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`content type ${mediaType || 'missing'}, expected application/json`);
    }
    const text = await readCapped(response.body, response.headers.get('content-length'));
    return { cacheControl: response.headers.get('cache-control'), document: JSON.parse(text) };
  }

  protected remember(clientId: string, client: IMcpClientMetadataClient | undefined, ttlSeconds: number): void {
    this.cache.delete(clientId);
    while (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.cache.delete(oldest);
    }
    this.cache.set(clientId, { client, expiresAt: this.now() + ttlSeconds * 1000 });
  }
}

/** The body of an {@link outboundFetch} response: undici's own stream type, not the global one */
type FetchBody = Awaited<ReturnType<typeof outboundFetch>>['body'];

/**
 * The body as UTF-8 text, refused once it exceeds {@link MCP_CLIENT_METADATA_MAX_BYTES}: up front when the declared
 * length says so, and while reading whatever it says — a missing or wrong `Content-Length` changes nothing.
 */
async function readCapped(body: FetchBody | undefined, contentLength: null | string): Promise<string> {
  const declared = Number(contentLength);
  if (contentLength !== null && Number.isFinite(declared) && declared > MCP_CLIENT_METADATA_MAX_BYTES) {
    await body?.cancel().catch(() => undefined);
    throw new Error(`larger than ${MCP_CLIENT_METADATA_MAX_BYTES} bytes`);
  }
  if (!body) {
    return '';
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > MCP_CLIENT_METADATA_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`larger than ${MCP_CLIENT_METADATA_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

/** The cache lifetime `Cache-Control` asks for, held to the bounds; `no-store` / `no-cache` count as the minimum. */
function cacheSeconds(cacheControl: null | string): number {
  const directives = (cacheControl ?? '').toLowerCase();
  const maxAge = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?=,|$)/.exec(directives);
  const requested = /(?:^|,)\s*no-(?:store|cache)\s*(?=,|$)/.test(directives)
    ? 0
    : maxAge
      ? Number(maxAge[1])
      : MCP_CLIENT_METADATA_DEFAULT_TTL_SECONDS;
  return Math.min(MCP_CLIENT_METADATA_MAX_TTL_SECONDS, Math.max(MCP_CLIENT_METADATA_MIN_TTL_SECONDS, requested));
}

/** A redirect URI a document may list: absolute `https`, or `http` to a loopback host (RFC 8252), no fragment. */
function isAllowedRedirectUri(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || value.includes('#')) {
    return false;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

/** A list of strings, or `undefined` for anything else. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? [...value] : undefined;
}

function positiveOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** A copy the caller may change without touching the cache. */
function copyClient(client: IMcpClientMetadataClient | undefined): IMcpClientMetadataClient | undefined {
  return client
    ? {
        ...client,
        grant_types: [...client.grant_types],
        redirect_uris: [...client.redirect_uris],
        response_types: [...client.response_types],
      }
    : undefined;
}
