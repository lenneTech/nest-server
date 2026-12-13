import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { GqlExecutionContext } from '@nestjs/graphql';
import { InjectModel } from '../../common/persistence/mongo/mongoose-compat.js';
import type { Model } from 'mongoose';
import { firstValueFrom, isObservable } from 'rxjs';

import { RoleEnum } from '../../common/enums/role.enum.js';
import { ROLE_GUARD } from '../auth/guards/role-guard.token.js';
import { isAgentCallContext, resolveGuardRequest } from '../../common/helpers/execution-context-request.helper.js';
import { resolveRouteRoles } from '../../common/helpers/route-roles.helper.js';
import { grantsSelf } from '../../common/helpers/route-self.helper.js';
import {
  revalidateAllWsConnections,
  revalidateWsConnectionsForTenant,
  revalidateWsConnectionsOf,
} from '../../common/helpers/graphql-ws-connection.helper.js';
import { DataSourceConfigError } from '../../common/persistence/data-source.config.js';
import type { DataStore } from '../../common/persistence/data-store.interface.js';
import { getStoreToken } from '../../common/persistence/persistence.tokens.js';
import { getSyncAccessListener } from '../../common/persistence/sync-access.registry.js';
import type { IServerOptions } from '../../common/interfaces/server-options.interface.js';
import { ConfigService } from '../../common/services/config.service.js';
import { ResolvedTenantContext, setTenantContextResolver } from '../../common/services/core-tenant-context.registry.js';
import { CoreRedisService } from '../../common/services/core-redis.service.js';
import { ApiTokenKind } from '../api-token/core-api-token.constants.js';
import {
  capApiTokenTenantRole,
  enforceApiTokenRoute,
  getApiTokenContext,
  getApiTokenTenantRestriction,
} from '../api-token/core-api-token.helpers.js';
import { ErrorCode } from '../error-code/error-codes.js';
import { CoreTenantMemberModel } from './core-tenant-member.model.js';
import { routedMemberStore } from './core-tenant-member.store.js';
import { registerActiveTenantGuard } from './core-tenant-guard.registry.js';
import {
  readCookieValue,
  type ResolvedTenantSelectionCookie,
  resolveTenantSelectionCookie,
  writeTenantSelectionCookie,
} from './core-tenant-selection.helper.js';
import { RESOLVE_TENANT_SELECTION_KEY, SKIP_TENANT_CHECK_KEY } from './core-tenant.decorators.js';
import { TENANT_MEMBER_MODEL_TOKEN, TenantMemberStatus } from './core-tenant.enums.js';
import {
  checkRoleAccess,
  getMinRequiredLevel,
  getRoleHierarchy,
  isSystemRole,
  resolveGlobalAndTenantRoles,
  tenantSatisfiableRoles,
} from './core-tenant.helpers.js';
import { isBetterAuthHandlerClass } from '../better-auth/core-better-auth.registry.js';

/**
 * Cached membership entry with TTL
 */
interface CachedMembership {
  expiresAt: number;
  result: CoreTenantMemberModel | null;
}

/**
 * Cached tenant IDs entry with TTL
 */
interface CachedTenantIds {
  expiresAt: number;
  ids: string[];
}

/**
 * Cache invalidation message broadcast between replicas via Redis pub/sub
 */
interface TenantCacheInvalidation {
  scope: 'all' | 'tenant' | 'user';
  tenantId?: string;
  userId?: string;
}

/**
 * Global guard for multi-tenancy with defense-in-depth security.
 *
 * Only registered as APP_GUARD when multiTenancy is active.
 * Runs after auth guards to validate tenant membership and role access.
 *
 * This guard is responsible for ALL non-system role checks when multiTenancy is active.
 * RolesGuard passes through non-system roles to this guard.
 *
 * Security model:
 * - Guard level: Membership validation, admin bypass, role checks (hierarchy + normal)
 * - Plugin level: Safety net — ForbiddenException when tenantId-schema accessed without context
 *
 * Role check semantics:
 * - System roles are OR alternatives, checked in order before real roles:
 *   S_EVERYONE → immediate pass; S_USER → pass if authenticated; S_VERIFIED → pass if verified;
 *   S_SELF → pass if the route addresses the caller's own record (`grantsSelf`, as in the role guards)
 * - When a system role grants access and X-Tenant-Id header is present, membership is still
 *   validated to set tenant context (tenantId + tenantRole) on the request.
 * - Hierarchy roles (in roleHierarchy config): level comparison — higher includes lower
 * - Normal roles (not in roleHierarchy): exact match — no compensation by higher role
 * - Tenant context (header present): checks against membership.role only (user.roles ignored)
 * - No tenant context: checks against user.roles
 *
 * BetterAuth (IAM) auto-skip behavior (skipTenantCheck config, default: true):
 * - No X-Tenant-Id header: skip tenant validation entirely (auth before tenant is the expected case)
 * - X-Tenant-Id header IS present: fall through to normal validation (membership check + context)
 * This allows tenant-aware auth flows (subdomain-based, invite links, etc.) to coexist with
 * the default cross-tenant behavior. The tenant is optional but respected when provided.
 *
 * Flow:
 * 1. Config check: multiTenancy enabled?
 * 2. Parse header (X-Tenant-Id, max 128 chars, trimmed)
 * 3. Read @Roles() metadata (method + class level)
 * 4. System role early-exit checks (OR alternatives):
 *    S_EVERYONE → pass immediately
 *    S_USER → pass if authenticated (+ optional membership check when header present)
 *    S_VERIFIED → pass if user is verified (+ optional membership check when header present)
 *    S_SELF → pass if the route's `id` is the caller's (+ optional membership check when header present)
 * 5. @SkipTenantCheck → role check against user.roles, no tenant context
 * 6. BetterAuth auto-skip (betterAuth.skipTenantCheck config + no header) → skip, no tenant context
 *
 * Status codes (RFC 9110, aligned with RolesGuard since v11.28.0):
 * - Missing authentication → 401 (re-authenticating IS the remedy, so the client must be told to)
 * - Authenticated but lacking a right / membership → 403
 * - S_NO_ONE → always 403 (authenticating can never unlock it)
 *
 * HEADER PRESENT:
 *   - System ADMIN (adminBypass: true) → set req.tenantId + isAdminBypass
 *   - No user → 401 (tenant access requires authentication)
 *   - Authenticated non-admin user:
 *     - Active member → checkRoleAccess against membership.role → set req.tenantId + tenantRole
 *     - Not active member → ALWAYS 403
 *
 * NO HEADER:
 *   - System ADMIN → set isAdminBypass (sees all data)
 *   - Authenticated + checkable roles → checkRoleAccess against user.roles
 *     → resolveUserTenantIds with minLevel filter
 *   - Authenticated + no checkable roles → resolveUserTenantIds (all memberships)
 *   - No user + no checkable roles → pass (plugin safety net catches tenantId-schema access)
 *   - No user + checkable roles → 401 (authentication required)
 */
@Injectable()
export class CoreTenantGuard implements CanActivate, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CoreTenantGuard.name);

  /**
   * In-memory TTL cache for membership lookups.
   * Key: `${userId}:${tenantId}`, Value: cached membership result with expiry.
   * Eliminates repeated DB queries for the same user+tenant combination.
   */
  /** Channel this guard subscribed to, so it can unsubscribe again */
  private invalidationChannel?: string;

  /** The shared-subscriber listener, kept so it can be detached on destroy */
  private invalidationListener?: (channel: string, message: string) => void;

  private readonly membershipCache = new Map<string, CachedMembership>();

  /**
   * In-memory TTL cache for tenant ID resolution (no-header path).
   * Key: `${userId}` or `${userId}:${minLevel}`, Value: cached tenant IDs with expiry.
   */
  private readonly tenantIdsCache = new Map<string, CachedTenantIds>();

  /** Answers of `multiTenancy.isTenantActive`, keyed by tenant id (same TTL as the other caches). */
  private readonly tenantActiveCache = new Map<string, { active: boolean; expiresAt: number }>();

  /** Cache TTL in milliseconds. Configurable via multiTenancy.cacheTtlMs (default: 30s, 0 = disabled) */
  private cacheTtlMs: number = 30_000;
  /** Maximum cache entries before eviction */
  private static readonly MAX_CACHE_SIZE = 500;
  /** Cleanup interval handle */
  private cleanupInterval: NodeJS.Timeout | null = null;
  /** Tracks the last seen config reference to detect config changes (e.g., roleHierarchy) */
  private lastSeenConfig: object | null = null;

  constructor(
    private readonly reflector: Reflector,
    @InjectModel(TENANT_MEMBER_MODEL_TOKEN) private readonly memberModel: Model<CoreTenantMemberModel>,
    @Optional() protected readonly redisService?: CoreRedisService,
    @Optional() protected readonly moduleRef?: ModuleRef,
  ) {
    // Clean up expired cache entries every 60 seconds
    this.cleanupInterval = setInterval(() => this.evictExpired(), 60_000);
    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }

    // Make the membership logic reachable from transports that have no Express request — today the
    // GraphQL WebSocket. See core-tenant-context.registry.ts for why this is a registry and not DI.
    setTenantContextResolver({
      resolve: (user, headerTenantId) => this.resolveTenantContext(user, headerTenantId),
      resolveMembership: (user, headerTenantId) => this.resolveMembershipContext(user, headerTenantId),
      resolveSelection: (user, input) => this.resolveSelection(user, input),
      listActiveTenantIds: (user) => this.listActiveTenantIds(user),
    });

    // Lets the role guards delegate non-system roles to this guard — only while it exists.
    this.releaseTenantGuard = registerActiveTenantGuard();
  }

  /**
   * The data store of a model registered with `CorePersistenceModule.forFeature()` in THIS application, for the
   * `isTenantActive` hook — the tenant model may live in a SQL database, where `connection` cannot reach it.
   *
   * Throws for a model that is not registered that way, never answers `undefined`: the hook decides whether a
   * deactivated tenant stays locked, and `store('Tenant')?.findById(id)` on an unregistered model would read as
   * "active" — every tenant open, without a log line. A thrown error refuses the request instead.
   */
  protected readonly storeOf = (modelName: string): DataStore<any> => {
    let store: DataStore<any> | undefined;
    try {
      store = this.moduleRef?.get(getStoreToken(modelName), { strict: false });
    } catch {
      store = undefined;
    }
    if (!store) {
      throw new DataSourceConfigError(
        `multiTenancy.isTenantActive asked for the store of '${modelName}', which is not registered with ` +
          'CorePersistenceModule.forFeature() in this application — register it there, or look the tenant up ' +
          'through context.connection',
      );
    }
    return store;
  };

  /** Releases this guard's registration (see core-tenant-guard.registry.ts). */
  private releaseTenantGuard?: () => void;

  /**
   * Answer "which tenant is this caller in?" WITHOUT an Express request.
   *
   * The HTTP path answers this inside `canActivate()` and writes the result onto the request, which
   * `RequestContextMiddleware` then publishes through AsyncLocalStorage. A WebSocket has neither, so
   * this is the same decision reachable from a transport that only has a user and a header value.
   *
   * It deliberately does NOT decide ACCESS — that is `canActivate()`'s job, driven by `@Roles()`
   * metadata this method cannot see. It only establishes the tenant SCOPE the Mongoose plugin
   * filters by, so a read from such a transport is narrowed instead of running unscoped.
   *
   * A header naming a tenant the user is not an active member of yields NO tenant id rather than the
   * requested one: the plugin then finds no tenant scope and its safety net refuses the read. An
   * unvalidated header would be strictly worse than no header at all.
   */
  async resolveTenantContext(
    user: { id: string; roles?: string[] } | undefined,
    headerTenantId?: string,
  ): Promise<ResolvedTenantContext> {
    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false) {
      return {};
    }
    // The WebSocket path reaches this without passing canActivate(), so it has to pick up a changed
    // `cacheTtlMs` itself — otherwise an API whose traffic is all WebSocket keeps the 30 s default.
    this.syncConfig(config);

    const trimmed =
      headerTenantId && typeof headerTenantId === 'string' && headerTenantId.length <= 128
        ? headerTenantId.trim()
        : undefined;

    const adminBypass = config.adminBypass !== false;
    if (adminBypass && user?.roles?.includes(RoleEnum.ADMIN)) {
      // Mirrors canActivate(): with a header an admin is scoped to that tenant, without one they see
      // everything. No membership is required either way.
      return trimmed ? { isAdminBypass: true, tenantId: trimmed } : { isAdminBypass: true };
    }

    if (!user?.id) {
      return {};
    }

    if (trimmed) {
      const membership = await this.findMembershipCached(user.id, trimmed);
      if (!membership || !(await this.isTenantActive(trimmed))) {
        return {};
      }
      return { tenantId: trimmed, tenantRole: membership.role as string };
    }

    // No header: scope to every tenant the user is an active member of — the same fallback the HTTP
    // path uses, so the plugin filters by `{ tenantId: { $in: tenantIds } }`.
    const carrier: { tenantIds?: string[]; user: { id: string } } = { user: { id: user.id } };
    await this.resolveUserTenantIds(carrier);
    return { tenantIds: carrier.tenantIds ?? [] };
  }

  /**
   * The tenant context `canActivate()` gives an `@Roles(S_EVERYONE)` route, for a caller it could not
   * see: a route that authenticates its caller ITSELF, after the guards ran without a user.
   *
   * That is the MCP endpoint with an MCP OAuth access token — a credential nothing but its controller
   * accepts, so the guard found no `request.user`, never checked the tenant header against a
   * membership, and every tenant-scoped tool answered "Tenant context required" to a member of that
   * very tenant. Answering through the same {@link memberTenantContext} as the guard's own branch is
   * what keeps the result independent of which credential the caller used.
   *
   * Narrower than {@link resolveTenantContext} on purpose: that one answers for a transport whose every
   * operation needs a scope (no admin bypass here, no list of all memberships without a header).
   */
  async resolveMembershipContext(
    user: { id: string; roles?: string[] } | undefined,
    headerTenantId?: string,
  ): Promise<ResolvedTenantContext> {
    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false) {
      return {};
    }
    this.syncConfig(config);

    const tenantId =
      headerTenantId && typeof headerTenantId === 'string' && headerTenantId.length <= 128
        ? headerTenantId.trim()
        : undefined;
    if (!tenantId || !user?.id) {
      return {};
    }
    return (await this.memberTenantContext(user, tenantId)) ?? {};
  }

  /**
   * Subscribe to the cross-replica cache invalidation channel.
   *
   * Runs after ALL onModuleInit hooks so that CoreRedisService is connected.
   * Without Redis this is a no-op and the caches stay process-local.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.redisService?.enabled) {
      return;
    }
    const channel = this.redisService.key('tenant-cache', 'invalidate');
    try {
      const subscriber = this.redisService.getSubscriber();
      // Held in a field, not an anonymous closure: the subscriber connection is SHARED between
      // features, so a listener that is never detached keeps dispatching into a destroyed
      // guard's caches for the life of the process — and a second app in the same process
      // inherits the previous one's listener alongside its own.
      this.invalidationChannel = channel;
      this.invalidationListener = (incomingChannel: string, message: string) => {
        if (incomingChannel === channel) {
          this.applyInvalidation(message);
        }
      };
      subscriber.on('message', this.invalidationListener);
      // Registered with the Redis service, so the subscription is established again after every reconnect — also when
      // this first attempt fails because Redis is down at boot.
      await this.redisService.subscribeChannel(channel);
    } catch (error) {
      this.logger.warn(
        `Tenant cache invalidation subscribe failed: ${(error as Error).message}. Retried when the Redis connection ` +
          'is up; until then this replica learns of a removed membership or a deactivated tenant only after cacheTtlMs.',
      );
    }
  }

  onModuleDestroy(): void {
    this.releaseTenantGuard?.();

    if (this.invalidationListener) {
      try {
        const subscriber = this.redisService?.getSubscriber();
        subscriber?.off('message', this.invalidationListener);
        if (this.invalidationChannel) {
          void this.redisService?.releaseChannel(this.invalidationChannel).catch(() => undefined);
        }
      } catch {
        // Redis already gone — nothing to detach from
      }
      this.invalidationListener = undefined;
    }

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    this.membershipCache.clear();
    this.tenantIdsCache.clear();
    this.tenantActiveCache.clear();
  }

  /**
   * Forget the cached `multiTenancy.isTenantActive` answer for a tenant.
   * Call this right after switching a tenant on or off — otherwise the previous answer holds for up to
   * `cacheTtlMs`. Broadcast to every replica when Redis is enabled.
   */
  invalidateTenant(tenantId: string): void {
    this.clearTenant(tenantId);
    this.publishInvalidation({ scope: 'tenant', tenantId });
    // Offline sync: the tenant's members resync on their next pull (a no-op without the sync module). Once, here —
    // the epoch lives in the database, so a replica receiving the broadcast must not bump it again
    void getSyncAccessListener()
      ?.tenantInvalidated(tenantId)
      .catch((error) =>
        this.logger.warn(`Sync access epoch of tenant ${tenantId} not bumped: ${(error as Error)?.message ?? error}`),
      );
  }

  /**
   * Invalidate all cache entries for a specific user.
   * Call this when memberships change (add/remove/update).
   *
   * When Redis is enabled, the invalidation is additionally broadcast to all other
   * replicas — otherwise their process-local caches would stay stale for up to cacheTtlMs.
   *
   * Note: userId must not contain ':' characters (used as cache key delimiter).
   * MongoDB ObjectIds and standard UUID formats are safe.
   *
   * @param userId - The user ID whose cache entries should be invalidated
   */
  invalidateUser(userId: string): void {
    this.clearUser(userId);
    this.publishInvalidation({ scope: 'user', userId });
  }

  /**
   * Clear all cache entries.
   * Useful when configuration changes (e.g., roleHierarchy) or for testing.
   *
   * When Redis is enabled, the invalidation is additionally broadcast to all other replicas.
   */
  invalidateAll(): void {
    this.clearAll();
    this.publishInvalidation({ scope: 'all' });
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const allowed = await this.decideTenantAccess(context);
    if (allowed) {
      await this.completeTenantSelection(context);
    }
    return allowed;
  }

  /**
   * After access was granted: establish the tenant on a `@ResolveTenantSelection()` route that the
   * decision left without one, and remember a validated tenant header in the selection cookie.
   *
   * Runs AFTER the decision on purpose. The selection never decides access — a route the decision
   * refused never reaches it, and a 403 never carries a fresh cookie.
   */
  protected async completeTenantSelection(context: ExecutionContext): Promise<void> {
    const serverConfig = ConfigService.configFastButReadOnly;
    const config = serverConfig?.multiTenancy;
    if (!config || config.enabled === false) {
      return;
    }
    const request = this.getRequest(context);
    if (!request) {
      return;
    }

    const cookie = resolveTenantSelectionCookie({
      baseUrl: serverConfig?.baseUrl,
      env: serverConfig?.env,
      multiTenancy: config,
    });
    const headerTenantId = this.readTenantHeader(request, config);

    if (
      !request.tenantId &&
      this.reflector.getAllAndOverride<boolean>(RESOLVE_TENANT_SELECTION_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      await this.applyTenantSelection(context, request, config, cookie, headerTenantId);
    }

    // Remember a header the decision VALIDATED (request.tenantId names it only then). Not for API
    // tokens — no browser holds them — and only when the browser does not already send that value.
    if (
      cookie &&
      headerTenantId &&
      request.tenantId === headerTenantId &&
      !getApiTokenContext(request.user) &&
      readCookieValue(request.headers?.cookie, cookie.name) !== headerTenantId
    ) {
      writeTenantSelectionCookie(request.res, cookie, headerTenantId);
    }
  }

  /**
   * The tenant of a `@ResolveTenantSelection()` route: header → selection cookie → the caller's only
   * active membership. Every candidate becomes the tenant only through an active membership in an
   * active tenant ({@link memberTenantContext}); an administrator under `adminBypass` needs none.
   */
  protected async applyTenantSelection(
    context: ExecutionContext,
    request: any,
    config: NonNullable<IServerOptions['multiTenancy']>,
    cookie: ResolvedTenantSelectionCookie | undefined,
    headerTenantId: string | undefined,
  ): Promise<void> {
    const user = request.user;
    if (!user?.id) {
      return;
    }
    const selection = await this.selectTenant(user, config, cookie, headerTenantId, request.headers?.cookie);
    if (selection.refusedHeader) {
      // An explicit request for a foreign tenant: refused like on every other route, unless the
      // route is public — there it only stays without a tenant. Never a fallback to another tenant.
      if (this.grantsEveryone(context)) {
        return;
      }
      throw new ForbiddenException(ErrorCode.NOT_TENANT_MEMBER);
    }
    if (selection.staleCookie) {
      // A stale selection (membership ended, tenant deactivated): ignored, and removed so the browser
      // stops sending it.
      writeTenantSelectionCookie(request.res, cookie, null);
    }
    if (selection.isAdminBypass) {
      request.isAdminBypass = true;
    }
    if (selection.tenantId) {
      request.tenantId = selection.tenantId;
      if (selection.tenantRole) {
        request.tenantRole = selection.tenantRole;
      }
    }
  }

  /**
   * The tenant a write outside the guard belongs to (12.15.1): the decision of a `@ResolveTenantSelection()`
   * route for a request the guard never saw — a TUS upload carries `@SkipTenantCheck()` and stores what it
   * receives. Reached through `core-tenant-context.registry.ts` (`resolveSelection`), so the TUS module needs
   * no provider of this one. Writes nothing: a stale selection cookie is cleared by the next guarded request.
   */
  async resolveSelection(
    user: any,
    input: { cookieHeader?: string; headerTenantId?: string },
  ): Promise<{ refused?: boolean; tenantId?: string }> {
    const serverConfig = ConfigService.configFastButReadOnly;
    const config = serverConfig?.multiTenancy;
    if (!config || config.enabled === false || !user?.id) {
      return {};
    }
    this.syncConfig(config);
    const cookie = resolveTenantSelectionCookie({
      baseUrl: serverConfig?.baseUrl,
      env: serverConfig?.env,
      multiTenancy: config,
    });
    const selection = await this.selectTenant(
      user,
      config,
      cookie,
      this.normalizeTenantId(input?.headerTenantId),
      input?.cookieHeader,
    );
    return selection.refusedHeader ? { refused: true } : { tenantId: selection.tenantId };
  }

  /**
   * The tenants a user is an active member of, in active tenants (12.17.0) — the same answer the header-less HTTP path
   * scopes a request to. For the MCP consent page, which offers exactly these to bind a connection to.
   */
  async listActiveTenantIds(user: { id: string; roles?: string[] } | undefined): Promise<string[]> {
    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false || !user?.id) {
      return [];
    }
    this.syncConfig(config);
    const carrier: { tenantIds?: string[]; user: { id: string } } = { user: { id: user.id } };
    await this.resolveUserTenantIds(carrier);
    return [...(carrier.tenantIds ?? [])];
  }

  /**
   * Header → selection cookie → the caller's only active membership. Every candidate becomes the tenant only
   * through an active membership in an active tenant ({@link memberTenantContext}); an administrator under
   * `adminBypass` needs none. The ONE implementation behind {@link applyTenantSelection} and
   * {@link resolveSelection}, so a route and an upload never decide differently.
   */
  protected async selectTenant(
    user: any,
    config: NonNullable<IServerOptions['multiTenancy']>,
    cookie: ResolvedTenantSelectionCookie | undefined,
    headerTenantId: string | undefined,
    cookieHeader: unknown,
  ): Promise<{
    isAdminBypass?: boolean;
    refusedHeader?: boolean;
    staleCookie?: boolean;
    tenantId?: string;
    tenantRole?: string;
  }> {
    // A token is no browser: it names its tenant through the header (or its restriction, decided
    // by the guard) and nothing else. A token restricted to one tenant that established none there (its
    // membership ended, the tenant was deactivated) would otherwise be moved by the cookie or the
    // only remaining membership into a tenant it was never restricted to.
    const fromApiToken = !!getApiTokenContext(user);
    const cookieTenantId =
      cookie && !fromApiToken ? this.normalizeTenantId(readCookieValue(cookieHeader, cookie.name)) : undefined;

    if (config.adminBypass !== false && user.roles?.includes(RoleEnum.ADMIN)) {
      // The guard's own rule for administrators: the named tenant without a membership, or no tenant.
      return { isAdminBypass: true, tenantId: headerTenantId ?? cookieTenantId };
    }

    if (headerTenantId) {
      const member = await this.memberTenantContext(user, headerTenantId);
      return member ? { tenantId: member.tenantId, tenantRole: member.tenantRole } : { refusedHeader: true };
    }

    let staleCookie = false;
    if (cookieTenantId) {
      const member = await this.memberTenantContext(user, cookieTenantId);
      if (member) {
        return { tenantId: member.tenantId, tenantRole: member.tenantRole };
      }
      staleCookie = true;
    }

    // The only membership is the only possible answer. Several and no selection: no tenant.
    if (fromApiToken) {
      return { staleCookie };
    }
    const carrier: { tenantIds?: string[]; user: any } = { user };
    await this.resolveUserTenantIds(carrier);
    if (carrier.tenantIds?.length === 1) {
      const member = await this.memberTenantContext(user, carrier.tenantIds[0]);
      if (member) {
        return { staleCookie, tenantId: member.tenantId, tenantRole: member.tenantRole };
      }
    }
    return { staleCookie };
  }

  /** The tenant header of a request, trimmed and bounded like everywhere in this guard. */
  private readTenantHeader(request: any, config: NonNullable<IServerOptions['multiTenancy']>): string | undefined {
    const headerName = (config.headerName ?? 'x-tenant-id').toLowerCase();
    return this.normalizeTenantId(request.headers?.[headerName]);
  }

  private normalizeTenantId(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 128) {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  /** Whether the route is public by its method-level system roles — the rule `decideTenantAccess()` applies. */
  private grantsEveryone(context: ExecutionContext): boolean {
    return resolveRouteRoles(context.getHandler(), context.getClass()).systemCheckRoles.includes(RoleEnum.S_EVERYONE);
  }

  /**
   * The access decision. Returns `true` or throws; {@link canActivate} completes the tenant selection
   * afterwards.
   */
  protected async decideTenantAccess(context: ExecutionContext): Promise<boolean> {
    const config = ConfigService.configFastButReadOnly?.multiTenancy;
    if (!config || config.enabled === false) {
      return true;
    }

    this.syncConfig(config);

    const request = this.getRequest(context);
    if (!request) {
      // An agent function / MCP call without a request is anonymous (nestjs-ai plan §1). "No request" is never
      // permission there: only a public method runs, every other one is refused like an unauthenticated request.
      if (isAgentCallContext(context)) {
        // The method's own system roles win over the class's (`systemCheckRoles`, also below): a class-level
        // S_EVERYONE does not open a method that asks for S_USER or a tenant role
        const effective = resolveRouteRoles(context.getHandler(), context.getClass()).systemCheckRoles;
        if (effective?.some((role) => !!role) && !effective.includes(RoleEnum.S_EVERYONE)) {
          throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
        }
      }
      return true;
    }

    // API tokens (see core-api-token.helpers): a TENANT token is fully decided there — scopes, roles,
    // binding to its own tenant. A USER token passed its scope check and continues below as its user,
    // through the same membership validation as a session; only its restrictions are added on top.
    const apiTokenKind = enforceApiTokenRoute({
      controllerClass: context.getClass(),
      handler: context.getHandler(),
      request,
    });
    if (apiTokenKind === ApiTokenKind.TENANT) {
      // The token is bound to its tenant (set on the request by the helper); a deactivated one ends it.
      if (request.tenantId) {
        await this.assertTenantActive(request.tenantId);
      }
      return true;
    }
    // A user token restricted to one tenant is bound to it like a header naming it — the helper has
    // already refused a header naming any other tenant.
    const apiTokenTenant = getApiTokenTenantRestriction(request.user);

    // Parse tenant header
    const headerName = (config.headerName ?? 'x-tenant-id').toLowerCase();
    const rawHeader = request.headers?.[headerName] as string | undefined;
    const headerTenantId =
      apiTokenTenant ??
      (rawHeader && typeof rawHeader === 'string' && rawHeader.length <= 128 ? rawHeader.trim() : undefined);

    // Two role sets for different purposes:
    //
    // 1. systemCheckRoles (method-takes-precedence): Used for system role early-returns.
    //    Method-level system roles override class-level ones to prevent e.g. class @Roles(S_EVERYONE)
    //    from making a method @Roles(S_USER) endpoint public.
    //
    // 2. roles (OR/merged): Used for real role checks (checkableRoles).
    //    Class-level roles serve as a base that method-level roles extend.
    //    E.g., class @Roles(ADMIN) + method @Roles('editor') → both are alternatives.
    //
    // S_EVERYONE check — access is always granted; no authentication or membership required.
    //
    // Header handling for S_EVERYONE:
    //   - No header → return true immediately (no tenant context needed)
    //   - Header present + authenticated user that IS a member → optionally enrich with tenant
    //     context (sets request.tenantId/tenantRole) so downstream consumers can use it.
    //     Access is NOT blocked if user is not a member — S_EVERYONE means public access.
    // Handler and class roles combined by the one rule every caller uses (security.routeRoles, 12.17.0): the
    // system roles from `systemCheckRoles` (unset: the method's own as soon as it declares any), the rest from `roles`
    const { roles, systemCheckRoles } = resolveRouteRoles(context.getHandler(), context.getClass());

    // Defense-in-depth: S_NO_ONE is normally caught by RolesGuard/BetterAuthRolesGuard upstream,
    // but guard it here too in case CoreTenantGuard runs standalone (e.g., custom guard chains).
    // Always 403 — the same code the role guards return since v11.28.0.
    if (roles.includes(RoleEnum.S_NO_ONE)) {
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    const sEveryoneGrantsAccess: boolean = systemCheckRoles.includes(RoleEnum.S_EVERYONE);
    if (sEveryoneGrantsAccess) {
      // Optionally enrich with tenant context when header is present and user is an active member.
      // Never block access — S_EVERYONE endpoints are always public.
      if (headerTenantId && request.user?.id) {
        const member = await this.memberTenantContext(request.user, headerTenantId);
        if (member) {
          request.tenantId = member.tenantId;
          request.tenantRole = member.tenantRole;
        }
      }
      return true;
    }

    // Global guards run in registration order, and CoreModule registers this module AHEAD of a project's AuthModule:
    // with legacy JWTs (no middleware identifies them) the role guard has not run yet and nobody is on the request.
    // The documented order is role guard, then tenant guard — so let this application's role guard identify the
    // caller first. It decides exactly what it would decide right after this guard, so its 401/403 is the answer.
    if (!request.user) {
      await this.identifyThroughRoleGuard(context);
    }

    const user = request.user;
    const adminBypass = config.adminBypass !== false;
    const isAdmin = adminBypass && user?.roles?.includes(RoleEnum.ADMIN);

    // Read @SkipTenantCheck early — it suppresses tenant membership validation for system roles too.
    // When set, S_USER and S_VERIFIED still enforce authentication/verification, but no membership
    // check is performed even when a tenant header is present.
    // A tenant-restricted user token stays bound to its tenant even on @SkipTenantCheck() routes:
    // skipping the check would drop the binding, and the restriction is the whole point of the token.
    const hasSkipDecorator =
      !apiTokenTenant &&
      this.reflector.getAllAndOverride<boolean>(SKIP_TENANT_CHECK_KEY, [context.getHandler(), context.getClass()]);

    // S_USER check — any authenticated user satisfies this system role.
    //
    // OR semantics: if S_USER is in the active role set, a logged-in user gets through.
    // Real roles in the same @Roles() are ignored when S_USER is satisfied (they are alternatives).
    // Example: @Roles(S_USER, 'owner') → a plain logged-in user passes (owner is an alternative, not required).
    //
    // Tenant header behavior: when X-Tenant-Id is present and @SkipTenantCheck is NOT set,
    // membership is validated so that tenant context (tenantId, tenantRole) is set on the request.
    // A non-member will still get 403 when a tenant header is provided (unless @SkipTenantCheck).
    const sUserGrantsAccess: boolean = systemCheckRoles.includes(RoleEnum.S_USER);
    if (sUserGrantsAccess) {
      if (!user) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }
      if (headerTenantId && !hasSkipDecorator) {
        return this.handleSystemRoleWithTenantHeader(user, headerTenantId, request, isAdmin);
      }
      return true;
    }

    // S_VERIFIED check — any verified authenticated user satisfies this system role.
    //
    // A user is considered verified when any of these properties is truthy:
    //   user.verified, user.verifiedAt, user.emailVerified
    //
    // Tenant header behavior: same as S_USER — membership is validated when header is present
    // (unless @SkipTenantCheck is set).
    const sVerifiedGrantsAccess: boolean = systemCheckRoles.includes(RoleEnum.S_VERIFIED);
    if (sVerifiedGrantsAccess) {
      if (!user) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }
      const isVerified = !!(user.verified || user.verifiedAt || user.emailVerified);
      if (!isVerified) {
        throw new ForbiddenException(ErrorCode.VERIFICATION_REQUIRED);
      }
      if (headerTenantId && !hasSkipDecorator) {
        return this.handleSystemRoleWithTenantHeader(user, headerTenantId, request, isAdmin);
      }
      return true;
    }

    // S_SELF check — the route addresses the caller's own record (`grantsSelf`, the rule both role guards apply,
    // 12.17.0). Before, this guard skipped S_SELF, so under multi-tenancy `@Roles(S_SELF, ADMIN)` refused a member
    // their own record: the role guards hand any route with a real role to this guard. Read from `roles`, as the role
    // guards read it — S_SELF opens nothing beyond this one record. Once it grants it is an alternative like S_USER: a
    // tenant header still has to name a tenant of the caller's.
    if (user && grantsSelf(context, user, roles)) {
      if (headerTenantId && !hasSkipDecorator) {
        return this.handleSystemRoleWithTenantHeader(user, headerTenantId, request, isAdmin);
      }
      // No header: the context the no-header path below gives every other route — an admin sees all data, a member
      // the data of their tenants. Returning without it left tenant-scoped reads in the handler to the safety net (403).
      if (!hasSkipDecorator) {
        if (isAdmin) {
          request.isAdminBypass = true;
        } else {
          await this.resolveUserTenantIds(request);
        }
      }
      return true;
    }

    // Extract checkable (non-system) roles from the merged set.
    // System roles that grant access (S_EVERYONE, S_USER, S_VERIFIED, a matching S_SELF) have been
    // early-returned above. S_CREATOR is object-level and decided by the service and interceptors.
    const checkableRoles = roles.filter((r: string) => !isSystemRole(r));

    const minRequiredLevel = checkableRoles.length > 0 ? getMinRequiredLevel(checkableRoles) : undefined;

    // @SkipTenantCheck decorator → no tenant context, but role check against user.roles
    if (hasSkipDecorator) {
      return this.skipWithUserRoleCheck(checkableRoles, user, isAdmin);
    }

    // Auto-skip tenant check for BetterAuth (IAM) handlers when configured,
    // but ONLY when no X-Tenant-Id header is present.
    // - No header: skip tenant validation (auth before tenant is the expected case for most projects)
    // - Header present: fall through to normal validation (membership check, tenant context set)
    // This allows tenant-aware auth scenarios to coexist with the default cross-tenant behavior.
    // Default config: betterAuth.skipTenantCheck = true (note: distinct from @SkipTenantCheck decorator above).
    if (!hasSkipDecorator && !headerTenantId && this.isBetterAuthHandler(context)) {
      const betterAuthConfig = ConfigService.configFastButReadOnly?.betterAuth;
      // Boolean shorthand: `betterAuth: true` → skip, `betterAuth: false` → no skip
      const shouldSkip =
        betterAuthConfig !== null && betterAuthConfig !== undefined && typeof betterAuthConfig === 'object'
          ? betterAuthConfig.skipTenantCheck !== false // default: true
          : betterAuthConfig !== false; // true/undefined → skip; false → no skip

      if (shouldSkip) {
        this.logger.debug(
          `BetterAuth auto-skip: ${context.getClass().name}::${context.getHandler().name} — no X-Tenant-Id header, skipping tenant validation`,
        );
        return this.skipWithUserRoleCheck(checkableRoles, user, isAdmin);
      }
    }

    // === HEADER PRESENT ===
    if (headerTenantId) {
      // Admin bypass: set req.tenantId so plugin filters (read by RequestContextMiddleware
      // lazy getter → context.tenantId, also consumed by @CurrentTenant() via RequestContext)
      if (isAdmin) {
        request.tenantId = headerTenantId;
        request.isAdminBypass = true;
        const requiredRole = checkableRoles.length > 0 ? checkableRoles.join(',') : 'none';
        // Sanitize control characters to prevent log injection
        const safeTenantId = headerTenantId.replace(/[\r\n\t]/g, '_');
        this.logger.debug(`Admin bypass: user ${user.id} accessing tenant ${safeTenantId} (required: ${requiredRole})`);
        return true;
      }

      // No user + header → 401 (tenant access requires authentication; re-auth is the remedy)
      if (!user) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }

      // Authenticated non-admin user: MUST be active member
      const membership = await this.findMembershipCached(user.id, headerTenantId);

      if (!membership) {
        throw new ForbiddenException(ErrorCode.NOT_TENANT_MEMBER);
      }
      await this.assertTenantActive(headerTenantId);

      // A user token with maxTenantRole acts with the lower of its cap and the membership role; `null`
      // (a role the hierarchy cannot compare with the cap) satisfies no tenant role at all.
      const memberRole = capApiTokenTenantRole(user, membership.role as string);

      // Check role access if roles are required (hierarchy + normal, against membership.role).
      //
      // Global-only roles (RoleEnum.ADMIN) are resolved against user.roles instead — a membership
      // role is customer-assigned free text, so comparing it against the framework's global admin
      // role by string equality would let any tenant owner mint platform-wide access by naming
      // their tenant role 'admin'. The two authority levels stay separate:
      //   global admin → RoleEnum.ADMIN in user.roles (every tenant)
      //   tenant admin → a membership role such as 'tenantAdmin' (this tenant only)
      //
      // OR semantics across both halves, so @Roles(ADMIN, 'owner') keeps reading as alternatives.
      if (checkableRoles.length > 0) {
        const { global: globalRoles } = resolveGlobalAndTenantRoles(checkableRoles);
        // Deny by default: only roles DECLARED as tenant-scoped may be satisfied by a membership.
        // An undeclared role is not silently matched against customer-assigned free text.
        const tenantRoles = tenantSatisfiableRoles(checkableRoles);
        const satisfiedGlobally = globalRoles.some((r) => user.roles?.includes(r));
        // The length guard is NOT redundant here (unlike the `.some()` above): checkRoleAccess
        // returns TRUE for an empty required-roles list, so calling it with no tenant roles would
        // grant access to a handler that only ever required a global role.
        const satisfiedByTenant =
          tenantRoles.length > 0 && memberRole !== null && checkRoleAccess(tenantRoles, undefined, memberRole);

        if (!satisfiedGlobally && !satisfiedByTenant) {
          throw new ForbiddenException(ErrorCode.INSUFFICIENT_TENANT_ROLE);
        }
      }

      // Set validated tenant context on request (consumed by RequestContextMiddleware
      // lazy getter → context.tenantId / context.tenantRole, and by @CurrentTenant() via RequestContext)
      request.tenantId = headerTenantId;
      request.tenantRole = memberRole ?? undefined;
      return true;
    }

    // === NO HEADER ===

    // Admin without header → sees all data
    if (isAdmin) {
      request.isAdminBypass = true;
      return true;
    }

    // Checkable roles present
    if (checkableRoles.length > 0) {
      // No user + roles required → 401 (re-auth is the remedy, so it must not be a 403)
      if (!user) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }

      // Check role access against user.roles (hierarchy: level comparison, normal: exact match)
      if (!checkRoleAccess(checkableRoles, user.roles, undefined)) {
        throw new ForbiddenException(ErrorCode.INSUFFICIENT_ROLE);
      }

      // Resolve tenant IDs filtered by minimum required hierarchy level
      await this.resolveUserTenantIds(request, minRequiredLevel);
      return true;
    }

    // Authenticated user without header and no checkable roles: resolve their tenant memberships
    // so the plugin can filter by { tenantId: { $in: tenantIds } }
    if (user) {
      await this.resolveUserTenantIds(request);
    }

    return true;
  }

  /**
   * Look up all active tenant memberships for the user and store them on the request.
   * This allows the tenant plugin to filter by { tenantId: { $in: tenantIds } }
   * when no specific tenant header is set.
   *
   * Uses a process-level TTL cache to avoid repeated DB queries for the same user.
   *
   * @param minLevel - When set, only include memberships where role level >= minLevel
   */
  private async resolveUserTenantIds(request: any, minLevel?: number): Promise<void> {
    // Skip if already resolved on this request
    if (request.tenantIds) {
      return;
    }

    const userId = request.user.id;
    // A user token's maxTenantRole changes which memberships reach minLevel, so its answer is computed
    // per request instead of shared through the per-user cache.
    const capped = !!getApiTokenContext(request.user)?.maxTenantRole;
    const ttl = capped ? 0 : this.cacheTtlMs;

    // When cache is enabled, check process-level cache
    if (ttl > 0) {
      const cacheKey = minLevel !== undefined ? `${userId}:${minLevel}` : userId;
      const now = Date.now();
      const cached = this.tenantIdsCache.get(cacheKey);
      if (cached && now < cached.expiresAt) {
        request.tenantIds = await this.filterActiveTenants(cached.ids);
        return;
      }
    }

    const active = { status: TenantMemberStatus.ACTIVE, user: userId };
    const memberStore = routedMemberStore(this.memberModel);
    const memberships = memberStore
      ? await memberStore.find(active, { select: ['tenant', 'role'] })
      : await this.memberModel.find(active).select('tenant role').lean().exec();

    let ids: string[];
    if (minLevel !== undefined) {
      const hierarchy = getRoleHierarchy();
      ids = memberships
        .filter((m) => {
          const role = capApiTokenTenantRole(request.user, m.role as string);
          const level = role === null ? 0 : (hierarchy[role] ?? 0);
          return level >= minLevel;
        })
        .map((m) => m.tenant as string);
    } else {
      ids = memberships.map((m) => m.tenant as string);
    }

    // The cache keeps the membership answer; activity is filtered per request through its own cache.
    request.tenantIds = await this.filterActiveTenants(ids);

    // Store in process-level cache when enabled
    if (ttl > 0) {
      const cacheKey = minLevel !== undefined ? `${userId}:${minLevel}` : userId;
      this.evictIfOverCapacity(this.tenantIdsCache);
      this.tenantIdsCache.set(cacheKey, { expiresAt: Date.now() + ttl, ids });
    }
  }

  /**
   * Extract request from GraphQL or HTTP context
   */
  private getRequest(context: ExecutionContext): any {
    // Shared with both role guards — see execution-context-request.helper for why the GraphQL
    // WEBSOCKET branch is load-bearing: without it this method answered `null` for every
    // subscription, `canActivate()` hit `if (!request) return true`, and because the role guard
    // delegates non-system roles here, `@Roles()` on a subscription was enforced by nobody.
    return resolveGuardRequest(context, (ctx) => GqlExecutionContext.create(ctx).getContext()) ?? null;
  }

  // ===================================================================================================================
  // Cache helpers
  // ===================================================================================================================

  /**
   * Apply an invalidation message received from another replica.
   * Clears locally only — re-publishing would bounce the message around the cluster.
   */
  protected applyInvalidation(message: string): void {
    let parsed: TenantCacheInvalidation;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.logger.debug(`Ignoring malformed tenant cache invalidation message: ${message}`);
      return;
    }
    if (parsed?.scope === 'all') {
      this.clearAll();
    } else if (parsed?.scope === 'user' && parsed.userId) {
      this.clearUser(parsed.userId);
    } else if (parsed?.scope === 'tenant' && parsed.tenantId) {
      this.clearTenant(parsed.tenantId);
    }
  }

  /**
   * Clear both caches locally (no broadcast)
   */
  protected clearAll(): void {
    this.membershipCache.clear();
    this.tenantIdsCache.clear();
    this.tenantActiveCache.clear();
    // Open WebSocket connections were authorized against what was just thrown away.
    revalidateAllWsConnections();
  }

  /**
   * Forget everything cached about a tenant locally (no broadcast): its `isTenantActive` answer, the cached
   * memberships in it and every cached tenant list that contains it. Then re-check the open WebSocket connections
   * scoped to it.
   *
   * The memberships matter for a tenant that is gone rather than switched off: when its memberships were removed
   * without `invalidateUser()`, a cached membership kept it reachable until `cacheTtlMs` ran out. A tenant switched off
   * through `isTenantActive` needs only the active flag, which every membership path asks right after.
   */
  protected clearTenant(tenantId: string): void {
    this.tenantActiveCache.delete(tenantId);
    for (const key of this.membershipCache.keys()) {
      // Key: `${userId}:${tenantId}` — user ids carry no ':', so the first one separates the two
      if (key.slice(key.indexOf(':') + 1) === tenantId) {
        this.membershipCache.delete(key);
      }
    }
    for (const [key, entry] of this.tenantIdsCache.entries()) {
      if (entry.ids.includes(tenantId)) {
        this.tenantIdsCache.delete(key);
      }
    }
    revalidateWsConnectionsForTenant(tenantId);
  }

  /**
   * Remove all entries of a user from both caches locally (no broadcast)
   */
  protected clearUser(userId: string): void {
    for (const key of this.membershipCache.keys()) {
      if (key.startsWith(`${userId}:`)) {
        this.membershipCache.delete(key);
      }
    }
    for (const key of this.tenantIdsCache.keys()) {
      if (key === userId || key.startsWith(`${userId}:`)) {
        this.tenantIdsCache.delete(key);
      }
    }
    // A membership change reaches the user's OPEN WebSocket connections too, not just new requests.
    // After the caches above, so the re-check reads the membership as it is now.
    revalidateWsConnectionsOf({ userId });
  }

  /**
   * Pick up a changed `multiTenancy` config: the cache TTL, and a flush of everything cached under
   * the old one. Local-only — every replica detects the change itself, no broadcast needed.
   */
  private syncConfig(config: object & { cacheTtlMs?: number }): void {
    if (this.lastSeenConfig === config) {
      return;
    }
    this.lastSeenConfig = config;
    // Default 30s in production, 0 (disabled) in test environments to avoid stale data between test cases
    const isTestEnv =
      process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'e2e';
    this.cacheTtlMs = config.cacheTtlMs ?? (isTestEnv ? 0 : 30_000);
    this.clearAll();
  }

  /**
   * Broadcast an invalidation to the other replicas (fire-and-forget).
   * No-op without Redis; failures are logged at debug level only — a missed
   * broadcast merely leaves the other replicas' caches stale until their TTL.
   */
  protected publishInvalidation(message: TenantCacheInvalidation): void {
    if (!this.redisService?.enabled) {
      return;
    }
    try {
      void this.redisService
        .getClient()
        .publish(this.redisService.key('tenant-cache', 'invalidate'), JSON.stringify(message))
        .catch((error: Error) => this.logger.debug(`Tenant cache invalidation publish failed: ${error.message}`));
    } catch (error) {
      this.logger.debug(`Tenant cache invalidation publish failed: ${(error as Error).message}`);
    }
  }

  /**
   * Run this application's role guard when no caller is identified yet — see canActivate(). A no-op without one (a
   * custom guard chain) and when the role guard is this guard.
   */
  protected async identifyThroughRoleGuard(context: ExecutionContext): Promise<void> {
    let roleGuard: CanActivate | undefined;
    try {
      roleGuard = this.moduleRef?.get<CanActivate>(ROLE_GUARD, { strict: false });
    } catch {
      return;
    }
    if (roleGuard && roleGuard !== (this as CanActivate)) {
      const result = roleGuard.canActivate(context);
      await (isObservable(result) ? firstValueFrom(result) : result);
    }
  }

  /** The active membership, from the membership store of the database the model is routed to */
  private async findActiveMembership(userId: string, tenantId: string): Promise<CoreTenantMemberModel | null> {
    const where = { status: TenantMemberStatus.ACTIVE, tenant: tenantId, user: userId };
    const memberStore = routedMemberStore(this.memberModel);
    return (
      memberStore ? await memberStore.findOne(where) : await this.memberModel.findOne(where).lean().exec()
    ) as CoreTenantMemberModel | null;
  }

  /**
   * Look up a membership with process-level TTL cache.
   * Avoids repeated DB queries when the same user accesses the same tenant repeatedly.
   */
  private async findMembershipCached(userId: string, tenantId: string): Promise<CoreTenantMemberModel | null> {
    const ttl = this.cacheTtlMs;

    // Cache disabled (ttl = 0): always query DB
    if (ttl <= 0) {
      return this.findActiveMembership(userId, tenantId);
    }

    const key = `${userId}:${tenantId}`;
    const now = Date.now();

    const cached = this.membershipCache.get(key);
    if (cached && now < cached.expiresAt) {
      return cached.result;
    }

    const result = await this.findActiveMembership(userId, tenantId);

    // Only cache positive results (active membership found).
    // Negative results (null) are NOT cached to ensure that:
    // - Newly added members are recognized immediately
    // - Removed memberships lead to immediate denial
    if (result) {
      this.evictIfOverCapacity(this.membershipCache);
      this.membershipCache.set(key, { expiresAt: now + ttl, result });
    } else {
      // Ensure stale positive cache entries are removed
      this.membershipCache.delete(key);
    }
    return result;
  }

  /**
   * Evict the oldest entry if the cache exceeds MAX_CACHE_SIZE.
   * Uses a simple FIFO strategy (Map insertion order).
   */
  private evictIfOverCapacity<T>(cache: Map<string, T>): void {
    if (cache.size >= CoreTenantGuard.MAX_CACHE_SIZE) {
      // Delete first 10% to avoid evicting on every insert
      const deleteCount = Math.max(1, Math.floor(CoreTenantGuard.MAX_CACHE_SIZE * 0.1));
      let deleted = 0;
      for (const key of cache.keys()) {
        if (deleted >= deleteCount) break;
        cache.delete(key);
        deleted++;
      }
    }
  }

  /**
   * Remove all expired entries from both caches.
   * Called periodically by the cleanup interval.
   */
  private evictExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.membershipCache.entries()) {
      if (now >= entry.expiresAt) {
        this.membershipCache.delete(key);
      }
    }
    for (const [key, entry] of this.tenantIdsCache.entries()) {
      if (now >= entry.expiresAt) {
        this.tenantIdsCache.delete(key);
      }
    }
    for (const [key, entry] of this.tenantActiveCache.entries()) {
      if (now >= entry.expiresAt) {
        this.tenantActiveCache.delete(key);
      }
    }
  }

  /**
   * Whether a tenant may be used at all — `multiTenancy.isTenantActive`, cached for `cacheTtlMs`.
   *
   * Always true without the hook. Asked only AFTER the membership check, so a non-member learns
   * nothing about a tenant's state. Protected so a custom guard can answer it differently.
   */
  protected async isTenantActive(tenantId: string): Promise<boolean> {
    const hook = ConfigService.configFastButReadOnly?.multiTenancy?.isTenantActive;
    if (typeof hook !== 'function') {
      return true;
    }
    const ttl = this.cacheTtlMs;
    const now = Date.now();
    if (ttl > 0) {
      const cached = this.tenantActiveCache.get(tenantId);
      if (cached && now < cached.expiresAt) {
        return cached.active;
      }
    }
    const active = (await hook(tenantId, { connection: this.memberModel.db, store: this.storeOf })) !== false;
    if (ttl > 0) {
      this.evictIfOverCapacity(this.tenantActiveCache);
      this.tenantActiveCache.set(tenantId, { active, expiresAt: now + ttl });
    }
    return active;
  }

  /**
   * The context an ACTIVE membership in an active tenant establishes, or undefined. Never the header
   * alone: a freely chosen tenant id only becomes a scope once it names one of the caller's own tenants.
   * Shared by the `S_EVERYONE` branch of `canActivate()` and {@link resolveMembershipContext}.
   */
  private async memberTenantContext(
    user: { id: string; roles?: string[] },
    tenantId: string,
  ): Promise<{ tenantId: string; tenantRole?: string } | undefined> {
    const membership = await this.findMembershipCached(user.id, tenantId);
    if (!membership || !(await this.isTenantActive(tenantId))) {
      return undefined;
    }
    return { tenantId, tenantRole: capApiTokenTenantRole(user, membership.role as string) ?? undefined };
  }

  /** 403 for a deactivated tenant. */
  private async assertTenantActive(tenantId: string): Promise<void> {
    if (!(await this.isTenantActive(tenantId))) {
      throw new ForbiddenException(ErrorCode.TENANT_INACTIVE);
    }
  }

  /** The tenant list without deactivated tenants — unchanged (and free) without the hook. */
  private async filterActiveTenants(ids: string[]): Promise<string[]> {
    if (typeof ConfigService.configFastButReadOnly?.multiTenancy?.isTenantActive !== 'function') {
      return ids;
    }
    const active = await Promise.all(ids.map((id) => this.isTenantActive(id)));
    return ids.filter((_id, index) => active[index]);
  }

  /**
   * Validate tenant membership for a request that was granted access via a system role
   * (S_USER, S_VERIFIED or a matching S_SELF). When a tenant header is present, the user must be an active member
   * of that tenant — unless the user is an admin with adminBypass enabled.
   *
   * On success, sets request.tenantId and request.tenantRole for downstream consumers.
   *
   * @param user - The authenticated request user
   * @param headerTenantId - The validated, non-empty tenant ID from the request header
   * @param request - The HTTP/GraphQL request object
   * @param isAdmin - Whether the user has admin bypass privileges
   */
  private async handleSystemRoleWithTenantHeader(
    user: any,
    headerTenantId: string,
    request: any,
    isAdmin: boolean,
  ): Promise<true> {
    // Admin bypass: same behavior as the HEADER PRESENT admin path below
    if (isAdmin) {
      request.tenantId = headerTenantId;
      request.isAdminBypass = true;
      const safeTenantId = headerTenantId.replace(/[\r\n\t]/g, '_');
      this.logger.debug(`Admin bypass (system-role path): user ${user.id} accessing tenant ${safeTenantId}`);
      return true;
    }

    const membership = await this.findMembershipCached(user.id, headerTenantId);
    if (!membership) {
      throw new ForbiddenException(ErrorCode.NOT_TENANT_MEMBER);
    }
    await this.assertTenantActive(headerTenantId);
    request.tenantId = headerTenantId;
    request.tenantRole = capApiTokenTenantRole(user, membership.role as string) ?? undefined;
    return true;
  }

  /**
   * Skip tenant validation but still check non-system roles against user.roles.
   * Shared by @SkipTenantCheck decorator path and BetterAuth auto-skip path.
   */
  private skipWithUserRoleCheck(checkableRoles: string[], user: any, isAdmin: boolean): true {
    if (checkableRoles.length > 0) {
      // Defense-in-depth: reject unauthenticated access even if RolesGuard is absent
      if (!user) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }
      if (!isAdmin && !checkRoleAccess(checkableRoles, user.roles, undefined)) {
        throw new ForbiddenException(ErrorCode.INSUFFICIENT_ROLE);
      }
    }
    return true;
  }

  /**
   * Check if the current request is handled by a BetterAuth (IAM) handler
   * (controller or resolver). Used for auto-skip tenant check on IAM endpoints.
   *
   * Reads the classes from the better-auth registry leaf, where both register themselves as their files load: a
   * direct import would put tenant and better-auth on an import cycle, and the lazy `require()` this used before
   * exists only in CommonJS. A handler whose file was never loaded cannot be the current handler anyway.
   */
  private isBetterAuthHandler(context: ExecutionContext): boolean {
    return isBetterAuthHandlerClass(context.getClass());
  }
}
