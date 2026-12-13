import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

import { isAgentCallContext, resolveGuardRequest } from '../../common/helpers/execution-context-request.helper.js';

import { RoleEnum } from '../../common/enums/role.enum.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { resolveRouteRoles } from '../../common/helpers/route-roles.helper.js';
import { grantsSelf } from '../../common/helpers/route-self.helper.js';
import { ApiTokenKind } from '../api-token/core-api-token.constants.js';
import { enforceApiTokenRoute } from '../api-token/core-api-token.helpers.js';
import { ErrorCode } from '../error-code/index.js';
import { delegatesRolesToTenantGuard, isSystemRole } from '../tenant/core-tenant.helpers.js';
import { BetterAuthTokenService } from './better-auth-token.service.js';
import { BetterAuthenticatedUser } from './better-auth.types.js';
import { getBetterAuthTokenService } from './core-better-auth.registry.js';

/**
 * BetterAuth Roles Guard
 *
 * A simplified roles guard for BetterAuth (IAM-only) mode that does NOT extend AuthGuard.
 * This avoids the mixin inheritance DI issues that occur with the standard RolesGuard.
 *
 * In IAM-only mode, authentication is handled by CoreBetterAuthMiddleware which:
 * 1. Validates JWT tokens or session tokens
 * 2. Sets req.user with the authenticated user (with _authenticatedViaBetterAuth flag)
 *
 * If the middleware hasn't set req.user (e.g., in test environments), this guard will
 * try to verify the token directly using BetterAuthTokenService.
 *
 * No Passport integration is needed because BetterAuth handles all token validation.
 *
 * IMPORTANT: This guard has NO constructor dependencies. This is intentional because
 * NestJS DI has issues resolving Reflector/ModuleRef for APP_GUARD providers in dynamic modules.
 * Instead, we use Reflect.getMetadata directly to read decorator metadata, and access
 * BetterAuthTokenService via the core-better-auth.registry leaf module — NOT via
 * CoreBetterAuthModule, which would make guard and module import each other.
 */
@Injectable()
export class BetterAuthRolesGuard implements CanActivate {
  private readonly logger = new Logger(BetterAuthRolesGuard.name);
  private tokenService: BetterAuthTokenService | null = null;

  /**
   * Get BetterAuthTokenService lazily from the better-auth registry.
   * This avoids DI issues while still allowing token verification.
   *
   * The lookup goes through core-better-auth.registry.ts rather than
   * CoreBetterAuthModule on purpose: importing the module here would make guard
   * and module import each other, and that cycle is one decorator away from the
   * SWC temporal-dead-zone crash documented in core-better-auth.constants.ts.
   */
  private getTokenService(): BetterAuthTokenService | null {
    if (!this.tokenService) {
      this.tokenService = getBetterAuthTokenService();
    }
    return this.tokenService;
  }

  /**
   * Try to verify a BetterAuth token if user isn't already on the request.
   * This handles cases where middleware didn't run (e.g., test environments).
   */
  private async verifyToken(request: any): Promise<BetterAuthenticatedUser | null> {
    const tokenService = this.getTokenService();
    if (!tokenService) {
      return null;
    }

    try {
      const { token } = tokenService.extractTokenFromRequest(request);
      if (!token) {
        return null;
      }
      return await tokenService.verifyAndLoadUser(token);
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`Token verification failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Roles read with Reflect.getMetadata directly (NestJS Reflector causes DI issues in dynamic modules), handler and
    // class combined by the one rule every caller uses (security.routeRoles, 12.17.0)
    const { roles, systemCheckRoles } = resolveRouteRoles(context.getHandler(), context.getClass());

    // Check if locked - always deny. 403, never 401: the endpoint is locked permanently, so
    // authenticating can never grant access and a 401 ("authenticate and retry") would be a lie.
    // Kept in sync with RolesGuard (see .claude/rules/better-auth.md).
    if (roles && roles.includes(RoleEnum.S_NO_ONE)) {
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    // API tokens are decided BEFORE the public-route shortcut below: a token is denied on every route
    // that does not declare @ApiTokenScopes(), public ones included. A tenant token is fully decided
    // there; a user token continues through the ordinary checks as its user (see core-api-token.helpers).
    const request = this.getRequest(context);

    // An agent function / MCP tool call without a request (`@nestjs/ai`'s `caller: { user }`, a durable run, MCP over
    // stdio) is ANONYMOUS: nothing authenticated `caller.user`, and the call's arguments are the model's. Open only
    // where the route is public. Kept in sync with RolesGuard (nestjs-ai plan §1).
    if (isAgentCallContext(context) && !request) {
      // The method's own system roles win over the class's, as CoreTenantGuard decides them: a class-level
      // S_EVERYONE does not open a method that asks for S_USER. Kept in sync with RolesGuard.
      const effective = systemCheckRoles;
      if (!effective || !effective.some((value) => !!value) || effective.includes(RoleEnum.S_EVERYONE)) {
        return true;
      }
      throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
    }

    const apiTokenKind = enforceApiTokenRoute({
      controllerClass: context.getClass(),
      handler: context.getHandler(),
      request,
    });
    if (apiTokenKind === ApiTokenKind.TENANT) {
      return true;
    }

    // If no roles required, or S_EVERYONE is set, allow access without authentication
    if (!roles || !roles.some((value) => !!value) || roles.includes(RoleEnum.S_EVERYONE)) {
      return true;
    }

    // Check for user (set by BetterAuth middleware or CoreApiTokenMiddleware)
    let user = request?.user;

    // If user isn't set (e.g., middleware didn't run in test environment),
    // try to verify the token directly
    if (!user) {
      user = await this.verifyToken(request);
      if (user && request) {
        // Store the verified user on the request for downstream handlers
        request.user = user;
      }
    }

    // Check if user is authenticated
    if (!user) {
      throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
    }

    // Check S_USER role - any authenticated user is allowed
    if (roles.includes(RoleEnum.S_USER)) {
      return true;
    }

    // S_SELF: the route addresses the caller's own record. Decided BEFORE the delegation below, by the one rule all
    // three guards share (grantsSelf, 12.17.0) — CoreTenantGuard grants it the same way.
    if (grantsSelf(context, user, roles)) {
      return true;
    }

    // When multiTenancy active: pass through ALL non-system roles to CoreTenantGuard.
    // CoreTenantGuard handles hierarchy (level) and non-hierarchy (exact) checks
    // against membership.role (tenant) or user.roles (no tenant).
    if (delegatesRolesToTenantGuard() && roles.some((r) => !isSystemRole(r))) {
      return true;
    }

    // Check S_CREATOR role - user created the object
    if (roles.includes(RoleEnum.S_CREATOR)) {
      // This requires the object to have a createdBy field
      // Usually checked in services, but we can't access the object here
      // Let it pass and check in the service/resolver
      this.logger.debug('S_CREATOR check deferred to service layer');
    }

    // Check S_VERIFIED role - user's email is verified
    if (roles.includes(RoleEnum.S_VERIFIED)) {
      if (!user.verified && !user.verifiedAt && !user.emailVerified) {
        throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
      }
      return true;
    }

    // Check if user has required role
    if (user.hasRole?.(roles)) {
      return true;
    }

    // Check if user's roles array includes any of the required roles
    if (user.roles && Array.isArray(user.roles)) {
      const hasRequiredRole = roles.some((role) => user.roles.includes(role));
      if (hasRequiredRole) {
        return true;
      }
    }

    // User doesn't have required role
    throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
  }

  /**
   * Get request from execution context
   * Handles both GraphQL and HTTP contexts
   */
  private getRequest(context: ExecutionContext): any {
    // Shared with RolesGuard and CoreTenantGuard — see execution-context-request.helper. The GraphQL
    // WEBSOCKET branch is what makes `@Roles()` work on a subscription at all: the subscription
    // context carries the authenticated user (CoreModule's onConnect records it), while `.req` does
    // not exist there and the HTTP fallback yields the resolver root.
    return resolveGuardRequest(context, (ctx) => GqlExecutionContext.create(ctx).getContext());
  }
}
