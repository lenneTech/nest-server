import {
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { GqlExecutionContext } from '@nestjs/graphql';

import {
  isAgentCallContext,
  resolveAgentCallRequest,
  resolveGuardRequest,
} from '../../../common/helpers/execution-context-request.helper.js';
import { firstValueFrom, isObservable } from 'rxjs';

import { RoleEnum } from '../../../common/enums/role.enum.js';
import { classifyDatabaseOutage, rethrowDatabaseOutage } from '../../../common/helpers/database-outage.helper.js';
import { resolveRouteRoles } from '../../../common/helpers/route-roles.helper.js';
import { grantsSelf } from '../../../common/helpers/route-self.helper.js';
import { ApiTokenKind } from '../../api-token/core-api-token.constants.js';
import { enforceApiTokenRoute } from '../../api-token/core-api-token.helpers.js';
import { BetterAuthTokenService } from '../../better-auth/better-auth-token.service.js';
import { BetterAuthenticatedUser } from '../../better-auth/better-auth.types.js';
import { isIamSignOutRequest } from '../../better-auth/core-better-auth-outage.helper.js';
import { CoreBetterAuthService } from '../../better-auth/core-better-auth.service.js';
import { ErrorCode } from '../../error-code/index.js';
import { delegatesRolesToTenantGuard, isSystemRole } from '../../tenant/core-tenant.helpers.js';
import { AuthGuardStrategy } from '../auth-guard-strategy.enum.js';
import { ExpiredTokenException } from '../exceptions/expired-token.exception.js';
import { InvalidTokenException } from '../exceptions/invalid-token.exception.js';
import { AuthGuard } from './auth.guard.js';

/**
 * Role guard
 *
 * The RoleGuard is activated by the Role decorator. It checks whether the current user has at least one of the
 * specified roles or is logged in when the S_USER role is set.
 * If this is not the case, an UnauthorizedException is thrown.
 *
 * MULTI-TOKEN SUPPORT:
 * This guard supports multiple authentication token types:
 * 1. Legacy JWT tokens (Passport JWT strategy)
 * 2. BetterAuth JWT tokens (verified via BetterAuthTokenService)
 * 3. BetterAuth session tokens (verified via database lookup)
 *
 * When Passport JWT validation fails, the guard falls back to BetterAuth verification:
 * - First tries JWT verification if the JWT plugin is enabled
 * - Then tries session token lookup via MongoDB
 *
 * This enables users who sign in via IAM (/iam/sign-in/email) to access all protected endpoints,
 * regardless of whether they use JWT or session-based authentication.
 */
@Injectable()
export class RolesGuard extends AuthGuard(AuthGuardStrategy.JWT) {
  private readonly logger = new Logger(RolesGuard.name);
  private betterAuthService: CoreBetterAuthService | null = null;
  private tokenService: BetterAuthTokenService | null = null;
  private servicesResolved = false;
  private resolvedReflector: null | Reflector = null;

  /**
   * Integrate reflector and moduleRef for lazy service resolution
   *
   * Note: Due to mixin inheritance from AuthGuard, NestJS DI may not inject dependencies correctly
   * because the mixin generates its own design:paramtypes metadata that can override
   * the child class's parameter metadata. Using explicit @Inject() decorators ensures
   * NestJS uses token-based injection rather than positional metadata lookup.
   *
   * The ensureReflector() method provides an additional fallback by lazily resolving
   * Reflector from moduleRef if initial injection fails.
   */
  constructor(
    @Inject(Reflector) protected readonly reflector: Reflector,
    @Optional() @Inject(ModuleRef) private readonly moduleRef?: ModuleRef,
  ) {
    super();
  }

  /**
   * Ensure Reflector is available.
   * Due to mixin inheritance from AuthGuard, NestJS DI may not inject Reflector correctly.
   * This fallback resolves Reflector from moduleRef if not injected.
   *
   * The guard reads route roles through `resolveRouteRoles()` since 12.17.0; this stays for subclasses that read
   * metadata of their own.
   */
  protected ensureReflector(): Reflector {
    if (this.reflector) {
      return this.reflector;
    }

    if (this.resolvedReflector) {
      return this.resolvedReflector;
    }

    if (this.moduleRef) {
      try {
        this.resolvedReflector = this.moduleRef.get(Reflector, { strict: false });
        return this.resolvedReflector;
      } catch {
        this.logger.error('Failed to resolve Reflector from moduleRef');
      }
    }

    throw new Error('Reflector not available - RolesGuard cannot function without it');
  }

  /**
   * Lazily resolve BetterAuth services
   */
  private resolveServices(): void {
    if (this.servicesResolved || !this.moduleRef) {
      return;
    }

    try {
      this.betterAuthService = this.moduleRef.get(CoreBetterAuthService, { strict: false });
    } catch {
      // BetterAuth not available - that's fine, we'll use Legacy JWT only
    }

    try {
      this.tokenService = this.moduleRef.get(BetterAuthTokenService, { strict: false });
    } catch {
      // BetterAuthTokenService not available
    }

    this.servicesResolved = true;
  }

  /**
   * Override canActivate to add BetterAuth JWT fallback
   *
   * Flow:
   * 1. Check if roles are required - if not, skip authentication entirely
   * 2. Check if user is already authenticated via BetterAuth middleware
   * 3. If BetterAuth is enabled, try BetterAuth token verification first
   * 4. Otherwise, try Passport JWT authentication (Legacy JWT)
   * 5. If Passport fails and BetterAuth is enabled, try BetterAuth as fallback
   *
   * This order ensures IAM-only setups work without requiring JWT strategy registration.
   */
  override async canActivate(context: ExecutionContext): Promise<boolean> {
    // Get roles FIRST to check if authentication is even needed — handler and class combined by the one rule every
    // caller uses (security.routeRoles, 12.17.0)
    const { roles, systemCheckRoles } = resolveRouteRoles(context.getHandler(), context.getClass());

    // Check if locked - always deny. 403, never 401: the endpoint is locked permanently, so
    // authenticating can never grant access and a 401 ("authenticate and retry") would be a lie.
    if (roles && roles.includes(RoleEnum.S_NO_ONE)) {
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    // An agent function / MCP tool call without a request (`@nestjs/ai`'s `caller: { user }`, a durable run, MCP over
    // stdio) is ANONYMOUS: nothing authenticated `caller.user`, and the call's arguments are the model's. Open only
    // where the route is public. Kept in sync with BetterAuthRolesGuard (nestjs-ai plan §1).
    if (isAgentCallContext(context) && !this.getRequest(context)) {
      // The method's own roles win over the class's, as CoreTenantGuard decides system roles: a class-level
      // S_EVERYONE does not open a method that asks for S_USER
      const effective = systemCheckRoles;
      if (!effective || !effective.some((value) => !!value) || effective.includes(RoleEnum.S_EVERYONE)) {
        return true;
      }
      throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
    }

    // API tokens are decided BEFORE the public-route shortcut below: a token is denied on every route
    // that does not declare @ApiTokenScopes(), public ones included (see core-api-token.helpers).
    // A tenant token is fully decided there. A user token was authenticated by CoreApiTokenMiddleware,
    // so Passport — which only knows JWTs — must not see it: its user goes straight to the role checks.
    const apiTokenKind = enforceApiTokenRoute({
      controllerClass: context.getClass(),
      handler: context.getHandler(),
      request: this.getRequest(context),
    });
    if (apiTokenKind === ApiTokenKind.TENANT) {
      return true;
    }
    if (apiTokenKind === ApiTokenKind.USER) {
      if (roles.some((value) => !!value) && !roles.includes(RoleEnum.S_EVERYONE)) {
        this.handleRequest(null, this.getRequest(context).user, null, context);
      }
      return true;
    }

    // If no roles required, or S_EVERYONE is set, allow access without authentication
    // This allows public endpoints (without @Roles decorator or with S_EVERYONE) to work
    //
    // Access is granted either way, but the caller is still IDENTIFIED when they sent a valid
    // token: returning early here left `request.user` unset, so a signed-in user hitting a
    // public endpoint arrived as anonymous. Endpoints that are public AND personalise for
    // signed-in callers — a search ranking by the caller's own location, a list marking the
    // caller's own entries — silently lost that personalisation, with no error anywhere.
    if (!roles || !roles.some((value) => !!value) || roles.includes(RoleEnum.S_EVERYONE)) {
      await this.tryIdentifyOptionalUser(context);
      return true;
    }

    // Resolve services lazily (only needed if authentication is required)
    this.resolveServices();

    // Get request and check for existing user (from BetterAuth middleware)
    const request = this.getRequest(context);
    const existingUser = request?.user;

    // If user is already authenticated via BetterAuth middleware, validate roles directly
    if (existingUser && existingUser._authenticatedViaBetterAuth === true) {
      this.handleRequest(null, existingUser, null, context);
      return true;
    }

    // If BetterAuth is enabled, try BetterAuth verification FIRST
    // This allows IAM-only setups to work without JWT strategy
    if (this.betterAuthService?.isEnabled()) {
      const user = await this.verifyBetterAuthTokenFromContext(context);
      if (user) {
        // BetterAuth token is valid - set the user on the request
        if (request) {
          request.user = user;
        }
        // Validate roles
        this.handleRequest(null, user, null, context);
        return true;
      }
    }

    // Try Passport JWT authentication (Legacy JWT)
    try {
      const result = super.canActivate(context);
      return isObservable(result) ? await firstValueFrom(result) : await result;
    } catch (passportError) {
      rethrowDatabaseOutage(passportError);
      // Check if this is an "Unknown authentication strategy" error
      // This happens in IAM-only setups where JWT strategy is not registered
      const errorMessage = passportError instanceof Error ? passportError.message : String(passportError);
      const isStrategyError = errorMessage.includes('Unknown authentication strategy');

      // If BetterAuth is enabled but verification failed earlier, or if this is a strategy error
      if (this.betterAuthService?.isEnabled()) {
        // For strategy errors, BetterAuth verification already failed above
        // Rethrow with a more descriptive error
        if (isStrategyError) {
          throw new InvalidTokenException();
        }

        // For other errors (e.g., invalid JWT), try BetterAuth as fallback one more time
        const user = await this.verifyBetterAuthTokenFromContext(context);
        if (user) {
          if (request) {
            request.user = user;
          }
          this.handleRequest(null, user, null, context);
          return true;
        }
      }

      // BetterAuth verification also failed - rethrow original error
      throw passportError;
    }
  }

  /**
   * Verify BetterAuth token (JWT or session) and load the corresponding user.
   *
   * Delegates to BetterAuthTokenService for token extraction and verification.
   * Handles both GraphQL and HTTP contexts.
   *
   * @param context - ExecutionContext to extract request from
   * @returns User object if verification succeeds, null otherwise
   */
  private async verifyBetterAuthTokenFromContext(context: ExecutionContext): Promise<BetterAuthenticatedUser | null> {
    if (!this.tokenService) {
      return null;
    }

    try {
      // Extract request from context (supports both GraphQL and HTTP)
      const request = this.extractRequestFromContext(context);
      if (!request) {
        return null;
      }

      // Extract token from request
      const { token } = this.tokenService.extractTokenFromRequest(request);
      if (!token) {
        return null;
      }

      // Verify token and load user
      return await this.tokenService.verifyAndLoadUser(token);
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(
        `BetterAuth token verification failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }

  /**
   * Extracts the request object from ExecutionContext.
   * Handles both GraphQL and HTTP contexts.
   *
   * @param context - ExecutionContext
   * @returns Request object with headers and cookies
   */
  private extractRequestFromContext(context: ExecutionContext): null | {
    cookies?: Record<string, string>;
    headers?: Record<string, string | string[] | undefined>;
  } {
    // An agent function / MCP call: the request it runs in, never its arguments (nestjs-ai plan §1)
    if (isAgentCallContext(context)) {
      return resolveAgentCallRequest(context) ?? null;
    }

    // Try GraphQL context first
    try {
      const gqlContext = GqlExecutionContext.create(context);
      const ctx = gqlContext.getContext();
      if (ctx?.req) {
        return ctx.req;
      }
    } catch {
      // GraphQL context not available
    }

    // Fallback to HTTP context
    try {
      const httpRequest = context.switchToHttp().getRequest();
      if (httpRequest) {
        return httpRequest;
      }
    } catch {
      // HTTP context not available
    }

    return null;
  }

  /**
   * Handle request
   */
  override handleRequest(err: Error | null, user: any, info: any, context: ExecutionContext) {
    // Get roles (security.routeRoles, as in canActivate)
    const { roles } = resolveRouteRoles(context.getHandler(), context.getClass());

    // Check if locked — 403, never 401 (see canActivate: authenticating can never unlock it)
    if (roles && roles.includes(RoleEnum.S_NO_ONE)) {
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    // Check roles
    if (!roles || !roles.some((value) => !!value)) {
      return user;
    }

    // Check user and user roles
    if (!user?.hasRole?.(roles)) {
      // Check special user roles (user is logged in or access is free for any)
      if ((user && roles.includes(RoleEnum.S_USER)) || roles.includes(RoleEnum.S_EVERYONE)) {
        return user;
      }

      // S_SELF: the route addresses the caller's own record — the rule BetterAuthRolesGuard and CoreTenantGuard apply
      // too (grantsSelf, 12.17.0). Before, this guard never decided it and refused the caller their own record.
      if (user && grantsSelf(context, user, roles)) {
        return user;
      }

      // When multiTenancy active: pass through ALL non-system roles to CoreTenantGuard.
      // CoreTenantGuard handles hierarchy (level) and non-hierarchy (exact) checks
      // against membership.role (tenant) or user.roles (no tenant).
      if (user && delegatesRolesToTenantGuard() && roles.some((r) => !isSystemRole(r))) {
        return user;
      }

      // If user is missing throw token exception
      if (!user) {
        if (err) {
          // The user lookup failed because the database is unreachable: 503, not "invalid token" (12.16.0)
          rethrowDatabaseOutage(err);
          throw new InvalidTokenException();
        }
        if (info?.name === 'TokenExpiredError') {
          throw new ExpiredTokenException();
        }
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }

      // Requester is not authorized
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }

    // Everything is ok
    return user;
  }

  /**
   * Identify the caller on a PUBLIC endpoint without ever denying access.
   *
   * Mirrors the authentication order of the protected path (Better-Auth first, Passport JWT
   * second) but treats every failure as "anonymous" instead of raising: a missing, expired or
   * malformed token must not turn a public endpoint into a 401. It only sets `request.user`,
   * so `@CurrentUser()` and `serviceOptions.currentUser` see a signed-in caller again.
   *
   * ANONYMOUS MUST STAY ABSENT. Passport's verify callback answers `false` — not `undefined` —
   * when a request carries no usable credentials, and `MixinAuthGuard` assigns that verbatim.
   * Without the normalisation at the end, every anonymous request to a public route would come
   * out of here with `request.user === false` where it previously had no `user` at all. That is
   * invisible to `!!user` and to `user?.id`, and visible to a handler that types the parameter
   * `User`, tests `'user' in request`, or forwards it into `serviceOptions.currentUser`. Pinned
   * by the `userType` assertions in tests/public-endpoint-identity.e2e-spec.ts.
   */
  protected async tryIdentifyOptionalUser(context: ExecutionContext): Promise<void> {
    try {
      const request = this.getRequest(context);
      if (!request || request.user) {
        return;
      }

      this.resolveServices();

      if (this.betterAuthService?.isEnabled()) {
        const user = await this.verifyBetterAuthTokenFromContext(context);
        if (user) {
          request.user = user;
          return;
        }
      }

      const result = super.canActivate(context);
      if (isObservable(result)) {
        await firstValueFrom(result);
      } else {
        await result;
      }
    } catch (error) {
      // An outage answers 503 (12.16.0) — except on the IAM sign-out, which must reach its handler to clear the
      // httpOnly session cookie (see isIamSignOutRequest())
      if (
        classifyDatabaseOutage(error) &&
        !(
          this.betterAuthService?.isEnabled() &&
          isIamSignOutRequest(this.getRequest(context), this.betterAuthService.getBasePath())
        )
      ) {
        rethrowDatabaseOutage(error);
      }
      // Never denies — but "the caller sent no usable token" and "the strategy itself failed" are
      // not the same thing, and a bare `catch {}` makes them indistinguishable. A rotated secret,
      // an unreachable database inside `validate()`, or a throwing user lookup would degrade every
      // PUBLIC endpoint to anonymous while protected ones 401 — a split brain with nothing in the
      // log to explain it. `debug`, not `warn`: the ordinary case (no credentials, expired token)
      // reaches here too and must not be noise.
      this.logger.debug(
        `Optional identification failed on a public endpoint: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
      );
    } finally {
      // `finally`, not the try body: the catch above swallows a throw from Passport, and that
      // path can have assigned a falsy user before throwing.
      const request = this.getRequest(context);
      if (request && !request.user && 'user' in request) {
        delete request.user;
      }
    }
  }

  /**
   * Integrate request from GraphQL
   */
  getRequest(context: ExecutionContext) {
    // Shared with BetterAuthRolesGuard and CoreTenantGuard — see execution-context-request.helper.
    // For GraphQL over HTTP the context carries `.req`; for REST it does not (it is the `next`
    // function) and the HTTP fallback applies; for a GraphQL SUBSCRIPTION neither holds, and the
    // subscription context itself is the request-like object.
    return resolveGuardRequest(context, (ctx) => GqlExecutionContext.create(ctx).getContext());
  }
}
