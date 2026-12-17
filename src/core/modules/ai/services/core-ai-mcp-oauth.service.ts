import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '../../../common/persistence/mongo/mongoose-compat.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Connection } from 'mongoose';
import type { Request } from 'express';

import { looksLikeSystemRole } from '../../../common/enums/role.enum.js';
import { isLocalEnv, resolveAppUrlFromConfig } from '../../../common/helpers/cookies.helper.js';
import { rethrowDatabaseOutage } from '../../../common/helpers/database-outage.helper.js';
import { MCP_VERIFIED_USER } from '../../../common/helpers/execution-context-request.helper.js';
import { toVerifiedAiUser } from '../helpers/ai-verified-user.helper.js';
import type { DataStore } from '../../../common/persistence/data-store.interface.js';
import { getModelStore } from '../../../common/persistence/persistence-runtime.registry.js';
import { ConfigService } from '../../../common/services/config.service.js';
import { getTenantContextResolver } from '../../../common/services/core-tenant-context.registry.js';
import { getApiTokenContext, hasApiTokenCredential } from '../../api-token/core-api-token.helpers.js';
import { getBetterAuthSqlStore } from '../../better-auth/core-better-auth-sql.registry.js';
import { getBetterAuthTokenService } from '../../better-auth/core-better-auth.registry.js';
import { RoleScope, roleScopeRegistry } from '../../tenant/core-role-scope.registry.js';
import {
  AI_MCP_OAUTH_CLIENT_MODEL,
  AI_MCP_OAUTH_CODE_MODEL,
  AI_MCP_OAUTH_CODE_TTL_SECONDS,
  AI_MCP_OAUTH_REFRESH_TOKEN_MODEL,
} from '../core-ai.constants.js';
import {
  consentNoticeLinkHref,
  type IMcpOAuthConsentNotice,
  type IMcpOAuthConsentNoticeView,
  type IMcpOAuthConsentTenantChoice,
  IMcpOAuthConsentView,
  MCP_OAUTH_CONSENT_DECISION_FIELD,
  MCP_OAUTH_CONSENT_NO_TENANT,
  MCP_OAUTH_CONSENT_TENANT_FIELD,
  MCP_OAUTH_CONSENT_TOKEN_FIELD,
  mcpOAuthConsentHeaders,
  mcpOAuthConsentLocale,
  mcpOAuthConsentRefusalTexts,
  renderMcpOAuthConsentNoticePage,
  renderMcpOAuthConsentPage,
} from '../helpers/ai-mcp-oauth-consent.helper.js';
import { getMountedMcpOAuth } from '../helpers/ai-mcp-oauth.registry.js';
import { resolveMcpRefreshTokenIdleLifetime } from '../helpers/ai-mcp-refresh-token.helper.js';
import {
  looksLikeMcpClientMetadataUrl,
  McpClientMetadataDocumentResolver,
} from '../helpers/ai-mcp-client-metadata.helper.js';
import { isValidObjectId, newObjectId } from '../../../common/persistence/mongo/mongoose-compat.js';

/** One of the MCP SDK's OAuth error classes: constructed with a message (and optionally an error URI) and thrown. */
export interface IMcpOAuthErrorClass {
  new (message: string, errorUri?: string): Error & { readonly errorCode: string };
}

/**
 * The MCP SDK's OAuth error classes by name — what {@link CoreAiMcpOAuthService.loadOAuthErrors} resolves to,
 * and what a project's own consent step (`authorizeConsent()` override) throws from. A thrown instance is
 * answered by the SDK with the matching OAuth error response; anything else becomes a 500.
 *
 * Structural on purpose. The SDK ships separate CJS and ESM builds, the lazy `import()` loads the ESM one
 * under `module: nodenext` and the CJS one under `module: commonjs` (a vendor project's tsconfig), and the
 * classes of one build are not assignable to the other's. A type derived from either build also cannot be
 * named in a consumer's declarations once its pnpm layout is isolated (TS2883, measured in a vendor project
 * on `module: commonjs`). Every class the SDK exports with the `(message, errorUri?)` constructor is listed.
 */
export interface IMcpOAuthErrorClasses {
  AccessDeniedError: IMcpOAuthErrorClass;
  InsufficientScopeError: IMcpOAuthErrorClass;
  InvalidClientError: IMcpOAuthErrorClass;
  InvalidClientMetadataError: IMcpOAuthErrorClass;
  InvalidGrantError: IMcpOAuthErrorClass;
  InvalidRequestError: IMcpOAuthErrorClass;
  InvalidScopeError: IMcpOAuthErrorClass;
  InvalidTargetError: IMcpOAuthErrorClass;
  InvalidTokenError: IMcpOAuthErrorClass;
  MethodNotAllowedError: IMcpOAuthErrorClass;
  OAuthError: IMcpOAuthErrorClass;
  ServerError: IMcpOAuthErrorClass;
  TemporarilyUnavailableError: IMcpOAuthErrorClass;
  TooManyRequestsError: IMcpOAuthErrorClass;
  UnauthorizedClientError: IMcpOAuthErrorClass;
  UnsupportedGrantTypeError: IMcpOAuthErrorClass;
  UnsupportedResponseTypeError: IMcpOAuthErrorClass;
  UnsupportedTokenTypeError: IMcpOAuthErrorClass;
}

/**
 * Stored OAuth client (dynamically registered).
 *
 * For confidential clients (i.e. clients that registered with a
 * `token_endpoint_auth_method` other than `'none'`), `client_secret` is
 * persisted and returned here so the SDK's `clientAuth` middleware can verify
 * it. Dropping the secret from the returned shape would silently downgrade
 * confidential clients to public clients (the SDK's secret-verification branch
 * is gated by `if (client.client_secret)`).
 */
export interface AiMcpOAuthClient {
  client_id: string;
  client_name?: string;
  client_secret?: string;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
}

/**
 * Decoded MCP access-token payload.
 */
/**
 * What {@link CoreAiMcpOAuthService.createMcpTokenVerifier} returns for an accepted token: the SDK's `AuthInfo` shape
 * (declared here — the core imports neither MCP package), `resource` set so `@nestjs/mcp` accepts the audience.
 */
export interface IMcpVerifiedAuthInfo {
  clientId: string;
  expiresAt: number;
  extra: Record<PropertyKey, unknown>;
  resource: string;
  scopes: string[];
  token: string;
}

export interface AiMcpAccessTokenPayload {
  /**
   * The resource (RFC 8707 audience) the token was issued for (12.10.0). A token without one was issued before
   * 12.10.0 and is accepted at `/ai/mcp` only (`acceptsAudience()`).
   */
  aud?: string;
  cid: string;
  exp: number;
  sub: string;
  /**
   * The tenant the grant is bound to (`ai.mcp.tenantBinding`, 12.17.0): a tenant id, `''` for "no tenant" (global
   * roles only). Absent on a token that is not bound — it keeps the tenant header.
   */
  tid?: string;
  type: 'mcp_access';
}

/**
 * What a consent form's CSRF token is bound to: who approves, which client, where the code goes,
 * and the PKCE challenge — so neither a token from another user's page nor a form with swapped
 * parameters can issue a code.
 */
export interface IAiMcpOAuthConsentBinding {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  userId: string;
}

/**
 * The HTTP method of the `/authorize` request a consent step is answering, while it answers it.
 *
 * Set by the provider's `authorize` (outside the overridable {@link CoreAiMcpOAuthService.authorizeConsent}),
 * read by {@link assertCodeIssuanceAllowed}.
 */
const authorizeRequest = new AsyncLocalStorage<{ method: string; resource?: string }>();

/**
 * Refuses to issue an authorization code while answering a GET to `/authorize`.
 *
 * A GET is what a link, an image or a redirect produces, and it carries the user's session cookie
 * (SameSite=Lax). Anybody may register a client with their own redirect URI and start the flow, so
 * PKCE is theirs too. A consent that issues on GET therefore hands a code for whoever opens the
 * attacker's link to the attacker, who redeems it for that user's MCP access. The code must come
 * from a POST: the form in which the user approved this client. A code saved outside the
 * `/authorize` handler (e.g. by a consent route of the project's own) is not affected; that route
 * carries the same obligation.
 */
/**
 * A resource indicator (RFC 8707) as this server compares it: an absolute URL without fragment, as `URL.href` spells
 * it. `undefined` for anything that is no absolute URL.
 */
export function normalizeMcpResource(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  try {
    const url = new URL(value instanceof URL ? value.href : String(value));
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

function assertCodeIssuanceAllowed(): void {
  const request = authorizeRequest.getStore();
  if (request && request.method !== 'POST') {
    const message =
      `MCP OAuth: refused to issue an authorization code while answering ${request.method || 'a non-POST'} /authorize. ` +
      'Show the consent page on GET and issue the code only when the user approves it with a POST.';
    // Logged here because the SDK turns the error into a bare `error=server_error` redirect and says
    // nothing server-side: without this line a consent implemented the wrong way fails silently.
    new Logger('CoreAiMcpOAuthService').error(message);
    throw new Error(message);
  }
}

/**
 * What a consent token signs. JSON, so no value can run into the next; the leading `[` keeps it
 * apart from the access tokens' input (base64url, never a `[`), which use the same key.
 */
function consentTokenPayload(binding: IAiMcpOAuthConsentBinding, exp: number): string {
  return JSON.stringify([
    'mcp_consent',
    binding.userId,
    binding.clientId,
    binding.redirectUri,
    binding.codeChallenge,
    exp,
  ]);
}

/**
 * Security core for the MCP OAuth 2.1 flow.
 *
 * Implements the security-critical primitives — HMAC-signed access tokens
 * (constant-time verification), PKCE (S256) verification — and MongoDB-backed
 * stores for dynamically registered clients, authorization codes (TTL) and
 * refresh tokens. These power the SDK `OAuthServerProvider` returned by
 * {@link buildOAuthProvider}, which `CoreAiMcpOAuthInitializer` mounts as `mcpAuthRouter`
 * when `ai.mcp.oauth` is enabled. The interactive consent step is built in
 * ({@link authorizeConsent}: sign-in through Better-Auth, then Allow / Deny); a subclass
 * registered via `CoreModule.forRoot(env, { ai: { mcpOAuthService } })` can restyle or replace it.
 *
 * Token format: `base64url(JSON payload).base64url(HMAC-SHA256)`.
 */
@Injectable()
export class CoreAiMcpOAuthService implements OnModuleInit {
  protected readonly logger = new Logger(CoreAiMcpOAuthService.name);

  /** Native MongoDB collections (no Mongoose schema needed for OAuth artifacts). */
  protected readonly clientsCollection = 'aiMcpOAuthClients';
  protected readonly codesCollection = 'aiMcpOAuthCodes';
  protected readonly refreshCollection = 'aiMcpOAuthRefreshTokens';

  private indexesEnsured = false;
  private warnedIndexes = false;
  private warnedSecret = false;

  constructor(@InjectConnection() protected readonly connection: Connection) {}

  /**
   * Fail loud at boot when the OAuth 2.1 layer is enabled (`ai.mcp.oauth`) but no signing secret
   * is configured outside the local environments — otherwise tokens would be signed with a
   * public, insecure development default (see {@link allowsDevelopmentSecret}).
   */
  onModuleInit(): void {
    this.assertProductionSafe();
    // A value of ai.mcp.roles that names no role fails the boot here rather than refusing (or, worse, admitting) at
    // the first request — mayUseMcp() reads it again per request and refuses then, for a subclass that skips this.
    this.mcpAccessRoles();
  }

  /** Throw when OAuth is enabled but no secret is configured outside local / ci / e2e. */
  assertProductionSafe(): void {
    if (this.oauthEnabled() && !this.allowsDevelopmentSecret() && !this.resolveSecret()) {
      throw new Error(
        'AI MCP OAuth signing secret is required when ai.mcp.oauth is enabled outside local / ci / e2e, ' +
          'but none is set (ai.mcp.oauthSecret / ai.encryptionSecret / NSC__AI__ENCRYPTION_SECRET / ' +
          'SECRETS_ENCRYPTION_KEY). Set a random 32+ char value.',
      );
    }
  }

  /**
   * Whether the public development key may sign tokens: only in the local environments
   * (`isLocalEnv`: `local`, `ci`, `e2e`). Deliberately not "everything except production / staging":
   * a starter-based project DEPLOYS `develop` and `test` stages, and there the public key would let
   * anybody who knows a user id forge that user's MCP access token.
   */
  protected allowsDevelopmentSecret(): boolean {
    return isLocalEnv(ConfigService.get<string>('env') ?? process.env.NODE_ENV);
  }

  /** Whether the OAuth 2.1 layer is enabled — `CoreAiMcpOAuthInitializer` mounts the endpoints only then. */
  isOAuthEnabled(): boolean {
    return this.oauthEnabled();
  }

  /**
   * Whether the built-in consent page answers `/authorize` (no subclass replaced {@link authorizeConsent}).
   * It signs users in through Better-Auth, which `CoreAiMcpOAuthInitializer` checks at boot.
   */
  usesBuiltInConsent(): boolean {
    return this.authorizeConsent === CoreAiMcpOAuthService.prototype.authorizeConsent;
  }

  /**
   * Whether a new OAuth grant is bound to a tenant (`ai.mcp.tenantBinding`, 12.17.0): on with `multiTenancy` unless
   * switched off with `false`.
   */
  tenantBindingEnabled(): boolean {
    const multiTenancy = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!multiTenancy || multiTenancy.enabled === false) {
      return false;
    }
    const mcp = ConfigService.get<{ tenantBinding?: unknown }>('ai.mcp');
    return !(typeof mcp === 'object' && mcp?.tenantBinding === false);
  }

  /**
   * Whether a grant for `resource` is bound to a tenant (12.17.0): only one for `/ai/mcp` — or naming no resource, which
   * means `/ai/mcp` —, because `/ai/mcp` is where the binding is enforced on every request. A project's own
   * `@nestjs/mcp` endpoint (`createMcpTokenVerifier()`) decides the tenant by the header, as before; binding its grants
   * would show a tenant on the consent page that the endpoint does not hold the token to.
   */
  protected bindsTenantFor(resource: string | undefined): boolean {
    if (!resource) {
      return true;
    }
    return this.isMcpResource(resource);
  }

  /**
   * What the consent page offers to bind the connection to (12.17.0): the user's own ACTIVE memberships in active
   * tenants, and — for a user with a global role — "no tenant" (`id: ''`). Never another tenant: a choice list naming a
   * tenant the user cannot enter would disclose it.
   *
   * The default names a tenant by its id. Override it to show a name, and keep the ids to the ones returned by
   * `super.consentTenantChoices()` — the choice is checked against this list when the form comes back, so a tenant
   * added here becomes bindable.
   */
  protected async consentTenantChoices(
    user: { id: string; roles?: string[] },
    _req?: Request,
  ): Promise<IMcpOAuthConsentTenantChoice[]> {
    const ids = (await getTenantContextResolver()?.listActiveTenantIds?.(user)) ?? [];
    const choices: IMcpOAuthConsentTenantChoice[] = [...new Set(ids)].map((id) => ({ id, name: id }));
    if (this.hasGlobalRole(user)) {
      choices.push({ id: '', name: '' });
    }
    return choices;
  }

  /**
   * Whether the user holds a role with platform authority — what "a global role" means for the tenant binding: the
   * consent page offers "no tenant" to such a user, and a refresh binds no unbound grant of theirs. A global role is one
   * the framework resolves against `user.roles` in every tenant (`RoleScope.GLOBAL`): `RoleEnum.ADMIN` and the roles a
   * project declares in `multiTenancy.globalOnlyRoles`. A role it does not know as global — the `user` role most
   * accounts carry — is none (12.19.3: before, every role without the `s_` prefix counted, so every such user was
   * offered "no tenant" and no grant of theirs was bound on refresh).
   */
  protected hasGlobalRole(user: { roles?: string[] }): boolean {
    return (user.roles ?? []).some(
      (role) => typeof role === 'string' && roleScopeRegistry.scopeOf(role) === RoleScope.GLOBAL,
    );
  }

  /**
   * The tenant an UNBOUND grant is bound to when it is refreshed (12.17.0): the user's only active membership, for a
   * user without a global role — exactly the case in which the consent page binds without asking. A connection made
   * before 12.17.0 therefore reaches its tenant from its next refresh on, without connecting again. Any other user keeps
   * an unbound grant (the tenant header decides) and chooses by connecting again. `undefined` keeps the grant unbound;
   * an override returning `undefined` switches this off while keeping the binding at the consent.
   */
  protected async tenantForUnboundGrant(userId: string): Promise<string | undefined> {
    if (!this.tenantBindingEnabled()) {
      return undefined;
    }
    const user = await this.loadUser(userId);
    if (!user || this.hasGlobalRole(user)) {
      return undefined;
    }
    const ids = [...new Set((await getTenantContextResolver()?.listActiveTenantIds?.(user)) ?? [])].filter(
      (id) => typeof id === 'string' && id.length > 0,
    );
    return ids.length === 1 ? ids[0] : undefined;
  }

  /**
   * Whether the tenant a grant is bound to can still be entered by its user: an active membership in an active tenant
   * (`''`, "no tenant", always). Asked when a refresh token is exchanged, so a client whose user lost the tenant is told
   * to connect again (`invalid_grant`) instead of refreshing into 403s.
   */
  protected async boundTenantReachable(user: { id: string; roles?: string[] }, tenant: string): Promise<boolean> {
    if (!tenant) {
      return true;
    }
    const resolved = await getTenantContextResolver()?.resolveMembership?.(user, tenant);
    return resolved?.tenantId === tenant;
  }

  /**
   * Whether `user` may use MCP at all. The framework asks on every request to `/ai/mcp` — whichever credential
   * authenticated it: the user's session token or JWT as bearer, or an MCP OAuth access token —, on the consent route
   * before the consent form, and when an authorization code or a refresh token is exchanged. A refusal answers
   * `/ai/mcp` with 403, the consent route with the notice page of {@link consentRefusal} (403), and the token endpoint
   * with `invalid_grant`; a revoked right therefore takes effect with the next request, for open sessions and grants
   * issued earlier too.
   *
   * Default: `ai.mcp.roles` — unset, every signed-in user may (as before 12.8.6); set, only a user whose own `roles`
   * hold one of them. Override it for any other rule (a flag in the database, a tenant rule) in the subclass
   * registered via `CoreModule.forRoot(env, { ai: { mcpOAuthService } })`, and keep it fast: it runs per MCP request.
   * Only an explicit `true` admits; a throw refuses (see {@link checkMcpAccess}). `user.roles` are the user's own
   * global roles — on the token endpoint those {@link loadUser} reads —, never a tenant membership role.
   */
  async mayUseMcp(user: { id: string; roles?: string[] }, _req?: any): Promise<boolean> {
    const allowed = this.mcpAccessRoles();
    if (!allowed) {
      return true;
    }
    const held = Array.isArray(user?.roles) ? user.roles : [];
    return held.some((role) => typeof role === 'string' && allowed.includes(role));
  }

  /**
   * {@link mayUseMcp}, fail-closed: `true` only for a user with an id and an explicit `true`; a throw is logged and
   * refuses. What the framework calls — override {@link mayUseMcp}, not this.
   */
  async checkMcpAccess(user: { id: string; roles?: string[] } | null | undefined, req?: any): Promise<boolean> {
    if (!user?.id) {
      return false;
    }
    try {
      return (await this.mayUseMcp(user, req)) === true;
    } catch (err) {
      this.logger.error(`MCP access check failed for user ${user.id}, refusing: ${(err as Error)?.message ?? err}`);
      return false;
    }
  }

  /** The roles `ai.mcp.roles` names, or `undefined` when it is unset. Throws on a value that names no role. */
  protected mcpAccessRoles(): string[] | undefined {
    return resolveMcpAccessRoles(ConfigService.get<unknown>('ai.mcp'));
  }

  /** Whether the OAuth 2.1 layer is enabled via `ai.mcp.oauth`. */
  protected oauthEnabled(): boolean {
    const mcp = ConfigService.get<{ oauth?: boolean }>('ai.mcp');
    return typeof mcp === 'object' && mcp?.oauth === true;
  }

  /**
   * Whether a URL client id is resolved as a Client ID Metadata Document (`ai.mcp.clientMetadataDocuments`, 12.18.0):
   * on while `ai.mcp.oauth` is, unless switched off with `false` (also the string `'false'` a JSON config may carry).
   * Off, such a client id is an unknown client, as before 12.18.0, and the metadata does not advertise the support.
   */
  clientMetadataDocumentsEnabled(): boolean {
    if (!this.oauthEnabled()) {
      return false;
    }
    const flag = ConfigService.get<{ clientMetadataDocuments?: unknown }>('ai.mcp')?.clientMetadataDocuments;
    return flag !== false && flag !== 'false';
  }

  /** Fetches, checks and caches Client ID Metadata Documents for {@link resolveClientMetadataDocument}. */
  protected readonly clientMetadataDocuments = new McpClientMetadataDocumentResolver();

  /**
   * The client a URL client id describes through its Client ID Metadata Document (12.18.0), or `undefined` — the SDK
   * then answers `invalid_client`. Asked for every client id that is an `http(s)://` URL while
   * {@link clientMetadataDocumentsEnabled}; such a client is never stored, so {@link pruneAbandonedClients} never sees
   * it.
   *
   * The default fetches the document through the outbound guard (internal targets refused on deployed stages), follows
   * no redirect, gives up after 5 s or 5 KiB, accepts only a public client (`token_endpoint_auth_method: none`, no
   * secret) whose `client_id` equals the URL and whose `redirect_uris` are https (or loopback http), and caches the
   * answer (`Cache-Control: max-age`, held to 60 s – 24 h; a refusal for 60 s). Override it to admit only known
   * clients, e.g. `return allowed.has(new URL(clientId).host) ? super.resolveClientMetadataDocument(clientId) : undefined`.
   */
  protected async resolveClientMetadataDocument(clientId: string): Promise<AiMcpOAuthClient | undefined> {
    return this.clientMetadataDocuments.resolve(clientId);
  }

  /** Resolve the HMAC signing secret from config/env (no dev fallback). */
  protected resolveSecret(): string | undefined {
    return (
      ConfigService.get<string>('ai.mcp.oauthSecret') ||
      ConfigService.get<string>('ai.encryptionSecret') ||
      process.env.NSC__AI__ENCRYPTION_SECRET ||
      process.env.SECRETS_ENCRYPTION_KEY
    );
  }

  // ===================================================================================================================
  // Security primitives (unit-tested)
  // ===================================================================================================================

  /**
   * Sign an access token for a user + client with a TTL (seconds).
   */
  signAccessToken(userId: string, clientId: string, ttlSeconds = 3600, resource?: string, tenant?: string): string {
    const payload: AiMcpAccessTokenPayload = {
      ...(resource ? { aud: resource } : {}),
      cid: clientId,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      sub: userId,
      ...(typeof tenant === 'string' ? { tid: tenant } : {}),
      type: 'mcp_access',
    };
    const payloadStr = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${payloadStr}.${this.hmac(payloadStr)}`;
  }

  /**
   * Verify an access token's signature and expiry; returns the payload or null.
   */
  verifyAccessToken(token: string): AiMcpAccessTokenPayload | null {
    if (!token || !token.includes('.')) {
      return null;
    }
    const [payloadStr, signature] = token.split('.');
    if (!payloadStr || !signature) {
      return null;
    }
    const expected = this.hmac(payloadStr);
    if (!this.safeEqual(signature, expected)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(payloadStr, 'base64url').toString('utf8')) as AiMcpAccessTokenPayload;
      if (payload.type !== 'mcp_access' || payload.exp <= Math.floor(Date.now() / 1000)) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * A token verifier for `@nestjs/mcp` (12.10.0, nestjs-ai plan §4): makes this authorization server the identity
   * provider of a project's own `McpModule` endpoint, next to `/ai/mcp`.
   *
   * ```typescript
   * McpModule.forRootAsync({
   *   inject: [CoreAiMcpOAuthService],
   *   useFactory: (oauth: CoreAiMcpOAuthService) => ({
   *     name: 'my-api', version: '1.0.0',
   *     auth: {
   *       authorizationServers: ['https://api.example.com'],
   *       resource: 'https://api.example.com/mcp',
   *       verifier: oauth.createMcpTokenVerifier({ resource: 'https://api.example.com/mcp' }),
   *     },
   *   }),
   * })
   * ```
   *
   * A token is accepted only when its signature and expiry hold, its user still exists and may use MCP
   * (`ai.mcp.roles` / {@link mayUseMcp}, decided on every request as on `/ai/mcp`). The user then reaches the tool's
   * guards as `request.user` — through a key only this verifier sets (`MCP_VERIFIED_USER`), so a claim another
   * verifier copies into `extra` never names the caller. Refusals answer `null` (401).
   *
   * AUDIENCE (RFC 8707): the resource is registered with this authorization server, so a client that names it as
   * `resource` at `/authorize` / `/token` gets a token bound to it — and this verifier accepts only such tokens. A
   * token issued for `/ai/mcp`, or one issued before 12.10.0 (no audience), is refused here.
   *
   * @throws when `ai.mcp.oauth` is off (no token can be valid) or `resource` is no absolute URL — at boot, not per call.
   */
  createMcpTokenVerifier(options: { resource: string }): {
    verifyAccessToken(token: string): Promise<IMcpVerifiedAuthInfo | null>;
  } {
    if (!this.oauthEnabled()) {
      throw new Error('createMcpTokenVerifier() needs ai.mcp.oauth: true — without it this server issues no tokens.');
    }
    if (typeof options?.resource !== 'string' || !URL.canParse(options.resource)) {
      throw new Error(
        `createMcpTokenVerifier(): resource must be the absolute URL of the MCP endpoint, got ${options?.resource}`,
      );
    }
    const resource = normalizeMcpResource(options.resource);
    // Tokens for this resource are issued from now on (RFC 8707 `resource` at /authorize and /token)
    this.registeredResources.add(resource);
    return {
      verifyAccessToken: async (token: string) => {
        const payload = this.verifyAccessToken(token);
        // The token's audience must be THIS resource; one issued before 12.10.0 (no audience) is valid at /ai/mcp only
        if (!payload?.sub || !this.acceptsAudience(payload, resource)) {
          return null;
        }
        const user = await this.loadUser(payload.sub);
        if (!user || !(await this.checkMcpAccess(user))) {
          return null;
        }
        const verifiedUser = toVerifiedAiUser(user);
        return {
          clientId: payload.cid,
          expiresAt: payload.exp,
          extra: { userId: payload.sub, [MCP_VERIFIED_USER]: verifiedUser },
          resource,
          scopes: [],
          token,
        };
      },
    };
  }

  /** Resources registered by {@link createMcpTokenVerifier}, besides `/ai/mcp` (normalised). */
  protected readonly registeredResources = new Set<string>();

  /** The `/ai/mcp` resource: the one the mounted OAuth endpoints describe; `undefined` while nothing is mounted. */
  mcpResource(): string | undefined {
    return normalizeMcpResource(getMountedMcpOAuth()?.resourceUrl);
  }

  /**
   * Every resource of the framework's MCP endpoint (12.18.0): `ai.mcp.path`'s and the `/ai/mcp` alias's — one endpoint
   * under two URLs, so a grant for either works at both and binds a tenant at both.
   */
  mcpResources(): Set<string> {
    const mounted = getMountedMcpOAuth();
    const resources = new Set<string>();
    for (const url of [mounted?.resourceUrl, ...(mounted?.aliases ?? []).map((alias) => alias.resourceUrl)]) {
      const normalized = normalizeMcpResource(url);
      if (normalized) {
        resources.add(normalized);
      }
    }
    return resources;
  }

  /** Whether `resource` names the framework's MCP endpoint, under any of its routes (12.18.0). */
  protected isMcpResource(resource: unknown): boolean {
    const normalized = normalizeMcpResource(resource);
    return !!normalized && this.mcpResources().has(normalized);
  }

  /**
   * The resource a grant is issued for (RFC 8707): the requested one when this server serves it, `/ai/mcp`'s when the
   * client names none (every client before 2025-06-18 of the MCP spec). An unknown resource is refused with
   * `invalid_target` — a token for an endpoint this server does not protect is a token for somebody else.
   */
  async resolveRequestedResource(requested: unknown): Promise<string | undefined> {
    if (requested === undefined || requested === null || requested === '') {
      return this.mcpResource();
    }
    const resource = normalizeMcpResource(requested);
    if (resource && (this.isMcpResource(resource) || this.registeredResources.has(resource))) {
      return resource;
    }
    const { InvalidTargetError } = await this.loadOAuthErrors();
    throw new InvalidTargetError('The requested resource is not served by this authorization server');
  }

  /**
   * Whether an access token may be used at `/ai/mcp` (12.10.0): one issued for it, or one from before 12.10.0 (no
   * audience). A token bound to another resource — a project's `@nestjs/mcp` endpoint — is refused here.
   */
  acceptsAudienceAtMcp(payload: AiMcpAccessTokenPayload): boolean {
    // A token from before 12.10.0 (no audience) stays valid here, and only here
    if (!payload.aud) {
      return true;
    }
    return this.isMcpResource(payload.aud);
  }

  /**
   * Whether an access token may be used at `resource` (12.10.0): its audience must be that resource. A token without
   * one was issued before 12.10.0 and is accepted at `/ai/mcp` only ({@link acceptsAudienceAtMcp}), never elsewhere.
   */
  acceptsAudience(payload: AiMcpAccessTokenPayload, resource: string | undefined): boolean {
    const target = normalizeMcpResource(resource);
    if (!target) {
      return false;
    }
    if (!payload.aud) {
      return this.isMcpResource(target);
    }
    // One endpoint under two routes (12.18.0): a token for either of them works at both
    if (this.isMcpResource(target) && this.isMcpResource(payload.aud)) {
      return true;
    }
    return normalizeMcpResource(payload.aud) === target;
  }

  /**
   * Verify a PKCE code verifier against a stored S256 challenge.
   */
  verifyPkce(verifier: string, challenge: string, method = 'S256'): boolean {
    if (!verifier || !challenge) {
      return false;
    }
    if (method !== 'S256') {
      // Only S256 is accepted (plain is insecure).
      return false;
    }
    const computed = createHash('sha256').update(verifier).digest('base64url');
    return this.safeEqual(computed, challenge);
  }

  /**
   * Generate a cryptographically secure random id/token.
   */
  generateId(bytes = 32): string {
    return randomBytes(bytes).toString('base64url');
  }

  // ===================================================================================================================
  // Stores (MongoDB)
  // ===================================================================================================================

  /**
   * Register a dynamic OAuth client.
   */
  async registerClient(client: AiMcpOAuthClient): Promise<AiMcpOAuthClient> {
    const sql = this.sqlStore(AI_MCP_OAUTH_CLIENT_MODEL);
    if (sql) {
      await sql.insert({ client, client_id: client.client_id, createdAt: new Date() });
    } else {
      await this.ensureIndexes();
      await this.db()
        .collection(this.clientsCollection)
        .insertOne({ ...client, createdAt: new Date() });
    }
    this.schedulePruneAbandonedClients();
    return client;
  }

  /** How old a registration that never led to a grant must be before it is removed (12.17.2): one day */
  protected abandonedClientAgeMs = 24 * 60 * 60 * 1000;

  /** The most registrations one prune looks at, so a large backlog shrinks over several runs instead of one long one */
  protected abandonedClientBatchSize = 500;

  /** When this process last pruned; at most once per hour, triggered by a registration */
  protected lastAbandonedClientPrune = 0;

  /**
   * Starts {@link pruneAbandonedClients} in the background, at most once per hour. A registration never waits for it,
   * and a failure costs nothing but a debug line: the clients stay until the next run.
   */
  protected schedulePruneAbandonedClients(): void {
    const now = Date.now();
    if (now - this.lastAbandonedClientPrune < 60 * 60 * 1000) {
      return;
    }
    this.lastAbandonedClientPrune = now;
    // Fire and forget: the chain ends in a catch, so this promise never rejects. Idle refresh tokens go first, so the
    // registrations they kept alive can go in the same run
    void this.pruneIdleRefreshTokens()
      .then(() => this.pruneAbandonedClients())
      .catch((error) => this.logger.debug(`Pruning abandoned MCP OAuth clients failed: ${(error as Error)?.message}`));
  }

  /** Whether {@link refreshTokenIdleMs} already reported an unreadable `ai.mcp.refreshTokenIdleDays` */
  protected warnedInvalidRefreshTokenIdleDays = false;

  /**
   * How long an MCP OAuth refresh token may lie unused before it is refused (12.19.0, `ai.mcp.refreshTokenIdleDays`,
   * default 30 days); `0` for no limit. An unreadable value is reported once and the default applies — never "unlimited".
   */
  protected refreshTokenIdleMs(): number {
    const { idleMs, invalid } = resolveMcpRefreshTokenIdleLifetime(
      ConfigService.get<unknown>('ai.mcp.refreshTokenIdleDays'),
    );
    if (invalid && !this.warnedInvalidRefreshTokenIdleDays) {
      this.warnedInvalidRefreshTokenIdleDays = true;
      this.logger.warn(
        'ai.mcp.refreshTokenIdleDays is not a number of days (or 0 / false for no limit); the default applies.',
      );
    }
    return idleMs;
  }

  /**
   * Whether a stored refresh token has been unused for longer than {@link refreshTokenIdleMs}. Every exchange issues a
   * new token, so its `createdAt` is the grant's last use. A token without a readable timestamp counts as idle: "no
   * timestamp" must never read as "valid for good".
   */
  protected isRefreshTokenIdle(record: { createdAt?: unknown }): boolean {
    const idleMs = this.refreshTokenIdleMs();
    if (!idleMs) {
      return false;
    }
    const created = record?.createdAt;
    const issued =
      created instanceof Date ? created.getTime() : typeof created === 'string' ? Date.parse(created) : Number.NaN;
    return !Number.isFinite(issued) || Date.now() - issued > idleMs;
  }

  /**
   * Removes refresh tokens unused for longer than {@link refreshTokenIdleMs} (12.19.0), at most
   * {@link abandonedClientBatchSize} per run. The token endpoint refuses them anyway; this keeps the store small and
   * lets {@link pruneAbandonedClients} remove the registrations they kept. Returns how many were removed.
   */
  async pruneIdleRefreshTokens(): Promise<number> {
    const idleMs = this.refreshTokenIdleMs();
    if (!idleMs) {
      return 0;
    }
    const cutoff = new Date(Date.now() - idleMs);
    const sql = this.sqlStore(AI_MCP_OAUTH_REFRESH_TOKEN_MODEL);
    const stale: unknown[] = sql
      ? (await sql.find({ createdAt: { $lt: cutoff } }, { limit: this.abandonedClientBatchSize })).map(
          (row: { token?: unknown }) => row.token,
        )
      : (
          await this.db()
            .collection(this.refreshCollection)
            .find({ createdAt: { $lt: cutoff } }, { projection: { token: 1 } })
            .limit(this.abandonedClientBatchSize)
            .toArray()
        ).map((doc: Record<string, unknown>) => doc.token);
    const tokens = stale.filter((token): token is string => typeof token === 'string' && token.length > 0);
    if (!tokens.length) {
      return 0;
    }
    const where = { createdAt: { $lt: cutoff }, token: { $in: tokens } };
    const removed = sql
      ? await sql.deleteMany(where)
      : (await this.db().collection(this.refreshCollection).deleteMany(where)).deletedCount;
    if (removed) {
      this.logger.debug(`Removed ${removed} MCP OAuth refresh token(s) unused for longer than the idle lifetime`);
    }
    return removed;
  }

  /**
   * Removes dynamically registered clients that never led to a grant (12.17.2): older than
   * {@link abandonedClientAgeMs}, without a refresh token and without a pending authorization code. Dynamic Client
   * Registration makes a client register anew for every fresh connection (Claude does), so abandoned sign-ins left one
   * record each, for good. A client with a refresh token stays — its user may still refresh. Returns how many were
   * removed.
   */
  async pruneAbandonedClients(): Promise<number> {
    const cutoff = new Date(Date.now() - this.abandonedClientAgeMs);
    const sql = this.sqlStore(AI_MCP_OAUTH_CLIENT_MODEL);
    const stale: unknown[] = sql
      ? (await sql.find({ createdAt: { $lt: cutoff } }, { limit: this.abandonedClientBatchSize })).map(
          (row: { client_id?: unknown }) => row.client_id,
        )
      : (
          await this.db()
            .collection(this.clientsCollection)
            .find({ createdAt: { $lt: cutoff } }, { projection: { client_id: 1 } })
            .limit(this.abandonedClientBatchSize)
            .toArray()
        ).map((doc: Record<string, unknown>) => doc.client_id);
    const ids = stale.filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (!ids.length) {
      return 0;
    }
    const refreshSql = this.sqlStore(AI_MCP_OAUTH_REFRESH_TOKEN_MODEL);
    const codeSql = this.sqlStore(AI_MCP_OAUTH_CODE_MODEL);
    const inUse = new Set<unknown>([
      ...(refreshSql
        ? await refreshSql.distinct('clientId', { clientId: { $in: ids } })
        : await this.db()
            .collection(this.refreshCollection)
            .distinct('clientId', { clientId: { $in: ids } })),
      ...(codeSql
        ? await codeSql.distinct('clientId', { clientId: { $in: ids } })
        : await this.db()
            .collection(this.codesCollection)
            .distinct('clientId', { clientId: { $in: ids } })),
    ]);
    const abandoned = ids.filter((id) => !inUse.has(id));
    if (!abandoned.length) {
      return 0;
    }
    const where = { client_id: { $in: abandoned }, createdAt: { $lt: cutoff } };
    const removed = sql
      ? await sql.deleteMany(where)
      : (await this.db().collection(this.clientsCollection).deleteMany(where)).deletedCount;
    if (removed) {
      this.logger.debug(`Removed ${removed} MCP OAuth client registration(s) that never led to a grant`);
    }
    return removed;
  }

  /**
   * Look up a registered client.
   *
   * Returns `client_secret` and `client_secret_expires_at` when present so the
   * SDK's `clientAuth` middleware can verify the secret on token-endpoint
   * requests (`if (client.client_secret) { …verify… }`). Public clients
   * (registered with `token_endpoint_auth_method: 'none'`) have no secret and
   * the verification branch is skipped — PKCE protects the auth-code flow.
   */
  async getClient(clientId: string): Promise<AiMcpOAuthClient | null> {
    const sql = this.sqlStore(AI_MCP_OAUTH_CLIENT_MODEL);
    const doc = sql
      ? (await sql.findOne({ client_id: clientId }))?.client
      : await this.db().collection(this.clientsCollection).findOne({ client_id: clientId });
    if (!doc) {
      return null;
    }
    return {
      client_id: doc.client_id,
      client_name: doc.client_name,
      client_secret: doc.client_secret,
      client_secret_expires_at: doc.client_secret_expires_at,
      redirect_uris: doc.redirect_uris,
      token_endpoint_auth_method: doc.token_endpoint_auth_method,
    };
  }

  /**
   * Persist an authorization code with its PKCE challenge, valid for `AI_MCP_OAUTH_CODE_TTL_SECONDS` (10 minutes).
   *
   * Issuing a code IS the authorization. While answering `/authorize` this refuses unless the
   * request is a POST — the user's approval of the consent form (see `assertCodeIssuanceAllowed`).
   */
  async saveAuthorizationCode(
    code: string,
    data: { clientId: string; codeChallenge: string; resource?: string; tenant?: string; userId: string },
  ): Promise<void> {
    assertCodeIssuanceAllowed();
    // The resource /authorize resolved (RFC 8707) — also for an overridden authorizeConsent() that does not pass it
    const resource = data.resource ?? authorizeRequest.getStore()?.resource;
    const record = {
      clientId: data.clientId,
      code,
      codeChallenge: data.codeChallenge,
      createdAt: new Date(),
      ...(resource ? { resource } : {}),
      // Only a grant for /ai/mcp carries a tenant: no other endpoint enforces the binding (bindsTenantFor())
      ...(typeof data.tenant === 'string' && this.bindsTenantFor(resource) ? { boundTenant: data.tenant } : {}),
      userId: data.userId,
    };
    const sql = this.sqlStore(AI_MCP_OAUTH_CODE_MODEL);
    if (sql) {
      await sql.insert(record);
      return;
    }
    await this.ensureIndexes();
    await this.db().collection(this.codesCollection).insertOne(record);
  }

  /**
   * Read an authorization code WITHOUT deleting it (for PKCE challenge lookup).
   */
  async getAuthorizationCode(
    code: string,
  ): Promise<{ clientId: string; codeChallenge: string; resource?: string; tenant?: string; userId: string } | null> {
    const sql = this.sqlStore(AI_MCP_OAUTH_CODE_MODEL);
    const doc = sql ? await sql.findOne({ code }) : await this.db().collection(this.codesCollection).findOne({ code });
    return this.liveCode(doc);
  }

  /**
   * Consume (read + delete) an authorization code. One-time use.
   *
   * With `clientId`, only a code issued to that client is consumed — atomically, like
   * {@link rotateRefreshToken}. Another client presenting it then finds nothing and leaves the code
   * for its owner, instead of deleting it first and comparing afterwards.
   */
  async consumeAuthorizationCode(
    code: string,
    clientId?: string,
  ): Promise<{ clientId: string; codeChallenge: string; resource?: string; tenant?: string; userId: string } | null> {
    const filter = clientId === undefined ? { code } : { clientId, code };
    const sql = this.sqlStore(AI_MCP_OAUTH_CODE_MODEL);
    // Deleted whatever its age: an expired code is refused AND gone, so it can never be presented again
    const doc = sql
      ? await sql.deleteOne(filter)
      : await this.db().collection(this.codesCollection).findOneAndDelete(filter);
    const value = (doc as any)?.value ?? doc; // driver version compatibility
    return this.liveCode(value);
  }

  /**
   * The code's data while it is younger than `AI_MCP_OAUTH_CODE_TTL_SECONDS`, `null` otherwise. Checked on every read:
   * MongoDB's TTL index removes an expired code only eventually (its monitor runs about once a minute, later under
   * load), and a SQL table has no TTL at all — the sweeper only keeps the table small.
   */
  protected liveCode(
    doc: any,
  ): { clientId: string; codeChallenge: string; resource?: string; tenant?: string; userId: string } | null {
    if (!doc) {
      return null;
    }
    const createdAt = doc.createdAt ? new Date(doc.createdAt).getTime() : NaN;
    if (!(Date.now() - createdAt <= AI_MCP_OAUTH_CODE_TTL_SECONDS * 1000)) {
      return null;
    }
    return {
      clientId: doc.clientId,
      codeChallenge: doc.codeChallenge,
      ...(doc.resource ? { resource: doc.resource } : {}),
      ...(typeof doc.boundTenant === 'string' ? { tenant: doc.boundTenant } : {}),
      userId: doc.userId,
    };
  }

  /**
   * Issue a refresh token for a user + client.
   */
  async issueRefreshToken(userId: string, clientId: string, resource?: string, tenant?: string): Promise<string> {
    const token = this.generateId();
    const record = {
      ...(typeof tenant === 'string' ? { boundTenant: tenant } : {}),
      clientId,
      createdAt: new Date(),
      ...(resource ? { resource } : {}),
      token,
      userId,
    };
    const sql = this.sqlStore(AI_MCP_OAUTH_REFRESH_TOKEN_MODEL);
    if (sql) {
      await sql.insert(record);
      return token;
    }
    await this.ensureIndexes();
    await this.db().collection(this.refreshCollection).insertOne(record);
    return token;
  }

  /**
   * Rotate a refresh token: validate, delete, issue a new one. Returns the user/client.
   *
   * The `clientId` parameter is REQUIRED — refresh tokens are bound to the
   * issuing client per OAuth 2.1 §4.13.2 / §7.4. Looking up the token alone
   * would let a different client present a stolen refresh token and obtain an
   * access token for the original user's subject (impersonation). The
   * `findOneAndDelete({ token, clientId })` query enforces the binding atomically.
   */
  async rotateRefreshToken(
    token: string,
    clientId: string,
    requestedResource?: string,
  ): Promise<{ clientId: string; newToken: string; resource?: string; tenant?: string; userId: string } | null> {
    if (!token || !clientId) {
      return null;
    }
    const sql = this.sqlStore(AI_MCP_OAUTH_REFRESH_TOKEN_MODEL);
    // RFC 8707: a refresh token issues tokens for the resource its grant was bound to — a token from before 12.10.0
    // (none) for /ai/mcp only. Checked BEFORE the rotation, so a request for another resource costs the client nothing.
    const current: any = sql
      ? await sql.findOne({ clientId, token })
      : await this.db().collection(this.refreshCollection).findOne({ clientId, token });
    if (!current) {
      return null;
    }
    // An idle grant ends (12.19.0, `ai.mcp.refreshTokenIdleDays`): deleted, so the stale token cannot be tried again,
    // and the client signs in anew. Checked before anything else, a token nobody used for weeks decides nothing
    if (this.isRefreshTokenIdle(current)) {
      await (sql
        ? sql.deleteOne({ clientId, token })
        : this.db().collection(this.refreshCollection).deleteOne({ clientId, token }));
      return null;
    }
    const resource = normalizeMcpResource(current.resource) ?? this.mcpResource();
    const requested = normalizeMcpResource(requestedResource);
    if (requested && requested !== resource) {
      const { InvalidTargetError } = await this.loadOAuthErrors();
      throw new InvalidTargetError('This refresh token was not issued for the requested resource');
    }
    // An unbound grant (from before 12.17.0, or issued while the binding was off) gets the tenant the consent page would
    // bind without asking. Decided BEFORE the rotation: a lookup that fails must not consume the presented token.
    const adopted =
      typeof current.boundTenant === 'string' || !this.bindsTenantFor(resource)
        ? undefined
        : await this.tenantForUnboundGrant(current.userId);
    const doc = sql
      ? await sql.deleteOne({ clientId, token })
      : await this.db().collection(this.refreshCollection).findOneAndDelete({ clientId, token });
    const value = (doc as any)?.value ?? doc;
    if (!value) {
      return null;
    }
    // The tenant binding travels with the grant (12.17.0); an unbound one takes what tenantForUnboundGrant() decided
    const tenant = typeof value.boundTenant === 'string' ? value.boundTenant : adopted;
    const newToken = await this.issueRefreshToken(value.userId, value.clientId, resource, tenant);
    return {
      clientId: value.clientId,
      newToken,
      ...(resource ? { resource } : {}),
      ...(tenant !== undefined ? { tenant } : {}),
      userId: value.userId,
    };
  }

  /**
   * Whether the user of a grant (authorization code or refresh token) may use MCP — {@link checkMcpAccess} with the
   * roles {@link loadUser} reads. A user it cannot load is checked with no roles: without `ai.mcp.roles` that admits as
   * before (`/ai/mcp` then answers 401 for the token), with it the grant is refused.
   */
  protected async grantMayUseMcp(userId: string): Promise<boolean> {
    const user = (await this.loadUser(userId)) ?? { id: userId, roles: [] };
    return this.checkMcpAccess(user);
  }

  /** Delete a refresh token, e.g. the one a rotation issued for a user who may no longer use MCP. */
  protected async revokeRefreshToken(token: string): Promise<void> {
    const sql = this.sqlStore(AI_MCP_OAUTH_REFRESH_TOKEN_MODEL);
    if (sql) {
      await sql.deleteOne({ token });
      return;
    }
    await this.db().collection(this.refreshCollection).deleteOne({ token });
  }

  /**
   * Load the minimal user shape ({ id, roles }) for a verified OAuth subject from
   * the `users` collection (read-only). Enough for tool role-filtering + ownership.
   */
  async loadUser(userId: string): Promise<{ id: string; roles: string[] } | null> {
    try {
      // With Better-Auth on SQL the subject is the row id of the `users` table there — a MongoDB `users` collection is
      // empty, or a stale copy whose roles were revoked long ago
      const sql = getBetterAuthSqlStore();
      if (sql) {
        const row = await sql.findUser({ id: userId }, ['roles']);
        return row ? { id: userId, roles: Array.isArray(row.roles) ? row.roles : [] } : null;
      }
      const query = isValidObjectId(userId) ? { _id: newObjectId(userId) } : { _id: userId as any };
      const doc = await this.db()
        .collection('users')
        .findOne(query, { projection: { roles: 1 } });
      if (!doc) {
        return null;
      }
      return { id: userId, roles: Array.isArray(doc.roles) ? doc.roles : [] };
    } catch (error) {
      // An unreachable database is not "no such user": read as one, `/ai/mcp` answered 401 and a refresh under
      // `ai.mcp.roles` was refused for good (12.17.0)
      rethrowDatabaseOutage(error);
      return null;
    }
  }

  /**
   * Build an SDK-compatible `OAuthServerProvider` from the primitives + stores.
   *
   * The machine-to-machine methods (clients store, PKCE challenge lookup, code +
   * refresh exchange, access-token verification) are fully implemented. The
   * interactive {@link authorizeConsent} (browser login/consent) is overridable —
   * a consumer wires it to its own login + consent UI (see INTEGRATION-CHECKLIST).
   */
  buildOAuthProvider(accessTtlSeconds = 3600): Record<string, any> {
    return {
      authorize: async (client: any, params: any, res: any) => {
        // An API token (or its signed assertion) must never approve an OAuth consent. The consent mints
        // an MCP access token with the FULL rights of its user, which would lift a scope-limited user
        // token out of every restriction it carries — and a tenant token has no user to consent for at
        // all. This route is an Express router outside the Nest guards, so the deny-by-default of
        // @ApiTokenScopes() does not reach it; the check sits here rather than in authorizeConsent()
        // so an override of that method cannot drop it.
        if (getApiTokenContext(res?.req?.user)) {
          const { AccessDeniedError } = await this.loadOAuthErrors();
          throw new AccessDeniedError('An API token cannot authorize an OAuth client');
        }
        // Lets saveAuthorizationCode() refuse a code issued on GET — here, not in authorizeConsent(),
        // so an override cannot drop it.
        const method = String(res?.req?.method ?? '').toUpperCase();
        // RFC 8707: the resource the code (and every token from it) is bound to. An unknown one is answered HERE with
        // 400 — thrown, the SDK would send it to the client's self-registered redirect URI before any sign-in, and
        // /authorize would be the open redirect 12.3.0 closed (RFC 9700 §4.11.2)
        let resource: string | undefined;
        try {
          resource = await this.resolveRequestedResource(params?.resource);
        } catch (error) {
          const body =
            typeof (error as { toResponseObject?: unknown })?.toResponseObject === 'function'
              ? (error as { toResponseObject(): Record<string, unknown> }).toResponseObject()
              : { error: 'invalid_target', error_description: (error as Error)?.message };
          res.status(400).json(body);
          return;
        }
        return authorizeRequest.run({ method, resource }, () => this.authorizeConsent(client, params, res));
      },
      challengeForAuthorizationCode: async (_client: any, authorizationCode: string) => {
        const stored = await this.getAuthorizationCode(authorizationCode);
        return stored?.codeChallenge ?? '';
      },
      clientsStore: {
        // A URL client id names a Client ID Metadata Document (12.18.0) — fetched, never stored; any other is registered
        getClient: async (clientId: string) =>
          this.clientMetadataDocumentsEnabled() && looksLikeMcpClientMetadataUrl(clientId)
            ? await this.resolveClientMetadataDocument(clientId)
            : this.getClient(clientId),
        registerClient: (client: AiMcpOAuthClient) => this.registerClient(client),
      },
      exchangeAuthorizationCode: async (
        client: any,
        authorizationCode: string,
        _codeVerifier?: string,
        _redirectUri?: string,
        requestedResource?: URL,
      ) => {
        // A resource named here must be one this server serves, and the one the code was bound to (RFC 8707)
        const requested = requestedResource ? await this.resolveRequestedResource(requestedResource) : undefined;
        const peeked = requested ? await this.getAuthorizationCode(authorizationCode) : null;
        if (requested && peeked && (normalizeMcpResource(peeked.resource) ?? this.mcpResource()) !== requested) {
          const { InvalidTargetError } = await this.loadOAuthErrors();
          throw new InvalidTargetError('The authorization code was not issued for the requested resource');
        }
        const stored = await this.consumeAuthorizationCode(authorizationCode, String(client?.client_id ?? ''));
        if (!stored || stored.clientId !== client?.client_id) {
          const { InvalidGrantError } = await this.loadOAuthErrors();
          throw new InvalidGrantError(
            'Authorization code is invalid, expired, already used or issued to another client',
          );
        }
        // The right may have been withdrawn between the consent and this exchange
        if (!(await this.grantMayUseMcp(stored.userId))) {
          const { InvalidGrantError } = await this.loadOAuthErrors();
          throw new InvalidGrantError('This account may not use MCP');
        }
        // A code from before 12.10.0 carries no resource: it is bound to /ai/mcp from here on
        const resource = normalizeMcpResource(stored.resource) ?? requested ?? this.mcpResource();
        return {
          access_token: this.signAccessToken(stored.userId, stored.clientId, accessTtlSeconds, resource, stored.tenant),
          expires_in: accessTtlSeconds,
          refresh_token: await this.issueRefreshToken(stored.userId, stored.clientId, resource, stored.tenant),
          token_type: 'Bearer',
        };
      },
      exchangeRefreshToken: async (client: any, refreshToken: string, _scopes?: string[], requestedResource?: URL) => {
        // Bind the rotating refresh token to the calling client (OAuth 2.1
        // §4.13.2 / §7.4). Without this check, a different client could present
        // a stolen refresh token and obtain an access token for the original
        // user's subject. `rotateRefreshToken` enforces the binding atomically
        // via `findOneAndDelete({ token, clientId })`.
        const callerClientId = client?.client_id;
        if (!callerClientId) {
          const { InvalidClientError } = await this.loadOAuthErrors();
          throw new InvalidClientError('Unknown client');
        }
        if (requestedResource) {
          await this.resolveRequestedResource(requestedResource);
        }
        const rotated = await this.rotateRefreshToken(refreshToken, callerClientId, requestedResource?.href);
        if (!rotated) {
          // invalid_grant is the one answer on which an MCP client discards its stored tokens and asks
          // the user to sign in again — see loadOAuthErrors().
          const { InvalidGrantError } = await this.loadOAuthErrors();
          throw new InvalidGrantError('Refresh token is invalid, expired, already used or issued to another client');
        }
        // A grant issued before the right was withdrawn must not refresh forever: refuse, and revoke the token the
        // rotation just issued, so the client is left with nothing to present again
        if (!(await this.grantMayUseMcp(rotated.userId))) {
          await this.revokeRefreshToken(rotated.newToken);
          const { InvalidGrantError } = await this.loadOAuthErrors();
          throw new InvalidGrantError('This account may not use MCP');
        }
        // A grant bound to a tenant its user can no longer enter (membership removed, tenant deactivated) ends here:
        // invalid_grant makes the client ask the user to connect again and choose anew (12.17.0)
        if (rotated.tenant) {
          const user = (await this.loadUser(rotated.userId)) ?? { id: rotated.userId, roles: [] };
          if (!(await this.boundTenantReachable(user, rotated.tenant))) {
            await this.revokeRefreshToken(rotated.newToken);
            const { InvalidGrantError } = await this.loadOAuthErrors();
            throw new InvalidGrantError('The tenant this connection is bound to is no longer available');
          }
        }
        return {
          access_token: this.signAccessToken(
            rotated.userId,
            rotated.clientId,
            accessTtlSeconds,
            rotated.resource,
            rotated.tenant,
          ),
          expires_in: accessTtlSeconds,
          refresh_token: rotated.newToken,
          token_type: 'Bearer',
        };
      },
      verifyAccessToken: async (token: string) => {
        const payload = this.verifyAccessToken(token);
        if (!payload) {
          const { InvalidTokenError } = await this.loadOAuthErrors();
          throw new InvalidTokenError('Invalid or expired access token');
        }
        // `expiresAt` is part of the SDK's AuthInfo contract: its bearer middleware refuses a token without one.
        return {
          clientId: payload.cid,
          expiresAt: payload.exp,
          extra: { userId: payload.sub },
          ...(payload.aud ? { resource: new URL(payload.aud) } : {}),
          scopes: [],
          token,
        };
      },
    };
  }

  /** Lifetime of a consent form's CSRF token, in seconds — the TTL of an authorization code. */
  protected readonly consentTokenTtlSeconds = 600;

  /**
   * The interactive authorize/consent step — built in since 11.43.0.
   *
   * - nobody signed in → the sign-in view: e-mail + password and the two-factor step against
   *   Better-Auth on this origin, then a reload of this very request; passkey / social login via the
   *   app's login page (`ai.mcp.oauthLoginUrl`, else `<appUrl>/auth/login`).
   * - signed in, GET → the consent view: which client, where the code goes, Allow / Deny, with a
   *   CSRF token bound to user, client, redirect URI and PKCE challenge.
   * - signed in, POST with Allow and a valid token → the code is issued, the browser goes to
   *   `redirect_uri?code=…&state=…`. Deny with a valid token → `access_denied`. A stale token shows the
   *   form again; a foreign or tampered one too, and decides nothing.
   * - an error before this method runs (a malformed request) is answered with 400, never sent to the
   *   client's redirect URI — `mountAiMcpOAuthRouter()` guards `/authorize` (RFC 9700 §4.11.2).
   *
   * The signed-in user is whoever the Better-Auth middleware put on the request (session cookie or
   * bearer). An API token never gets here — `buildOAuthProvider().authorize` refuses it first — and a
   * code issued on GET is refused by `assertCodeIssuanceAllowed`.
   *
   * Override for a consent UI of your own (register the subclass via
   * `CoreModule.forRoot(env, { ai: { mcpOAuthService } })`), or override {@link renderConsentPage}
   * to only restyle this one. An own implementation must keep the same shape — a signed-in session
   * is not consent — and refuse with a class from {@link loadOAuthErrors}: any other error reaches
   * the client as `server_error`.
   */
  protected async authorizeConsent(client: any, params: any, res: any): Promise<void> {
    const req = res?.req;
    const user = await this.consentUser(req);
    // Before the form and before any decision: a user who may not use MCP gets neither a form nor a code
    if (user && !(await this.checkMcpAccess(user, req))) {
      return this.sendConsentNotice(res, this.consentRefusal(req));
    }
    const decision = req?.method === 'POST' ? req.body?.[MCP_OAUTH_CONSENT_DECISION_FIELD] : undefined;
    // What the connection can be bound to (12.17.0); undefined while the binding is off
    const tenantChoices =
      user && this.tenantBindingEnabled() && this.bindsTenantFor(authorizeRequest.getStore()?.resource)
        ? await this.consentTenantChoices(user, req)
        : undefined;

    let notice: IMcpOAuthConsentView['notice'];
    if (user && (decision === 'approve' || decision === 'deny')) {
      const binding: IAiMcpOAuthConsentBinding = {
        clientId: String(client.client_id),
        codeChallenge: String(params.codeChallenge),
        redirectUri: String(params.redirectUri),
        userId: user.id,
      };
      // Deny needs the token as Allow does: it sends the browser to the client's redirect URI, and without the token a
      // cross-site POST could do that for a signed-in user whose session cookie is `SameSite=None`
      const verdict = this.verifyConsentToken(req.body?.[MCP_OAUTH_CONSENT_TOKEN_FIELD], binding);
      if (verdict === 'valid' && decision === 'deny') {
        const { AccessDeniedError } = await this.loadOAuthErrors();
        throw new AccessDeniedError('The user denied access');
      }
      const tenant =
        verdict === 'valid' && tenantChoices
          ? this.chosenConsentTenant(tenantChoices, req.body?.[MCP_OAUTH_CONSENT_TENANT_FIELD])
          : undefined;
      if (verdict === 'valid' && tenantChoices && tenant === undefined) {
        notice = 'tenant';
      } else if (verdict === 'valid') {
        const code = this.generateId();
        await this.saveAuthorizationCode(code, {
          clientId: binding.clientId,
          codeChallenge: binding.codeChallenge,
          ...(tenant !== undefined ? { tenant } : {}),
          userId: binding.userId,
        });
        const target = new URL(binding.redirectUri);
        target.searchParams.set('code', code);
        if (params.state) {
          target.searchParams.set('state', params.state);
        }
        res.redirect(302, target.href);
        return;
      }
      if (verdict === 'expired') {
        notice = 'expired';
      } else if (verdict !== 'valid') {
        this.logger.warn(
          `MCP OAuth consent for client ${binding.clientId} carried an invalid token (forged, tampered, or from ` +
            'another session); neither approved nor denied, the form is shown again.',
        );
      }
    }

    const view = this.buildConsentView(req, client, params, user, notice);
    if (tenantChoices?.length) {
      view.tenants = tenantChoices;
    }
    res.status(200);
    setConsentPageHeaders(res, view.nonce);
    res.send(this.renderConsentPage(view));
  }

  /**
   * The tenant the consent form came back with, as a choice from `choices` — `undefined` when none was made. No choice
   * to make binds without asking: the only tenant, or `''` (no tenant) for a user with neither a membership nor a
   * global role. The form value of "no tenant" is {@link MCP_OAUTH_CONSENT_NO_TENANT}.
   */
  protected chosenConsentTenant(choices: IMcpOAuthConsentTenantChoice[], raw: unknown): string | undefined {
    if (!choices.length) {
      return '';
    }
    if (choices.length === 1) {
      return choices[0].id;
    }
    if (typeof raw !== 'string') {
      return undefined;
    }
    const id = raw === MCP_OAUTH_CONSENT_NO_TENANT ? '' : raw;
    return choices.some((choice) => choice.id === id) ? id : undefined;
  }

  /** Renders the consent page. Override to restyle it; keep every dynamic value escaped. */
  protected renderConsentPage(view: IMcpOAuthConsentView): string {
    return renderMcpOAuthConsentPage(view);
  }

  /**
   * Answers the consent route with a notice page instead of the consent form — for a decision a project makes in its own
   * {@link authorizeConsent} before calling `super`, e.g. while it takes no new MCP connections:
   *
   * ```typescript
   * protected override async authorizeConsent(client: any, params: any, res: any): Promise<void> {
   *   if (await this.maintenance.isActive()) {
   *     return this.sendConsentNotice(res, { message: 'Please try again in an hour.', status: 503, title: 'Maintenance' });
   *   }
   *   return super.authorizeConsent(client, params, res);
   * }
   * ```
   *
   * The framework sets the status (default 403), a fresh nonce and the consent page's security headers (CSP,
   * `frame-ancestors 'none'`, `X-Frame-Options`, `no-store`), so they keep receiving its fixes; the project supplies
   * plain text. The page shows the signed-in account with "use another account" and issues nothing: no code, no
   * redirect — the MCP client keeps waiting until the user signs in with another account or closes the window.
   * Restyle it through {@link renderConsentNoticePage}.
   *
   * Not for deciding who may use MCP: a refusal here stops a new OAuth grant only, while `/ai/mcp` also accepts the
   * user's own session token or JWT as bearer, which never passes `/authorize`. That rule is `ai.mcp.roles` or an
   * overridden {@link mayUseMcp}, which the framework checks on `/ai/mcp`, here and on `/token` alike (and answers here
   * with this page, worded by {@link consentRefusal}).
   */
  protected async sendConsentNotice(res: any, notice: IMcpOAuthConsentNotice): Promise<void> {
    const req = res?.req;
    const user = await this.consentUser(req);
    const requested = notice.status;
    const status =
      typeof requested === 'number' && Number.isInteger(requested) && requested >= 400 && requested <= 599
        ? requested
        : 403;
    if (requested !== undefined && status !== requested) {
      this.logger.warn(`MCP OAuth consent notice: status ${requested} is not between 400 and 599, sending 403.`);
    }
    if (notice.link && !consentNoticeLinkHref(notice.link.href)) {
      this.logger.warn(
        'MCP OAuth consent notice: the link is neither an absolute http(s) URL nor a path on this origin, left out.',
      );
    }
    const view: IMcpOAuthConsentNoticeView = {
      appHost: this.consentAppHost(),
      authBasePath: notice.switchAccount === false ? undefined : this.consentAuthBasePath(),
      link: notice.link,
      locale:
        notice.locale === 'de' || notice.locale === 'en'
          ? notice.locale
          : mcpOAuthConsentLocale(req?.headers?.['accept-language']),
      message: (Array.isArray(notice.message) ? notice.message : [notice.message]).map((paragraph) =>
        String(paragraph ?? ''),
      ),
      nonce: randomBytes(16).toString('base64'),
      title: String(notice.title ?? ''),
      user: user ? { email: user.email, name: user.name } : undefined,
    };
    res.status(status);
    setConsentPageHeaders(res, view.nonce);
    res.send(this.renderConsentNoticePage(view));
  }

  /**
   * Renders the notice page of {@link sendConsentNotice}. Override to change its wording or look via
   * `renderMcpOAuthConsentNoticePage(view, { texts, styles })`; keep every dynamic value escaped.
   */
  protected renderConsentNoticePage(view: IMcpOAuthConsentNoticeView): string {
    return renderMcpOAuthConsentNoticePage(view);
  }

  /**
   * The notice the consent route answers a signed-in user {@link mayUseMcp} refuses with (403). Override to change its
   * wording; its look changes through {@link renderConsentNoticePage}.
   */
  protected consentRefusal(req: any): IMcpOAuthConsentNotice {
    const locale = mcpOAuthConsentLocale(req?.headers?.['accept-language']);
    return { ...mcpOAuthConsentRefusalTexts(locale), locale, status: 403 };
  }

  /**
   * The user the consent is given for: whoever the Better-Auth middleware put on the request — or,
   * where it did not run, the session the request carries. Nest registers that middleware below a
   * global prefix, while the OAuth router sits at the root, so under `setGlobalPrefix()` it never
   * sees `/authorize`; the session is then resolved the way the middleware resolves it (bearer, then
   * session cookie). Never an API token — those carry their own, narrower rights.
   */
  protected async consentUser(
    req: any,
  ): Promise<{ email?: string; id: string; name?: string; roles?: string[] } | undefined> {
    const toConsentUser = (user: any) =>
      user?.id && !getApiTokenContext(user)
        ? {
            email: user.email,
            id: String(user.id),
            name: user.name,
            roles: Array.isArray(user.roles) ? user.roles : undefined,
          }
        : undefined;
    if (req?.user?.id) {
      return toConsentUser(req.user);
    }
    const tokenService = getBetterAuthTokenService();
    if (!tokenService || !req || hasApiTokenCredential(req)) {
      return undefined;
    }
    try {
      const { token } = tokenService.extractTokenFromRequest(req);
      return token ? toConsentUser(await tokenService.verifyAndLoadUser(token)) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Builds what the page shows. */
  protected buildConsentView(
    req: any,
    client: any,
    params: any,
    user: { email?: string; id: string; name?: string } | undefined,
    notice?: IMcpOAuthConsentView['notice'],
  ): IMcpOAuthConsentView {
    const redirect = new URL(String(params.redirectUri));
    const oauthParams: Record<string, string> = {
      client_id: String(client.client_id),
      code_challenge: String(params.codeChallenge),
      code_challenge_method: 'S256',
      redirect_uri: String(params.redirectUri),
      response_type: 'code',
    };
    if (params.state) {
      oauthParams.state = String(params.state);
    }
    if (Array.isArray(params.scopes) && params.scopes.length) {
      oauthParams.scope = params.scopes.join(' ');
    }
    if (params.resource) {
      oauthParams.resource = String(params.resource.href ?? params.resource);
    }
    return {
      appHost: this.consentAppHost(),
      authBasePath: this.consentAuthBasePath(),
      client: {
        // A metadata document's client_name is whatever its author wrote: its domain says who is asking (12.18.0)
        ...(looksLikeMcpClientMetadataUrl(client.client_id) && URL.canParse(client.client_id)
          ? { host: new URL(client.client_id).host }
          : {}),
        id: String(client.client_id),
        name: client.client_name,
      },
      csrfToken: user
        ? this.signConsentToken({
            clientId: oauthParams.client_id,
            codeChallenge: oauthParams.code_challenge,
            redirectUri: oauthParams.redirect_uri,
            userId: user.id,
          })
        : undefined,
      locale: mcpOAuthConsentLocale(req?.headers?.['accept-language']),
      loginUrl: user ? undefined : this.consentLoginUrl(req),
      nonce: randomBytes(16).toString('base64'),
      notice,
      oauthParams,
      redirect: { host: redirect.host, loopback: ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname) },
      user: user ? { email: user.email, name: user.name } : undefined,
    };
  }

  /** Better-Auth's base path for the consent pages' sign-in and sign-out; `undefined` when Better-Auth is not active. */
  protected consentAuthBasePath(): string | undefined {
    return getBetterAuthTokenService()
      ? getMountedMcpOAuth()?.authBasePath || ConfigService.get<string>('betterAuth.basePath') || '/iam'
      : undefined;
  }

  /** The host users know the application by: the app's, else the server's. */
  protected consentAppHost(): string {
    for (const url of [resolveAppUrlFromConfig(ConfigService), getMountedMcpOAuth()?.baseUrl]) {
      try {
        if (url) {
          return new URL(url).host;
        }
      } catch {
        // not a URL — try the next one
      }
    }
    return '';
  }

  /**
   * The app's login page, for sign-in methods the consent page does not offer (passkey, social
   * login). `ai.mcp.oauthLoginUrl` wins; a `{returnTo}` in it is replaced by this `/authorize`
   * request's URL, for a login page that sends the user back by itself. Default:
   * `<appUrl>/auth/login`, opened next to the consent page.
   */
  protected consentLoginUrl(req: any): IMcpOAuthConsentView['loginUrl'] {
    const configured = ConfigService.get<unknown>('ai.mcp.oauthLoginUrl');
    const appUrl = resolveAppUrlFromConfig(ConfigService);
    const template =
      typeof configured === 'string' && configured.trim()
        ? configured.trim()
        : appUrl
          ? `${appUrl.replace(/\/$/, '')}/auth/login`
          : undefined;
    if (!template) {
      return undefined;
    }
    const returnsHere = template.includes('{returnTo}');
    const base = getMountedMcpOAuth()?.baseUrl;
    const returnTo = returnsHere && base && req?.originalUrl ? new URL(String(req.originalUrl), `${base}/`).href : '';
    try {
      const href = new URL(template.replace('{returnTo}', () => encodeURIComponent(returnTo))).href;
      return /^https?:/.test(href) ? { href, returnsHere } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Signs a consent form's CSRF token: `<exp>.<hmac>` over the binding and the expiry. */
  protected signConsentToken(binding: IAiMcpOAuthConsentBinding): string {
    const exp = Math.floor(Date.now() / 1000) + this.consentTokenTtlSeconds;
    return `${exp}.${this.hmac(consentTokenPayload(binding, exp))}`;
  }

  /**
   * Checks a consent form's CSRF token against the binding of THIS request. The signature is
   * checked first, so `expired` is only ever said of a token this server issued for this binding.
   */
  protected verifyConsentToken(token: unknown, binding: IAiMcpOAuthConsentBinding): 'expired' | 'invalid' | 'valid' {
    if (typeof token !== 'string') {
      return 'invalid';
    }
    const parts = token.split('.');
    const exp = Number(parts[0]);
    if (parts.length !== 2 || !Number.isSafeInteger(exp) || !parts[1]) {
      return 'invalid';
    }
    if (!this.safeEqual(parts[1], this.hmac(consentTokenPayload(binding, exp)))) {
      return 'invalid';
    }
    return exp > Math.floor(Date.now() / 1000) ? 'valid' : 'expired';
  }

  /**
   * The SDK's OAuth error classes, for every refusal the provider reports.
   *
   * The SDK's handlers decide the HTTP answer with `instanceof OAuthError`; anything else becomes
   * `500 server_error`. That is more than a wrong status: an MCP client discards its stored tokens
   * only on `invalid_grant`. A refused refresh token answered with a 500 made it keep the dead
   * token, retry the refresh, and never ask the user to sign in again.
   *
   * Imported lazily, like every other use of the SDK in this module and the same way
   * `mountAiMcpOAuth()` imports the router, so both resolve the same build of the SDK: a class
   * from its other build (CJS vs. ESM) would fail that `instanceof` just like a plain `Error`.
   */
  protected loadOAuthErrors(): Promise<IMcpOAuthErrorClasses> {
    return import('@modelcontextprotocol/sdk/server/auth/errors.js');
  }

  // ===================================================================================================================
  // Helpers
  // ===================================================================================================================

  /**
   * Compute the HMAC-SHA256 of a payload string (base64url).
   */
  protected hmac(payloadStr: string): string {
    return createHmac('sha256', this.getSecret()).update(payloadStr).digest('base64url');
  }

  /**
   * Constant-time string comparison (avoids timing attacks on token/PKCE checks).
   */
  protected safeEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) {
      return false;
    }
    return timingSafeEqual(bufA, bufB);
  }

  /**
   * Resolve the HMAC secret (same sources as AiCryptoService; dedicated override
   * via `ai.mcp.oauthSecret`).
   */
  protected getSecret(): string {
    const raw = this.resolveSecret();
    if (!raw && !this.allowsDevelopmentSecret()) {
      // The boot check (assertProductionSafe) normally stops this earlier. This is the backstop for
      // a path that skipped it, e.g. a subclass whose onModuleInit() does not call super: signing
      // with the public default below would make every token forgeable.
      throw new Error(
        'AI MCP OAuth signing secret is not configured outside local / ci / e2e; refusing to sign or verify ' +
          'tokens with the public development default. Set ai.mcp.oauthSecret (or ai.encryptionSecret / ' +
          'NSC__AI__ENCRYPTION_SECRET / SECRETS_ENCRYPTION_KEY).',
      );
    }
    if (!raw) {
      if (!this.warnedSecret) {
        this.logger.warn(
          'No AI MCP OAuth secret set — using an insecure development default. Set ai.mcp.oauthSecret ' +
            '(or ai.encryptionSecret / NSC__AI__ENCRYPTION_SECRET) to a random 32+ char value in production.',
        );
        this.warnedSecret = true;
      }
      return 'lt-nest-server-ai-mcp-oauth-dev-only-insecure-default';
    }
    return raw;
  }

  /**
   * Native MongoDB database handle.
   */
  protected db() {
    if (!this.connection.db) {
      throw new Error('MongoDB connection not available for MCP OAuth');
    }
    return this.connection.db;
  }

  /**
   * Ensure TTL + unique indexes on the OAuth collections (once).
   */
  protected async ensureIndexes(): Promise<void> {
    if (this.indexesEnsured) {
      return;
    }
    try {
      await this.db().collection(this.clientsCollection).createIndex({ client_id: 1 }, { unique: true });
      // Removes expired codes eventually; their expiry itself is checked on every read (liveCode)
      await this.db()
        .collection(this.codesCollection)
        .createIndex({ createdAt: 1 }, { expireAfterSeconds: AI_MCP_OAUTH_CODE_TTL_SECONDS });
      await this.db().collection(this.codesCollection).createIndex({ code: 1 }, { unique: true });
      await this.db().collection(this.refreshCollection).createIndex({ token: 1 }, { unique: true });
      // Only now: a failed attempt is retried with the next write instead of never again
      this.indexesEnsured = true;
    } catch (err) {
      if (!this.warnedIndexes) {
        this.warnedIndexes = true;
        this.logger.warn(`Could not ensure MCP OAuth indexes: ${(err as Error).message}`);
      }
    }
  }

  /**
   * The store of an OAuth model when it is routed to a SQL source; `undefined` keeps the native MongoDB collections.
   * The models are registered by `CoreAiModule` through `CorePersistenceModule.forFeature()`.
   */
  protected sqlStore(modelName: string): DataStore<any> | undefined {
    const store = getModelStore(this.connection, modelName);
    return store && !store.capabilities.mongoosePopulate ? store : undefined;
  }
}

/** Sets the consent pages' security headers on a response — the one place both pages get them from. */
function setConsentPageHeaders(res: any, nonce: string): void {
  for (const [name, value] of Object.entries(mcpOAuthConsentHeaders(nonce))) {
    res.setHeader(name, value);
  }
}

/**
 * `ai.mcp.roles`, resolved: `undefined` when unset, else the role names (an array, or a comma-separated string as an
 * `NSC__AI__MCP__ROLES` variable delivers it). Throws on a value that names no role or a system role: a
 * misconfiguration of an access rule must stop the boot, never read as "everyone may".
 */
function resolveMcpAccessRoles(mcp: unknown): string[] | undefined {
  const value = mcp && typeof mcp === 'object' ? (mcp as { roles?: unknown }).roles : undefined;
  if (value === undefined || value === null) {
    return undefined;
  }
  const entries: unknown[] | undefined =
    typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : undefined;
  const roles = entries?.map((role) => (typeof role === 'string' ? role.trim() : ''));
  if (!roles?.length || roles.some((role) => !role)) {
    throw new Error(
      'ai.mcp.roles must name at least one role (an array of role names, or a comma-separated string) and no ' +
        'empty entry. Remove it to let every signed-in user use MCP.',
    );
  }
  const systemRoles = roles.filter((role) => looksLikeSystemRole(role));
  if (systemRoles.length) {
    throw new Error(
      `ai.mcp.roles names system roles (${systemRoles.join(', ')}), which no user holds. List real roles, remove ` +
        'ai.mcp.roles to let every signed-in user use MCP, or override mayUseMcp() for any other rule.',
    );
  }
  return roles;
}
