import { createParamDecorator, SetMetadata } from '@nestjs/common';

import { RequestContext } from '../../common/services/request-context.service.js';

/**
 * Metadata key for @SkipTenantCheck() decorator.
 */
export const SKIP_TENANT_CHECK_KEY = 'skipTenantCheck';

/**
 * Method/class decorator that opts out of tenant checks for a specific endpoint.
 * When present, CoreTenantGuard skips all tenant validation and does not set
 * tenantId or isAdminBypass on the request.
 *
 * Use this for endpoints that intentionally work without tenant context,
 * e.g., listing available tenants, user profile endpoints, etc.
 *
 * @example
 * ```typescript
 * @SkipTenantCheck()
 * @Roles(RoleEnum.S_USER)
 * async listMyTenants() { ... }
 * ```
 */
export const SkipTenantCheck = () => SetMetadata(SKIP_TENANT_CHECK_KEY, true);

export const RESOLVE_TENANT_SELECTION_KEY = 'resolveTenantSelection';

/**
 * Establish the caller's tenant on a route that cannot rely on the tenant header — typically one a
 * browser reaches through `<img src>` or a download link — also when the route carries
 * `@SkipTenantCheck()`.
 *
 * After the tenant guard allowed the request and set no tenant itself, it resolves one in this order:
 * 1. the tenant header (an active membership; a tenant the caller does not belong to answers 403,
 *    unless the route is public)
 * 2. the `multiTenancy.selectionCookie`, when configured (an active membership; otherwise ignored
 *    and cleared)
 * 3. the caller's only active membership
 *
 * An administrator under `adminBypass` gets the named tenant without a membership, or the bypass
 * without a tenant. Several memberships and no selection: no tenant — never a guess. An API token
 * gets its tenant from the header (or its restriction) only, never from the cookie or a guess.
 *
 * Applied to the framework's file controller and resolver; inherited by subclasses.
 *
 * @since 12.13.0
 */
export const ResolveTenantSelection = () => SetMetadata(RESOLVE_TENANT_SELECTION_KEY, true);

/**
 * Parameter decorator that extracts the validated tenant ID from the current request.
 * Returns `undefined` if no tenant header is set or the endpoint has @SkipTenantCheck() — unless the
 * endpoint also carries @ResolveTenantSelection(), which establishes the tenant there (12.13.0).
 *
 * Reads from RequestContext (set by CoreTenantGuard → req.tenantId →
 * RequestContextMiddleware lazy getter → context.tenantId), so it works
 * consistently across HTTP and GraphQL without context-type switching.
 *
 * @example
 * ```typescript
 * @Get('projects')
 * @Roles(DefaultHR.MEMBER)
 * async listProjects(@CurrentTenant() tenantId: string | undefined) {
 *   // tenantId comes from X-Tenant-Id header, validated by CoreTenantGuard
 * }
 * ```
 */
export const CurrentTenant = createParamDecorator((): string | undefined => {
  return RequestContext.get()?.tenantId;
});
