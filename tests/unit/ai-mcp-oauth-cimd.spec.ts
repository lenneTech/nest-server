/**
 * OAuth Client ID Metadata Documents (CIMD, 12.18.0) in the MCP OAuth authorization server.
 *
 * A client uses the URL of a JSON document as its `client_id`; the authorization server fetches the document instead
 * of looking up a registration. The URL is chosen by whoever starts an authorization, so the fetch is an SSRF surface
 * and the document is untrusted input: it must name itself (`client_id` === URL), describe a public client and list
 * usable redirect URIs, and the fetch must stay inside the outbound guard, follow no redirect and read a bounded body.
 *
 * Asserted over HTTP on the router `mountAiMcpOAuth()` mounts, against a local server that serves the documents: the
 * SDK's authorize and token handlers decide with the client the provider's store returns, which a test against the
 * resolver alone cannot see. The cache is asserted on the resolver, with its clock injected.
 */
import express from 'express';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ConfigService } from '../../src/core/common/services/config.service';
import {
  MCP_CLIENT_METADATA_MAX_BYTES,
  McpClientMetadataDocumentResolver,
} from '../../src/core/modules/ai/helpers/ai-mcp-client-metadata.helper';
import { mountAiMcpOAuth } from '../../src/core/modules/ai/helpers/ai-mcp-oauth.helper';
import { setBetterAuthTokenService } from '../../src/core/modules/better-auth/core-better-auth.registry';
import {
  type AiMcpOAuthClient,
  CoreAiMcpOAuthService,
} from '../../src/core/modules/ai/services/core-ai-mcp-oauth.service';
import { createMcpOAuthMemoryConnection } from '../helpers/mcp-oauth-memory-connection';

const REDIRECT_URI = 'https://app.example.com/callback';
const CODE_VERIFIER = 'mcp-oauth-cimd-code-verifier-0123456789abcdefghijklmn';
const CODE_CHALLENGE = createHash('sha256').update(CODE_VERIFIER).digest('base64url');
const USER = { email: 'ada@example.com', id: 'user-ada', name: 'Ada', roles: [] };

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** The server the client documents live on: one handler per path, every request counted */
const routes = new Map<string, Handler>();
const hits = new Map<string, number>();
let documentServer: Server;
let origin = '';

const urlOf = (path: string) => `${origin}${path}`;
const hitsOf = (path: string) => hits.get(path) ?? 0;

/** A well-formed document for the client id `urlOf(path)` */
function documentFor(path: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: urlOf(path),
    client_name: 'Test <Client>',
    grant_types: ['authorization_code', 'refresh_token'],
    redirect_uris: [REDIRECT_URI],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    ...overrides,
  };
}

/** Serves `body` as JSON at `path` */
function serveJson(path: string, body: unknown, headers: Record<string, string> = {}): void {
  routes.set(path, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  });
}

/** A path no other test uses */
let pathCounter = 0;
const freshPath = (name: string) => `/clients/${name}-${++pathCounter}`;

function useConfig(
  overrides: { env?: string; mcp?: Record<string, unknown>; security?: Record<string, unknown> } = {},
) {
  ConfigService.setConfig(
    {
      ai: { mcp: { oauth: true, oauthSecret: 'unit-mcp-oauth-cimd-secret-32-characters', ...overrides.mcp } },
      baseUrl: 'https://api.example.com',
      env: overrides.env ?? 'e2e',
      ...(overrides.security ? { security: overrides.security } : {}),
    } as any,
    { reInit: true, warn: false },
  );
}

/** Mounts the OAuth router on a real express app; `user` stands in for whoever is signed in */
async function mountOAuth(options: { service?: CoreAiMcpOAuthService; user?: unknown } = {}) {
  const connection = createMcpOAuthMemoryConnection();
  const svc = options.service ?? new CoreAiMcpOAuthService(connection as any);
  const server = express();
  if (options.user) {
    server.use((req: any, _res, next) => {
      req.user = options.user;
      next();
    });
  }
  await mountAiMcpOAuth({ get: () => svc, use: (...args: any[]) => server.use(...args) });
  const params = (clientId: string, redirectUri = REDIRECT_URI) => ({
    client_id: clientId,
    code_challenge: CODE_CHALLENGE,
    code_challenge_method: 'S256',
    redirect_uri: redirectUri,
    response_type: 'code',
    state: 'state-1',
  });
  return { connection, params, server };
}

/** `/authorize` for `clientId` must be refused as an unknown client: 400, nowhere redirected */
async function expectUnknownClient(server: express.Express, query: Record<string, string>): Promise<void> {
  const response = await request(server).get('/authorize').query(query);
  expect(response.status).toBe(400);
  expect(response.headers.location).toBeUndefined();
  expect(response.body.error).toBe('invalid_client');
}

/** The hidden fields of the consent form, as the browser submits them */
function formOf(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [, name, value] of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[name] = value
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }
  return fields;
}

beforeAll(async () => {
  documentServer = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    hits.set(path, hitsOf(path) + 1);
    const handler = routes.get(path);
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => documentServer.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(documentServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  documentServer.closeAllConnections();
  await new Promise<void>((resolve) => documentServer.close(() => resolve()));
});

describe('MCP OAuth — Client ID Metadata Documents through /authorize and /token', () => {
  beforeEach(() => useConfig());

  it('advertises client_id_metadata_document_supported while on, and not with clientMetadataDocuments: false', async () => {
    const on = await request((await mountOAuth()).server).get('/.well-known/oauth-authorization-server');
    expect(on.status).toBe(200);
    expect(on.body.client_id_metadata_document_supported).toBe(true);
    expect(on.body.token_endpoint_auth_methods_supported).toContain('none');
    expect(on.body.authorization_response_iss_parameter_supported).toBe(true);
    // Dynamic client registration stays available
    expect(on.body.registration_endpoint).toBe('https://api.example.com/register');

    for (const off of [false, 'false']) {
      useConfig({ mcp: { clientMetadataDocuments: off } });
      const metadata = await request((await mountOAuth()).server).get('/.well-known/oauth-authorization-server');
      expect(metadata.body.client_id_metadata_document_supported).toBeUndefined();
      expect(metadata.body.authorization_response_iss_parameter_supported).toBe(true);
    }
  });

  it('takes a valid document through consent and token exchange, fetches it once and never stores the client', async () => {
    const path = freshPath('valid');
    serveJson(path, documentFor(path), { 'cache-control': 'max-age=600' });
    const clientId = urlOf(path);
    const { connection, params, server } = await mountOAuth({ user: USER });

    // The consent page names the client and the domain that publishes it, escaped
    const page = await request(server).get('/authorize').query(params(clientId));
    expect(page.status).toBe(200);
    expect(page.text).toContain(`<strong>Test &lt;Client&gt; from 127.0.0.1:${new URL(origin).port}</strong>`);
    expect(page.text).toContain('app.example.com');

    const approved = await request(server)
      .post('/authorize')
      .type('form')
      .send({ ...formOf(page.text), lt_mcp_consent: 'approve' });
    expect(approved.status).toBe(302);
    const location = new URL(approved.headers.location);
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    const code = location.searchParams.get('code');
    expect(code).toBeTruthy();
    expect(location.searchParams.get('state')).toBe('state-1');

    const token = await request(server).post('/token').type('form').send({
      client_id: clientId,
      code,
      code_verifier: CODE_VERIFIER,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
    });
    expect(token.status).toBe(200);
    expect(token.body.access_token).toBeTruthy();
    expect(token.body.refresh_token).toBeTruthy();

    // GET /authorize, POST /authorize and /token resolved the client: one fetch, cached since
    expect(hitsOf(path)).toBe(1);
    // A metadata document client is fetched, never registered: nothing for pruneAbandonedClients() to see
    expect((connection.db.collection('aiMcpOAuthClients') as any).docs).toHaveLength(0);
  });

  it('shows the sign-in view for a valid document when nobody is signed in, naming the domain there too', async () => {
    const path = freshPath('sign-in');
    serveJson(path, documentFor(path));
    // Better-Auth active, nobody signed in: the sign-in view with its intro
    setBetterAuthTokenService({ extractTokenFromRequest: () => ({}) } as any);
    try {
      const { params, server } = await mountOAuth();
      const page = await request(server)
        .get('/authorize')
        .query(params(urlOf(path)));
      expect(page.status).toBe(200);
      expect(page.headers.location).toBeUndefined();
      expect(page.text).toContain(`Test &lt;Client&gt; from 127.0.0.1:${new URL(origin).port}</strong>`);
    } finally {
      setBetterAuthTokenService(null);
    }
  });

  it('refuses a redirect_uri the document does not list with 400, redirecting nowhere', async () => {
    const path = freshPath('foreign-redirect');
    serveJson(path, documentFor(path));
    const { params, server } = await mountOAuth({ user: USER });
    const response = await request(server)
      .get('/authorize')
      .query(params(urlOf(path), 'https://phish.example.net/landing'));
    expect(response.status).toBe(400);
    expect(response.headers.location).toBeUndefined();
    expect(response.body.error).toBe('invalid_request');
  });

  /**
   * @regression   12.18.0 — a metadata document is accepted only for the URL it names: any domain can serve a document
   *   claiming another client's id, so without the comparison a document on an attacker's server could speak for a
   *   client id it does not live at.
   * @seen-failing Drop the client_id comparison in validateMcpClientMetadataDocument()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-client-id-unchecked` in tests/regression-mutations.json.
   */
  it('refuses a document whose client_id is not the URL it was fetched from', async () => {
    const path = freshPath('mismatch');
    serveJson(path, documentFor(path, { client_id: urlOf('/clients/somebody-else') }));
    const { params, server } = await mountOAuth({ user: USER });
    await expectUnknownClient(server, params(urlOf(path)));
    expect(hitsOf(path)).toBe(1);
  });

  /**
   * @regression   12.18.0 — a document's redirect_uris decide where an authorization code goes, so each must be an
   *   absolute https URL (or http to a loopback host, RFC 8252); a plain-http or non-web redirect URI would hand the
   *   code to whoever sits on the path or to a script.
   * @seen-failing Drop the redirect URI check in validateMcpClientMetadataDocument()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-redirect-uris-unchecked` in tests/regression-mutations.json.
   */
  it('refuses a document listing a redirect URI that is not https or loopback http', async () => {
    const { params, server } = await mountOAuth({ user: USER });
    for (const redirect of [
      'http://attacker.example/callback',
      'javascript:alert(1)',
      'https://app.example.com/cb#x',
    ]) {
      const path = freshPath('bad-redirect');
      serveJson(path, documentFor(path, { redirect_uris: [redirect] }));
      await expectUnknownClient(server, params(urlOf(path), redirect));
    }
    const empty = freshPath('no-redirect');
    serveJson(empty, documentFor(empty, { redirect_uris: [] }));
    await expectUnknownClient(server, params(urlOf(empty)));
    // A loopback redirect URI of a native client is fine
    const loopback = freshPath('loopback-redirect');
    serveJson(loopback, documentFor(loopback, { redirect_uris: ['http://127.0.0.1:33418/callback'] }));
    const page = await request(server)
      .get('/authorize')
      .query(params(urlOf(loopback), 'http://127.0.0.1:33418/callback'));
    expect(page.status).toBe(200);
  });

  /**
   * @regression   12.18.0 — a metadata document is public, so it can only describe a public client: a document asking
   *   for a secret-based token endpoint authentication, or carrying a secret, is refused rather than silently treated
   *   as public.
   * @seen-failing Drop the token_endpoint_auth_method check in validateMcpClientMetadataDocument()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-secret-auth-accepted` in tests/regression-mutations.json.
   */
  it('refuses a document asking for secret-based client authentication or carrying a secret', async () => {
    const { params, server } = await mountOAuth({ user: USER });
    for (const overrides of [
      { token_endpoint_auth_method: 'client_secret_post' },
      { token_endpoint_auth_method: 'client_secret_basic' },
      { client_secret: 'published-for-everyone' },
    ]) {
      const path = freshPath('secret');
      serveJson(path, documentFor(path, overrides));
      await expectUnknownClient(server, params(urlOf(path)));
    }
  });

  /**
   * @regression   12.18.0 — the document's URL is chosen by whoever starts an authorization, so its body is read with a
   *   limit that does not trust Content-Length: a chunked answer without one must be cut off at 5 KiB like a declared
   *   one, or one request makes the server buffer whatever the other side sends.
   * @seen-failing Drop the running byte count check in readCapped()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-size-uncapped` in tests/regression-mutations.json.
   */
  it('refuses a document larger than 5 KiB, declared or streamed without Content-Length', async () => {
    const { params, server } = await mountOAuth({ user: USER });
    const padding = 'x'.repeat(MCP_CLIENT_METADATA_MAX_BYTES + 100);

    const declared = freshPath('oversize-declared');
    serveJson(declared, documentFor(declared, { padding }));
    await expectUnknownClient(server, params(urlOf(declared)));

    const chunked = freshPath('oversize-chunked');
    routes.set(chunked, (_req, res) => {
      const body = JSON.stringify(documentFor(chunked, { padding }));
      res.writeHead(200, { 'content-type': 'application/json' });
      // write() before end(): Node sends it chunked, without Content-Length
      res.write(body.slice(0, 2000));
      res.write(body.slice(2000));
      res.end();
    });
    await expectUnknownClient(server, params(urlOf(chunked)));
    expect(hitsOf(chunked)).toBe(1);
  });

  /**
   * @regression   12.18.0 — a redirect is not followed: the document must live at the client id itself. Following one
   *   let an open redirect on a well-known domain lend that domain's name to a document on any other server, which
   *   only has to repeat the original URL as client_id.
   * @seen-failing Fetch with `redirect: 'follow'` in fetchDocument()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-redirect-followed` in tests/regression-mutations.json.
   */
  it('does not follow a redirect to the document', async () => {
    const path = freshPath('redirecting');
    const target = freshPath('redirect-target');
    routes.set(path, (_req, res) => {
      res.writeHead(302, { location: target });
      res.end();
    });
    // The target repeats the ORIGINAL URL as client_id: only the redirect rule stops it
    serveJson(target, documentFor(path));
    const { params, server } = await mountOAuth({ user: USER });
    await expectUnknownClient(server, params(urlOf(path)));
    expect(hitsOf(path)).toBe(1);
    expect(hitsOf(target)).toBe(0);
  });

  /**
   * @regression   12.18.0 — the document is fetched from a URL the requester chose, so the fetch goes through the
   *   outbound guard: on a deployed stage a client id pointing at the internal network (the database, the cloud
   *   metadata service) is refused before anything is sent.
   * @seen-failing Fetch with the global fetch() instead of outboundFetch() in fetchDocument()
   *   (src/core/modules/ai/helpers/ai-mcp-client-metadata.helper.ts) — registered as mutation
   *   `mcp-cimd-plain-fetch` in tests/regression-mutations.json.
   */
  it('refuses an internal target when the outbound guard forbids private targets', async () => {
    useConfig({ security: { allowPrivateOutboundTargets: false } });
    const path = freshPath('private');
    serveJson(path, documentFor(path));
    const { params, server } = await mountOAuth({ user: USER });
    await expectUnknownClient(server, params(urlOf(path)));
    expect(hitsOf(path)).toBe(0);
  });

  it('refuses an http client id outside local / ci / e2e without fetching it', async () => {
    useConfig({ env: 'production' });
    const path = freshPath('http-deployed');
    serveJson(path, documentFor(path));
    const { params, server } = await mountOAuth({ user: USER });
    await expectUnknownClient(server, params(urlOf(path)));
    expect(hitsOf(path)).toBe(0);
  });

  it('refuses a non-canonical client id, a non-JSON answer, an error status and broken JSON', async () => {
    const { params, server } = await mountOAuth({ user: USER });
    // Dot segments: the URL a parser writes differs from the one presented
    const dotted = freshPath('dotted');
    serveJson(dotted, documentFor(dotted));
    await expectUnknownClient(server, params(`${origin}/clients/x/..${dotted.slice('/clients'.length)}`));
    expect(hitsOf(dotted)).toBe(0);

    const html = freshPath('html');
    routes.set(html, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(JSON.stringify(documentFor(html)));
    });
    await expectUnknownClient(server, params(urlOf(html)));

    await expectUnknownClient(server, params(urlOf(freshPath('missing'))));

    const broken = freshPath('broken');
    routes.set(broken, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"client_id":');
    });
    await expectUnknownClient(server, params(urlOf(broken)));
  });

  it('treats a URL client id as an unknown client with clientMetadataDocuments: false, without fetching', async () => {
    useConfig({ mcp: { clientMetadataDocuments: false } });
    const path = freshPath('off');
    serveJson(path, documentFor(path));
    const { params, server } = await mountOAuth({ user: USER });
    await expectUnknownClient(server, params(urlOf(path)));
    expect(hitsOf(path)).toBe(0);
  });

  it('lets a project decide through an overridden resolveClientMetadataDocument()', async () => {
    const allowed = freshPath('allowed');
    const other = freshPath('not-allowed');
    serveJson(allowed, documentFor(allowed));
    serveJson(other, documentFor(other));
    class OnlyKnownClients extends CoreAiMcpOAuthService {
      protected override async resolveClientMetadataDocument(clientId: string): Promise<AiMcpOAuthClient | undefined> {
        return clientId === urlOf(allowed) ? super.resolveClientMetadataDocument(clientId) : undefined;
      }
    }
    const service = new OnlyKnownClients(createMcpOAuthMemoryConnection() as any);
    const { params, server } = await mountOAuth({ service, user: USER });
    expect(
      (
        await request(server)
          .get('/authorize')
          .query(params(urlOf(allowed)))
      ).status,
    ).toBe(200);
    await expectUnknownClient(server, params(urlOf(other)));
    expect(hitsOf(other)).toBe(0);
  });
});

describe('MCP OAuth — Client ID Metadata Document cache', () => {
  let now = 1_000_000;
  const clock = () => now;

  beforeEach(() => {
    useConfig();
    now = 1_000_000;
  });

  it('keeps a document as long as its max-age says, and fetches it again afterwards', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ now: clock });
    const path = freshPath('max-age');
    serveJson(path, documentFor(path), { 'cache-control': 'public, max-age=600' });
    expect((await resolver.resolve(urlOf(path)))?.client_id).toBe(urlOf(path));
    now += 400_000; // past the 300 s default, inside max-age
    expect(await resolver.resolve(urlOf(path))).toBeDefined();
    expect(hitsOf(path)).toBe(1);
    now += 201_000;
    expect(await resolver.resolve(urlOf(path))).toBeDefined();
    expect(hitsOf(path)).toBe(2);
  });

  it('holds max-age to [60 s, 24 h] and uses 300 s without it', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ now: clock });
    const short = freshPath('short');
    const long = freshPath('long');
    const none = freshPath('none');
    const noStore = freshPath('no-store');
    serveJson(short, documentFor(short), { 'cache-control': 'max-age=5' });
    serveJson(long, documentFor(long), { 'cache-control': 'max-age=9999999' });
    serveJson(none, documentFor(none));
    serveJson(noStore, documentFor(noStore), { 'cache-control': 'no-store' });
    for (const path of [short, long, none, noStore]) {
      await resolver.resolve(urlOf(path));
    }
    now += 30_000;
    for (const path of [short, long, none, noStore]) {
      await resolver.resolve(urlOf(path));
    }
    expect([short, long, none, noStore].map(hitsOf)).toEqual([1, 1, 1, 1]);
    now += 31_000; // 61 s: the 60 s minimum has passed
    for (const path of [short, long, none, noStore]) {
      await resolver.resolve(urlOf(path));
    }
    expect([short, long, none, noStore].map(hitsOf)).toEqual([2, 1, 1, 2]);
    now += 240_000; // 301 s after the first fetch of `none`
    await resolver.resolve(urlOf(none));
    expect(hitsOf(none)).toBe(2);
    now += 24 * 60 * 60 * 1000;
    await resolver.resolve(urlOf(long));
    expect(hitsOf(long)).toBe(2);
  });

  it('remembers a refusal for 60 s, so one bad client id cannot make the server fetch on every request', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ now: clock });
    const path = freshPath('failing');
    for (let i = 0; i < 5; i++) {
      expect(await resolver.resolve(urlOf(path))).toBeUndefined();
    }
    expect(hitsOf(path)).toBe(1);
    now += 59_000;
    await resolver.resolve(urlOf(path));
    expect(hitsOf(path)).toBe(1);
    now += 2_000;
    serveJson(path, documentFor(path));
    expect(await resolver.resolve(urlOf(path))).toBeDefined();
    expect(hitsOf(path)).toBe(2);
  });

  it('shares one fetch between concurrent resolutions and hands out copies', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ now: clock });
    const path = freshPath('concurrent');
    serveJson(path, documentFor(path));
    const clients = await Promise.all(Array.from({ length: 5 }, () => resolver.resolve(urlOf(path))));
    expect(hitsOf(path)).toBe(1);
    clients[0]!.redirect_uris.push('https://evil.example/cb');
    expect((await resolver.resolve(urlOf(path)))!.redirect_uris).toEqual([REDIRECT_URI]);
  });

  it('holds at most maxEntries client ids, dropping the oldest', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ maxEntries: 2, now: clock });
    const [a, b, c] = [freshPath('a'), freshPath('b'), freshPath('c')];
    for (const path of [a, b, c]) {
      serveJson(path, documentFor(path));
      await resolver.resolve(urlOf(path));
    }
    await resolver.resolve(urlOf(c));
    await resolver.resolve(urlOf(b));
    expect([a, b, c].map(hitsOf)).toEqual([1, 1, 1]);
    await resolver.resolve(urlOf(a));
    expect(hitsOf(a)).toBe(2);
  });

  it('gives up on a server that does not answer', async () => {
    const resolver = new McpClientMetadataDocumentResolver({ now: clock, timeoutMs: 200 });
    const path = freshPath('silent');
    routes.set(path, () => undefined);
    const started = Date.now();
    expect(await resolver.resolve(urlOf(path))).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
