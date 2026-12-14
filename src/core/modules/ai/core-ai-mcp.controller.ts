import { Controller, Delete, Get, Logger, OnModuleDestroy, Optional, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { Roles } from '../../common/decorators/roles.decorator.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { resolveServerUrls } from '../../common/helpers/cookies.helper.js';
import { withoutTrailingSlashes } from '../../common/helpers/trailing-slash.helper.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import { ConfigService } from '../../common/services/config.service.js';
import { CoreRedisService } from '../../common/services/core-redis.service.js';
import { getTenantContextResolver } from '../../common/services/core-tenant-context.registry.js';
import { CoreBetterAuthModule } from '../better-auth/core-better-auth.module.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { getMountedMcpOAuth } from './helpers/ai-mcp-oauth.registry.js';
import { CoreAiMcpOAuthService } from './services/core-ai-mcp-oauth.service.js';
import { CoreAiMcpService } from './services/core-ai-mcp.service.js';
import { MCP_MODERN_PROTOCOL_VERSION } from './core-ai.constants.js';
import { CoreAiMcpModernService } from './services/core-ai-mcp-modern.service.js';
import {
  buildMcpServerCard,
  isMcpServerCardEnabled,
  MCP_SERVER_CARD_MEDIA_TYPE,
  mcpServerCardEtag,
} from './helpers/ai-mcp-server-card.helper.js';
import { AiToolUser } from './tools/ai-tool.registry.js';
import { toVerifiedAiUser } from './helpers/ai-verified-user.helper.js';

/**
 * MCP Streamable-HTTP endpoint at `/ai/mcp`.
 *
 * Exposes the AI tool registry to external MCP clients. The request must carry a
 * valid Bearer token (or session); the handler resolves the user via
 * {@link CoreAiMcpController.resolveUser} (which reuses `req.user` and falls back to
 * verifying the Bearer token directly). Since 11.36.5 `@Roles(S_EVERYONE)` DOES populate
 * `req.user` — the guard identifies without denying — so the fallback is now a second line
 * of defence rather than the only path. One consequence worth knowing: in a legacy-JWT
 * deployment this endpoint previously answered 401 for everyone, because `req.user` was
 * unset and no other resolution path applied; it now authenticates any holder of a valid
 * legacy access token. That is not an elevation — the server is still built per user with
 * the registry's role filter and the per-owner session binding — but it is a surface that
 * was effectively unreachable before. The MCP session is bound to that user and only their
 * permitted tools are exposed/executed.
 *
 * `@Roles(S_EVERYONE)` lets the request reach the handler (the guard would
 * otherwise reject), and the handler performs the MCP-specific 401 with a
 * `WWW-Authenticate` header as the protocol expects.
 *
 * When `ai.mcp.oauth` is enabled, the handler additionally accepts OAuth 2.1 access
 * tokens (endpoints mounted by `CoreAiMcpOAuthInitializer`); otherwise it authenticates via
 * Bearer/session token. A user resolved here rather than by the guards — the OAuth token always —
 * gets the request scope the guards would have given it (`req.user`, and a tenant from an active
 * membership in the tenant the header names): see {@link CoreAiMcpController.scopeLateResolvedUser}.
 *
 * ## Multi-replica
 *
 * A Streamable-HTTP transport is a live object holding the open response stream — it cannot
 * be serialized, so the session map is inherently process-local and `/ai/mcp` REQUIRES sticky
 * sessions behind a load balancer. When Redis is configured, session ids are additionally
 * registered in a shared registry (replica + owning user), which turns a mis-routed request
 * into an explicit 409 naming the owning replica instead of a misleading "unknown session" 404.
 * Without Redis the behavior is unchanged. `ai.mcp.stateless` removes the requirement altogether:
 * every request then builds its own server and transport, and any replica can answer it.
 *
 * The registry entry records the OWNING USER, and only that user is ever told about the 409.
 * Otherwise the cross-replica path would undo the local one: an authenticated caller probing
 * ids would learn both that a session id is valid and the internal hostname/PID holding it,
 * where the same probe against the local map deliberately answers 404.
 */
/** The tenant the request's MCP OAuth access token is bound to (`ai.mcp.tenantBinding`, 12.17.0) */
const MCP_TOKEN_TENANT = Symbol('mcpTokenTenant');
/** Set when the request may not enter the tenant its connection is bound to, or names another one */
const MCP_TENANT_REFUSED = Symbol('mcpTenantRefused');

/** The request as the tenant binding annotates it: the token's tenant, a refusal, the tenant it resolved */
type McpTenantRequest = Request & {
  [MCP_TENANT_REFUSED]?: boolean;
  [MCP_TOKEN_TENANT]?: string;
  tenantId?: string;
  tenantRole?: string;
};

/**
 * One MCP session: its transport, its owner, and the owner AS OF THE LATEST REQUEST. `user` is
 * refreshed on every request so the server — which reads it through a getter — always acts with the
 * user's current rights rather than those from `initialize`.
 */
interface McpSessionEntry {
  /** `sse`: a session of the HTTP+SSE transport (2024-11-05, `ai.mcp.sse`, 12.18.0); otherwise Streamable HTTP */
  kind?: 'sse';
  lastUsed: number;
  ownerId: string;
  transport: any;
  user: AiToolUser;
}

// The route guard admits everybody because the endpoint authenticates itself (session/JWT bearer, or an
// MCP OAuth token): the bearer requirement is declared for Swagger, which setupSwagger() keeps.
@ApiBearerAuth('bearer')
@ApiTags('AI MCP')
@Controller('ai/mcp')
@Roles(RoleEnum.S_EVERYONE)
export class CoreAiMcpController implements OnModuleDestroy {
  protected readonly logger = new Logger(CoreAiMcpController.name);

  /**
   * Active transports keyed by MCP session id.
   *
   * `ownerId` is load-bearing, not bookkeeping. The transport is built once via
   * `createServer(user)` and stays bound to THAT user's identity and role-filtered tools for its
   * whole life, while the lookup below is driven by a client-supplied `mcp-session-id` header.
   * Authenticating the caller only proves they are *some* user, so without comparing the owner,
   * anyone holding another user's session id drives that user's server — the id travels in a
   * response header, through proxies and client logs.
   */
  private readonly transports = new Map<string, McpSessionEntry>();

  /**
   * Cap on concurrent MCP sessions held by ONE user.
   *
   * The per-user cap is the load-bearing one. A single global cap alone made one authenticated
   * user able to evict everybody else's sessions — each eviction closing a live SSE stream —
   * simply by opening sessions in a loop, because the victim was always the globally oldest.
   */
  private readonly maxSessionsPerUser = 25;

  /** Cap on concurrent MCP sessions across all users (bounded memory). */
  private readonly maxSessions = 500;

  /** Owner id written into the shared registry — identifies THIS replica. */
  protected readonly instanceId = `${hostname()}:${process.pid}`;

  /**
   * TTL of a shared registry entry. The local map is bounded by `maxSessions`, not by time,
   * so this TTL exists only to let a crashed replica's entries expire from Redis. It is
   * refreshed on every request of a session.
   */
  protected readonly sessionTtlSeconds = 3600;

  constructor(
    private readonly mcpService: CoreAiMcpService,
    private readonly oauthService: CoreAiMcpOAuthService,
    @Optional() protected readonly redisService?: CoreRedisService,
    @Optional() protected readonly modernService?: CoreAiMcpModernService,
  ) {}

  @ApiOperation({
    description:
      'Model Context Protocol endpoint (Streamable HTTP) for MCP clients: JSON-RPC 2.0 messages, starting with `initialize`. ' +
      'The response carries the `mcp-session-id` header that later requests send back. Requires a bearer token (session, JWT or MCP OAuth token).',
    summary: 'MCP request',
  })
  @Post()
  async handlePost(@Req() req: Request, @Res() res: Response): Promise<void> {
    const user = await this.resolveScopedUser(req);
    if (!user?.id) {
      this.unauthorized(res, req);
      return;
    }
    if (!(await this.oauthService.checkMcpAccess(user, req))) {
      this.forbidden(res);
      return;
    }
    if ((req as McpTenantRequest)[MCP_TENANT_REFUSED]) {
      this.tenantRefused(res);
      return;
    }

    // MCP 2026-07-28 (12.18.0): everything that is not 2025 traffic goes to @nestjs/mcp — with the user, the tenant
    // and ai.mcp.roles decided above, exactly as for the 2025 path below
    if (this.modernService && (await this.modernService.isModernRequest(req))) {
      await this.modernService.serve(req, res);
      return;
    }

    if (this.statelessEnabled()) {
      await this.handleStatelessPost(req, res, user);
      return;
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    let entry = sessionId ? this.transports.get(sessionId) : undefined;

    // A session belongs to the user it was created for. Treat someone else's id as unknown
    // rather than as an authorization error — confirming it exists would turn the endpoint into
    // an oracle for valid session ids.
    if (entry && (entry.ownerId !== user.id || entry.kind === 'sse')) {
      entry = undefined;
      res.status(404).json({ error: 'Unknown or expired MCP session' });
      return;
    }

    if (!entry && sessionId) {
      const owner = await this.foreignSessionOwner(sessionId, user.id);
      if (owner) {
        this.foreignSession(res, owner);
        return;
      }

      // A session id the client still holds that no replica knows — the state every restart
      // produces, because the transport map is process memory. 404 is the only status a client
      // reacts to by starting a fresh session itself (the spec requires it to), and it is what the
      // SDK's own server returns for a mismatched id.
      //
      // Falling through to a new transport instead, as this did until now, looked like a silent
      // recovery and was not one: after a restart the client's next request is a `tools/call` or
      // `tools/list`, never an `initialize`, so the fresh transport's `validateSession()` answered
      // `400 Bad Request: Server not initialized` — the same dead session, one layer down, and a
      // 400 is a status no client recovers from. Found in a consumer project whose own older copy
      // of this controller had the identical defect: after every deploy, every connected client
      // stayed dead until somebody reconnected by hand.
      //
      // An `initialize` carrying a stale id still gets a new session rather than a 404: a client
      // that keeps sending the old id would otherwise loop. No SDK client does that — it skips
      // `initialize` entirely once its transport has an id — but the case costs one check.
      if (!this.isInitializeRequest(req.body)) {
        res.status(404).json({ error: 'Unknown or expired MCP session' });
        return;
      }
    }

    if (!entry) {
      let StreamableHTTPServerTransport: any;
      try {
        ({ StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js'));
      } catch (err) {
        // Imported lazily so a consumer that never enables MCP does not pay for
        // loading the SDK at startup. It IS a regular dependency of this package and
        // reaches BOTH consumption modes — npm-mode transitively, CLI-vendored
        // projects through the dependency merge — so a failure here is a resolution
        // problem, not an absent package. Surface a 503 instead of the raw
        // "Cannot find module" 500 that bubbles from the lazy `import()`.
        // See mcpUnavailable() below for the full reasoning.
        return this.mcpUnavailable(res, err as Error);
      }
      const { randomUUID } = await import('node:crypto');
      const transport: any = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
      // The server reads the user through a getter on every request; `user` below is refreshed by
      // each request of the session, so a role revoked mid-session takes effect at once.
      const created: McpSessionEntry = { lastUsed: Date.now(), ownerId: user.id, transport, user };
      const server = await this.mcpService.createServer(() => created.user);
      await server.connect(transport);
      // The MCP SDK transport exposes `onclose` as a callback property (not a DOM
      // EventTarget), so addEventListener does not apply here.
      // eslint-disable-next-line unicorn/prefer-add-event-listener
      transport.onclose = () => {
        if (transport.sessionId) {
          this.transports.delete(transport.sessionId);
          void this.releaseSession(transport.sessionId);
        }
      };
      entry = created;
    }

    entry.lastUsed = Date.now();
    // Same owner (checked above), possibly different rights than at `initialize`.
    entry.user = user;
    await entry.transport.handleRequest(req, res, req.body);

    // The sessionId is assigned during handleRequest (initialize); register after.
    if (entry.transport.sessionId) {
      if (!this.transports.has(entry.transport.sessionId)) {
        this.evictIfNeeded(user.id);
        this.transports.set(entry.transport.sessionId, entry);
      }
      // Also refreshes the TTL for an already-registered session.
      this.registerSession(entry.transport.sessionId, user.id);
    }
  }

  @ApiOperation({
    description:
      'MCP Server Card (SEP-2127): public metadata for discovery before connecting — name, version, the endpoint URL ' +
      'and the protocol versions it answers. No tools, no capabilities. `ai.mcp.serverCard: false` answers 404.',
    summary: 'MCP Server Card',
  })
  @Get('server-card')
  async serverCard(@Req() req: Request, @Res() res: Response): Promise<void> {
    const mcp = ConfigService.get<{ serverCard?: unknown }>('ai.mcp');
    const cardConfig = typeof mcp === 'object' ? mcp?.serverCard : undefined;
    if (!isMcpServerCardEnabled(cardConfig)) {
      res.status(404).json({ error: 'Not Found' });
      return;
    }
    const card = buildMcpServerCard(cardConfig, {
      endpointUrl: this.serverCardEndpointUrl(req),
      projectVersion: projectPackageVersion(),
      protocolVersions: await this.supportedProtocolVersions(),
    });
    const etag = mcpServerCardEtag(card);
    // Public, read-only metadata: open CORS and HTTP caching, as the Server Card extension asks
    res.set({
      'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'ETag',
      'Cache-Control': 'public, max-age=3600',
      ETag: etag,
    });
    if (req.headers?.['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.status(200).type(MCP_SERVER_CARD_MEDIA_TYPE).send(JSON.stringify(card));
  }

  /**
   * The endpoint URL the card names: the configured public base URL (`ai.mcp.oauthBaseUrl`, else `baseUrl`) plus the
   * route the card was requested under — never the request's `Host` header, which the caller controls and a shared cache
   * would keep. Without a configured base URL the card names no remote.
   */
  protected serverCardEndpointUrl(req: Request): string | undefined {
    const config = ConfigService.configFastButReadOnly;
    const explicit = ConfigService.get<unknown>('ai.mcp.oauthBaseUrl');
    // The resolution the OAuth issuer and CORS use: explicit, else `baseUrl`, else localhost in local / ci / e2e only
    const base =
      typeof explicit === 'string' && /^https?:\/\//.test(explicit.trim())
        ? explicit
        : resolveServerUrls({ baseUrl: config?.baseUrl, env: config?.env }).baseUrl;
    if (!base) {
      return undefined;
    }
    const path = new URL(req.originalUrl || req.url || '/', 'http://localhost').pathname.replace(
      /\/server-card\/?$/,
      '',
    );
    return `${base.trim().replace(/\/+$/, '')}${path}`;
  }

  /** The protocol revisions the endpoint answers, newest first: 2026-07-28 while its path is ready, then 2025's. */
  protected async supportedProtocolVersions(): Promise<string[]> {
    let legacy: string[] = [];
    try {
      ({ SUPPORTED_PROTOCOL_VERSIONS: legacy } = await import('@modelcontextprotocol/sdk/types.js'));
    } catch {
      // The 2025 path is unavailable as well; the card still names the modern revision when it is ready
    }
    return [...(this.modernService?.isAvailable() ? [MCP_MODERN_PROTOCOL_VERSION] : []), ...legacy];
  }

  @ApiOperation({
    description:
      'HTTP+SSE transport of MCP revision 2024-11-05, for clients that speak nothing newer (`ai.mcp.sse: true`, ' +
      'otherwise 404): opens the event stream, whose first event names the URL to POST messages to. Requires a bearer token.',
    summary: 'MCP HTTP+SSE stream (2024-11-05)',
  })
  @Get('sse')
  async handleSseStream(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!this.sseEnabled()) {
      res.status(404).json({ error: 'Not Found' });
      return;
    }
    const user = await this.authorizeSseRequest(req, res);
    if (!user) {
      return;
    }
    let SSEServerTransport: any;
    try {
      ({ SSEServerTransport } = await import('@modelcontextprotocol/sdk/server/sse.js'));
    } catch (err) {
      return this.mcpUnavailable(res, err as Error);
    }
    // The messages route next to this one, as the server matched it (global prefix, alias) — never the Host header
    const path = new URL(req.originalUrl || req.url || '/', 'http://localhost').pathname.replace(/\/sse\/?$/, '');
    const transport: any = new SSEServerTransport(`${path}/messages`, res);
    const entry: McpSessionEntry = { kind: 'sse', lastUsed: Date.now(), ownerId: user.id, transport, user };
    this.evictIfNeeded(user.id);
    this.transports.set(transport.sessionId, entry);
    res.on('close', () => {
      if (this.transports.get(transport.sessionId) === entry) {
        this.transports.delete(transport.sessionId);
      }
    });
    const server = await this.mcpService.createServer(() => entry.user);
    await server.connect(transport);
  }

  @ApiOperation({
    description:
      'A message of an HTTP+SSE session (2024-11-05, `ai.mcp.sse: true`, `?sessionId=` from the stream). The answer ' +
      'arrives on the stream. Requires the bearer token that opened it.',
    summary: 'MCP HTTP+SSE message (2024-11-05)',
  })
  @Post('messages')
  async handleSseMessage(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!this.sseEnabled()) {
      res.status(404).json({ error: 'Not Found' });
      return;
    }
    const user = await this.authorizeSseRequest(req, res);
    if (!user) {
      return;
    }
    const sessionId = typeof req.query?.sessionId === 'string' ? req.query.sessionId : undefined;
    const entry = sessionId ? this.transports.get(sessionId) : undefined;
    // Someone else's session, or a Streamable HTTP one, is answered like an unknown id — no oracle for valid ids
    if (!entry || entry.kind !== 'sse' || entry.ownerId !== user.id) {
      res.status(404).json({ error: 'Unknown or expired MCP session' });
      return;
    }
    entry.lastUsed = Date.now();
    // Same owner, possibly different rights than when the stream opened
    entry.user = user;
    await entry.transport.handlePostMessage(req, res, req.body);
  }

  /** Whether the HTTP+SSE transport of 2024-11-05 is offered (`ai.mcp.sse`, default off, 12.18.0). */
  protected sseEnabled(): boolean {
    const mcp = ConfigService.get<{ sse?: boolean }>('ai.mcp');
    return typeof mcp === 'object' && mcp?.sse === true;
  }

  /**
   * The checks every MCP request passes, for the HTTP+SSE routes: the user (401), `ai.mcp.roles` (403) and the tenant
   * (403). Answers the request itself and returns `undefined` when one refuses.
   */
  protected async authorizeSseRequest(req: Request, res: Response): Promise<AiToolUser | undefined> {
    const user = await this.resolveScopedUser(req);
    if (!user?.id) {
      this.unauthorized(res, req);
      return undefined;
    }
    if (!(await this.oauthService.checkMcpAccess(user, req))) {
      this.forbidden(res);
      return undefined;
    }
    if ((req as McpTenantRequest)[MCP_TENANT_REFUSED]) {
      this.tenantRefused(res);
      return undefined;
    }
    return user;
  }

  @ApiOperation({
    description: 'Server-sent event stream of an MCP session (`mcp-session-id` header). Requires a bearer token.',
    summary: 'MCP event stream',
  })
  @Get()
  async handleGet(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleSessionRequest(req, res);
  }

  @ApiOperation({
    description: 'Ends an MCP session (`mcp-session-id` header). Requires a bearer token.',
    summary: 'End MCP session',
  })
  @Delete()
  async handleDelete(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleSessionRequest(req, res);
  }

  /**
   * Resolve the authenticated user for an MCP request. Uses `req.user` (set by the
   * BetterAuth middleware for valid tokens) and falls back to verifying the Bearer
   * token directly via the BetterAuth token service — so MCP works regardless of
   * whether the `S_EVERYONE` guard populated the user.
   */
  protected async resolveUser(req: Request): Promise<any | null> {
    const fromRequest = (req as any).user;
    if (fromRequest?.id) {
      return fromRequest;
    }

    const bearer = (req.headers?.authorization || '').replace(/^bearer\s+/i, '').trim();

    // BetterAuth/legacy token (the default auth).
    const tokenService = CoreBetterAuthModule.getTokenServiceInstance();
    if (tokenService) {
      try {
        const { token } = tokenService.extractTokenFromRequest(req);
        const user = token ? await tokenService.verifyAndLoadUser(token) : null;
        if (user?.id) {
          return user;
        }
      } catch (error) {
        // An unreachable database is not "no session": the request answers 503 like every other authentication path,
        // never 401, which makes an MCP client ask the user to connect again (12.17.0)
        rethrowDatabaseOutage(error);
        // fall through to OAuth
      }
    }

    // OAuth 2.1 access token (when ai.mcp.oauth is enabled).
    if (bearer && this.oauthEnabled()) {
      const payload = this.oauthService.verifyAccessToken(bearer);
      // RFC 8707: only a token issued for /ai/mcp — or one from before 12.10.0, which carries no audience
      if (payload?.sub && this.oauthService.acceptsAudienceAtMcp(payload)) {
        // The tenant the grant is bound to, applied by scopeLateResolvedUser() (12.17.0)
        if (typeof payload.tid === 'string') {
          (req as McpTenantRequest)[MCP_TOKEN_TENANT] = payload.tid;
        }
        // Shaped like a user the authentication middleware sets, so the role guards on an agent function and a model's
        // securityCheck() work with it (12.10.0, see toVerifiedAiUser())
        const user = await this.oauthService.loadUser(payload.sub);
        return user ? toVerifiedAiUser(user) : null;
      }
    }

    return null;
  }

  /**
   * {@link resolveUser}, plus — for a user resolved HERE rather than seen by the guards — the request
   * scope the guards give a user they saw (see {@link scopeLateResolvedUser}).
   *
   * Whether the guards saw the user is read BEFORE `resolveUser()` runs, so an override of it that sets
   * `req.user` itself still counts as resolved late.
   */
  protected async resolveScopedUser(req: Request): Promise<any | null> {
    const seenByGuards = !!(req as any).user?.id;
    const user = await this.resolveUser(req);
    if (user?.id && !seenByGuards) {
      await this.scopeLateResolvedUser(req, user);
    }
    return user;
  }

  /**
   * Give a request whose user this controller resolved itself what the guards give a request whose
   * user they saw: the user on the request, and a tenant from an active membership only.
   *
   * The guards run before this controller, and an MCP OAuth access token is accepted by nothing else
   * — so `CoreTenantGuard` found no `request.user` and never turned the tenant header into a context.
   * In 11.43.2 and earlier that left two things behind:
   * - **No tenant scope.** Every tenant-scoped tool answered "Tenant context required", even with a
   *   tenant header naming a tenant the user is an active member of. Fail-closed, but unusable.
   * - **No current user in `RequestContext`**, which reads `req.user` lazily. The Mongoose plugins read
   *   that as SYSTEM work: no `createdBy` / `updatedBy`, `mongooseRoleGuardPlugin` let a tool's write
   *   change roles, and `assertTenantRole()` refused the call as anonymous.
   *
   * The tenant comes from `CoreTenantGuard.resolveMembershipContext()`, the same decision its
   * `@Roles(S_EVERYONE)` branch makes for a user it saw — so an OAuth token, a session cookie and a
   * Better-Auth JWT reach the same scope. The header alone never establishes one: a tenant the user is
   * not an active member of yields none, and the plugin's safety net refuses the read.
   */
  protected async scopeLateResolvedUser(req: Request, user: { id: string; roles?: string[] }): Promise<void> {
    (req as any).user = user;

    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false || (req as any).tenantId) {
      return;
    }
    const headerName = (config.headerName ?? 'x-tenant-id').toLowerCase();
    const raw = req.headers?.[headerName];
    const header = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    const resolver = getTenantContextResolver();

    // A connection bound to a tenant at the consent (12.17.0): that tenant and no other, checked on every request — a
    // removed membership or a deactivated tenant ends the access with the next request. '' is "no tenant": the tools
    // of the global roles only.
    const scoped = req as McpTenantRequest;
    const bound = scoped[MCP_TOKEN_TENANT];
    if (bound !== undefined) {
      if (header !== undefined && header !== bound) {
        scoped[MCP_TENANT_REFUSED] = true;
        return;
      }
      if (!bound) {
        return;
      }
      const resolved = await resolver?.resolveMembership?.(user, bound);
      if (resolved?.tenantId !== bound) {
        scoped[MCP_TENANT_REFUSED] = true;
        return;
      }
      scoped.tenantId = resolved.tenantId;
      scoped.tenantRole = resolved.tenantRole;
      return;
    }

    // Not bound (a token from before 12.17.0, or the binding off): the header alone, exactly as for a Better-Auth JWT
    const resolved = header ? await resolver?.resolveMembership?.(user, header) : undefined;
    if (resolved?.tenantId) {
      scoped.tenantId = resolved.tenantId;
      scoped.tenantRole = resolved.tenantRole;
    }
  }

  /**
   * Whether the body is an `initialize` — the one request that legitimately starts a session.
   *
   * A batch counts when any member is an initialize, matching how the SDK transport reads it.
   */
  protected isInitializeRequest(body: any): boolean {
    if (Array.isArray(body)) {
      return body.some((message: any) => message?.method === 'initialize');
    }
    return body?.method === 'initialize';
  }

  /**
   * Whether `/ai/mcp` runs without sessions (`ai.mcp.stateless`).
   */
  protected statelessEnabled(): boolean {
    const mcp = ConfigService.get<{ stateless?: boolean }>('ai.mcp');
    return typeof mcp === 'object' && mcp?.stateless === true;
  }

  /**
   * One request, one server: the stateless mode of the SDK transport (`sessionIdGenerator: undefined`).
   *
   * Nothing outlives the response, so nothing has to reach the same replica again — the reason this
   * mode exists. Rights are the user's as of THIS request by construction. A `mcp-session-id` a client
   * still sends (from before a switch to this mode) is ignored rather than answered 404: there is no
   * session it could refer to, and a 404 would only send the client into a reconnect.
   */
  protected async handleStatelessPost(req: Request, res: Response, user: AiToolUser): Promise<void> {
    let StreamableHTTPServerTransport: any;
    try {
      ({ StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js'));
    } catch (err) {
      // Same lazy import and 503 reasoning as the session path in handlePost().
      return this.mcpUnavailable(res, err as Error);
    }
    const transport: any = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = await this.mcpService.createServer(user);
    // Released with the response — an aborted request included, so a client that hangs up cannot
    // leave a server behind.
    res.on('close', () => {
      Promise.resolve(transport.close?.()).catch(() => undefined);
      Promise.resolve(server.close?.()).catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /**
   * Whether the OAuth 2.1 layer is enabled via `ai.mcp.oauth`.
   */
  protected oauthEnabled(): boolean {
    const mcp = ConfigService.get<{ oauth?: boolean }>('ai.mcp');
    return typeof mcp === 'object' && mcp?.oauth === true;
  }

  /**
   * Forward a GET (SSE stream) or DELETE (close) to the session's transport.
   */
  private async handleSessionRequest(req: Request, res: Response): Promise<void> {
    const user = await this.resolveScopedUser(req);
    if (!user?.id) {
      this.unauthorized(res, req);
      return;
    }
    if (!(await this.oauthService.checkMcpAccess(user, req))) {
      this.forbidden(res);
      return;
    }
    if ((req as McpTenantRequest)[MCP_TENANT_REFUSED]) {
      this.tenantRefused(res);
      return;
    }
    // Without sessions there is no stream to open and nothing to end (MCP spec: 405 for GET then).
    if (this.statelessEnabled()) {
      res.status(405).set('Allow', 'POST').json({ error: 'Method not allowed: this MCP server is stateless' });
      return;
    }
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const held = sessionId ? this.transports.get(sessionId) : undefined;
    // Same ownership rule as the POST path: another user's session is not ours to serve.
    const entry = held && held.ownerId === user.id && held.kind !== 'sse' ? held : undefined;
    if (!entry) {
      const owner = sessionId ? await this.foreignSessionOwner(sessionId, user.id) : undefined;
      if (owner) {
        this.foreignSession(res, owner);
        return;
      }
      res.status(404).json({ error: 'Unknown or expired MCP session' });
      return;
    }
    entry.lastUsed = Date.now();
    entry.user = user;
    this.registerSession(sessionId as string, user.id);
    await entry.transport.handleRequest(req, res, (req as any).body);
  }

  /**
   * Replica holding a session that this process does not hold — but ONLY when the session belongs
   * to `userId`. Undefined when Redis is disabled, the session is unknown, it belongs to this
   * instance, or it belongs to somebody else.
   *
   * The owner comparison is what keeps this path in step with the local one. Answering 409 for any
   * session id an authenticated caller can name would confirm the id exists AND disclose the
   * internal `<hostname>:<pid>` holding it — an oracle the local map deliberately refuses by
   * returning 404. Only the session's own user benefits from the 409 anyway: it tells THEIR client
   * to retry against the right replica.
   *
   * Never throws: a registry outage must degrade to the plain "unknown session" path, not to a 500.
   */
  protected async foreignSessionOwner(sessionId: string, userId: string): Promise<string | undefined> {
    if (!this.redisService?.enabled) {
      return undefined;
    }
    try {
      const raw = await this.redisService.getClient().get(this.sessionKey(sessionId));
      const entry = this.parseSessionEntry(raw);
      if (!entry || entry.userId !== userId || entry.instanceId === this.instanceId) {
        return undefined;
      }
      return entry.instanceId;
    } catch (err) {
      this.logger.debug(`MCP session registry lookup failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Parse a shared registry value, or undefined when it is absent or not readable.
   *
   * An entry written by an older version carries the bare instance id and no owner. It is treated
   * as unreadable on purpose: without an owner we cannot tell whether the caller may learn about
   * it, and "fall through to 404" is the safe answer during a rolling upgrade.
   */
  protected parseSessionEntry(raw: null | string): undefined | { instanceId: string; userId: string } {
    if (!raw) {
      return undefined;
    }
    try {
      const parsed = JSON.parse(raw);
      return parsed?.instanceId && parsed?.userId ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /** Register the session (or refresh its TTL) in the shared registry. Fire-and-forget. */
  protected registerSession(sessionId: string, userId: string): void {
    if (!this.redisService?.enabled) {
      return;
    }
    this.redisService
      .getClient()
      .set(
        this.sessionKey(sessionId),
        JSON.stringify({ instanceId: this.instanceId, userId }),
        'EX',
        this.sessionTtlSeconds,
      )
      .catch((err: Error) => this.logger.debug(`MCP session registry write failed: ${err.message}`));
  }

  /**
   * Drop the session from the shared registry (close/evict). Fire-and-forget: it never rejects (a failure is logged),
   * which is what lets the close and evict paths call it without awaiting. An override must keep that.
   */
  protected releaseSession(sessionId: string): Promise<void> {
    if (!this.redisService?.enabled) {
      return Promise.resolve();
    }
    return this.redisService
      .getClient()
      .del(this.sessionKey(sessionId))
      .then(() => undefined)
      .catch((err: Error) => this.logger.debug(`MCP session registry delete failed: ${err.message}`));
  }

  /**
   * Close every live transport and drop this instance's sessions from the shared registry.
   *
   * Each transport holds an OPEN response stream, and an open stream keeps the HTTP server from
   * closing — so without this, `app.close()` waits on clients that will never disconnect on their
   * own. Releasing the registry keys matters too: a restarted replica's sessions would otherwise
   * keep answering 409 "owned by another replica" — naming a replica that no longer exists —
   * until their TTL expires an hour later.
   */
  async onModuleDestroy(): Promise<void> {
    const sessions = [...this.transports.keys()];
    for (const [, entry] of this.transports) {
      try {
        await entry.transport?.close?.();
      } catch (error) {
        this.logger.debug(`MCP transport close failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    }
    this.transports.clear();
    await Promise.allSettled(sessions.map((sessionId) => this.releaseSession(sessionId)));
  }

  protected sessionKey(sessionId: string): string {
    return this.redisService!.key('ai-mcp-session', sessionId);
  }

  /**
   * 409 Conflict when the session exists — on another replica. The live transport cannot be
   * moved, so the only fix is routing: name the owner and state the sticky-session requirement
   * instead of returning a 404 that reads like "your session expired".
   */
  protected foreignSession(res: Response, owner: string): void {
    res.status(409).json({
      error:
        `MCP session belongs to another server instance (${owner}); this instance is ${this.instanceId}. ` +
        'The MCP transport is held in process memory and cannot be shared, so /ai/mcp requires sticky ' +
        'sessions — route every request of one MCP session to the same replica.',
      statusCode: 409,
    });
  }

  /**
   * 503 Service Unavailable when `@modelcontextprotocol/sdk` cannot be loaded.
   * The SDK is lazy-imported because not every consumer needs MCP — when
   * `ai.mcp.enabled` is set but the import fails, we surface an actionable hint
   * rather than the raw require-stack trace from the failed `import()`.
   *
   * The SDK is a regular `dependency` of this package and reaches BOTH consumption
   * modes: npm-mode consumers resolve it transitively, and CLI-vendored projects get
   * it merged into their own `package.json` (`convertCloneToVendored()` copies every
   * upstream dependency, and the import-closure scan additionally backfills bare
   * specifiers found in dynamic `import()` calls). A failure here is therefore
   * almost always a RESOLUTION problem — a bundler or test runner with its own
   * module resolution can fail on the subpath export while plain Node succeeds — not
   * a genuinely absent package.
   *
   * The underlying error goes to the log only, never into the response: it carries
   * filesystem paths.
   */
  private mcpUnavailable(res: Response, err: Error): void {
    this.logger.error(`MCP SDK not available: ${err.message}`);
    res.status(503).json({
      error:
        `${ErrorCode.SERVICE_UNAVAILABLE} — MCP server unavailable: ` +
        '@modelcontextprotocol/sdk could not be loaded. It ships as a dependency of ' +
        '@lenne.tech/nest-server, so this usually means the module could not be resolved ' +
        'rather than that it is missing; see the server log for the underlying error.',
      statusCode: 503,
    });
  }

  /**
   * MCP-style 401 with a `WWW-Authenticate` header for OAuth discovery.
   *
   * `resource_metadata` is the URL of the protected resource METADATA (RFC 9728 §5.1), exactly as
   * the mounted OAuth router serves it — not the endpoint itself, and not a URL built from the
   * request's `Host` header, which the caller controls. Without mounted OAuth endpoints there is
   * no metadata to point at, so the challenge is a plain `Bearer`.
   */
  private unauthorized(res: Response, req?: Request): void {
    const oauth = getMountedMcpOAuth();
    // The metadata of the route the client used (12.18.0: `ai.mcp.path` or the `/ai/mcp` alias) — a client compares
    // the metadata's `resource` with the URL it connected to
    let metadataUrl = oauth?.resourceMetadataUrl;
    if (oauth?.aliases?.length && req) {
      const path = withoutTrailingSlashes(new URL(req.originalUrl || req.url || '/', 'http://localhost').pathname);
      metadataUrl = oauth.aliases.find((alias) => alias.mcpPath === path)?.resourceMetadataUrl ?? metadataUrl;
    }
    res
      .status(401)
      .set({ 'WWW-Authenticate': metadataUrl ? `Bearer resource_metadata="${metadataUrl}"` : 'Bearer' })
      .json({ error: 'Unauthorized: a valid Bearer token is required' });
  }

  /**
   * 403 for a connection bound to a tenant its user can no longer enter (membership removed, tenant deactivated), or a
   * request whose tenant header names another tenant (12.17.0). Connecting again lets the user choose anew.
   */
  private tenantRefused(res: Response): void {
    res.status(403).json({ error: 'Forbidden: this connection is bound to a tenant this request cannot use' });
  }

  /**
   * 403 for an authenticated user who may not use MCP (`CoreAiMcpOAuthService.mayUseMcp()`, `ai.mcp.roles`) — checked on
   * every request, whichever credential authenticated it, so a withdrawn right ends an open session with its next
   * request. No `WWW-Authenticate`: signing in again with the same account changes nothing.
   */
  private forbidden(res: Response): void {
    res.status(403).json({ error: 'Forbidden: this account may not use MCP' });
  }

  /**
   * Make room for a new session of `ownerId`, evicting WITHIN the offending user's own set.
   *
   * Eviction is not free — it closes a live SSE stream — so who pays for it matters. The naive
   * "drop the globally oldest" rule let one authenticated user open sessions in a loop and
   * disconnect every other user in turn. Here a user first evicts their own oldest session at
   * their personal cap, and when the global cap is reached the victim is the oldest session of
   * whoever holds the MOST sessions, i.e. the account actually responsible for the pressure.
   */
  private evictIfNeeded(ownerId: string): void {
    const perUser = new Map<string, string[]>();
    for (const [key, value] of this.transports) {
      const owned = perUser.get(value.ownerId);
      if (owned) {
        owned.push(key);
      } else {
        perUser.set(value.ownerId, [key]);
      }
    }

    if ((perUser.get(ownerId)?.length ?? 0) >= this.maxSessionsPerUser) {
      this.evictOldestOf(perUser.get(ownerId));
      return;
    }

    if (this.transports.size < this.maxSessions) {
      return;
    }

    let largest: string[] | undefined;
    for (const owned of perUser.values()) {
      if (!largest || owned.length > largest.length) {
        largest = owned;
      }
    }
    this.evictOldestOf(largest);
  }

  /**
   * Close and forget the least recently used session among the given ids
   */
  private evictOldestOf(sessionIds: string[] | undefined): void {
    let oldestKey: string | undefined;
    let oldest = Infinity;
    for (const key of sessionIds ?? []) {
      const value = this.transports.get(key);
      if (value && value.lastUsed < oldest) {
        oldest = value.lastUsed;
        oldestKey = key;
      }
    }
    if (!oldestKey) {
      return;
    }
    const evicted = this.transports.get(oldestKey);
    this.transports.delete(oldestKey);
    void this.releaseSession(oldestKey);
    try {
      evicted?.transport.close?.();
    } catch {
      // ignore close errors during eviction
    }
  }
}

let cachedProjectVersion: null | string | undefined;

/** The `version` of the project's `package.json` (the working directory's), read once; `undefined` without one. */
function projectPackageVersion(): string | undefined {
  if (cachedProjectVersion === undefined) {
    try {
      const version = createRequire(join(process.cwd(), 'package.json'))('./package.json')?.version;
      cachedProjectVersion = typeof version === 'string' ? version : null;
    } catch {
      cachedProjectVersion = null;
    }
  }
  return cachedProjectVersion ?? undefined;
}
