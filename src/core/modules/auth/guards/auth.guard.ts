import { CanActivate, ExecutionContext, Logger, mixin, Optional, UnauthorizedException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { GqlExecutionContext } from '@nestjs/graphql';
import { AuthModuleOptions, Type } from '@nestjs/passport';
import passport from 'passport';

import {
  isAgentCallContext,
  resolveAgentCallRequest,
} from '../../../common/helpers/execution-context-request.helper.js';
import { rethrowDatabaseOutage } from '../../../common/helpers/database-outage.helper.js';
import { enforceApiTokenRoute, getApiTokenContext } from '../../api-token/core-api-token.helpers.js';
import { BetterAuthTokenService } from '../../better-auth/better-auth-token.service.js';
import { BetterAuthenticatedUser } from '../../better-auth/better-auth.types.js';
import { CoreBetterAuthService } from '../../better-auth/core-better-auth.service.js';
import { ErrorCode } from '../../error-code/index.js';
import { AuthGuardStrategy } from '../auth-guard-strategy.enum.js';
import { ExpiredRefreshTokenException } from '../exceptions/expired-refresh-token.exception.js';
import { ExpiredTokenException } from '../exceptions/expired-token.exception.js';
import { InvalidTokenException } from '../exceptions/invalid-token.exception.js';

/**
 * Passport defaults, as `@nestjs/passport` applies them in its own AuthGuard.
 *
 * Kept here rather than imported: until 11.x this file read them from `@nestjs/passport/dist/options.js`
 * and `memoize` from `dist/utils/memoize.util.js`. `@nestjs/passport` 12 declares an `exports` map
 * that only allows the package root, and neither helper is exported there, so the deep imports fail
 * with ERR_PACKAGE_PATH_NOT_EXPORTED.
 */
const defaultOptions = {
  property: 'user',
  session: false,
};

/**
 * One guard class per strategy key, so `AuthGuard('jwt')` returns the same class on every call —
 * NestJS caches guard instances by class, and a fresh class per call would defeat that.
 * Same behaviour as `@nestjs/passport`'s internal `memoize`.
 */
function memoize<T>(fn: (key?: string | string[]) => T): (key?: string | string[]) => T {
  const defaultKey = 'default';
  const cache: Record<string, T> = {};
  return (...args) => {
    const key = (args[0] as string) || defaultKey;
    if (!(key in cache)) {
      cache[key] = fn(key === defaultKey ? undefined : args[0]);
    }
    return cache[key];
  };
}

/**
 * Missing strategy error
 */
const NO_STRATEGY_ERROR =
  'In order to use "defaultStrategy", please, ensure to import PassportModule in each ' +
  "place where AuthGuard() is being used. Otherwise, passport won't work correctly.";

/**
 * Strategies that authenticate a person by an access credential. An API token authenticated by
 * `CoreApiTokenMiddleware` satisfies them; `JWT_REFRESH` and project-defined strategies authenticate
 * something else (a refresh token, a custom credential), so a token never stands in for those.
 */
const API_TOKEN_SATISFIED_STRATEGIES: ReadonlySet<string> = new Set([
  AuthGuardStrategy.BETTER_AUTH,
  AuthGuardStrategy.JWT,
]);

function isSatisfiedByApiToken(strategy: string | string[] | undefined): boolean {
  const strategies = Array.isArray(strategy) ? strategy : [strategy];
  return strategies.some((value) => !!value && API_TOKEN_SATISFIED_STRATEGIES.has(value));
}

/**
 * Interface for auth guard
 */
export type IAuthGuard = CanActivate & {
  handleRequest<TUser = any>(err: Error | null, user: any, info: any, context: ExecutionContext): TUser;
};

/**
 * Create passport context
 * @param request
 * @param response
 */
const createPassportContext =
  (request: any, response: any) => (type: any, options: any, callback: (...params: any[]) => any) =>
    new Promise((resolve, reject) =>
      passport.authenticate(type, options, (err: any, user: any, info: any) => {
        try {
          request.authInfo = info;
          return resolve(callback(err, user, info));
        } catch (callbackError) {
          reject(callbackError);
        }
      })(request, response, (err: any) => (err ? reject(err) : resolve(undefined))),
    );

/**
 * Extension of AuthGuard to get context in handleRequest method
 * See: https://github.com/nestjs/passport/blob/master/lib/auth.guard.ts
 *
 * MULTI-TOKEN SUPPORT:
 * This guard supports multiple authentication strategies:
 * 1. JWT (Legacy Auth) - Uses Passport JWT strategy
 * 2. JWT_REFRESH (Legacy Auth) - Uses Passport JWT refresh strategy
 * 3. BETTER_AUTH (IAM) - Uses BetterAuthTokenService directly (no Passport)
 *
 * For BETTER_AUTH strategy:
 * - First checks if user is already authenticated via middleware (_authenticatedViaBetterAuth)
 * - If not, validates the token via BetterAuthTokenService (JWT or session token)
 * - Loads the full user from MongoDB with hasRole() capability
 *
 * API tokens (JWT and BETTER_AUTH only): a token authenticated by CoreApiTokenMiddleware is accepted as is
 * and the route is decided by enforceApiTokenRoute(), exactly as in the role guards.
 *
 * Can be removed when pull request is merged:
 * https://github.com/nestjs/passport/pull/66
 */
function createAuthGuard(type?: AuthGuardStrategy | string | string[]): Type<IAuthGuard> {
  class MixinAuthGuard<TUser = any> {
    private readonly logger = new Logger('AuthGuard');
    private betterAuthService: CoreBetterAuthService | null = null;
    private tokenService: BetterAuthTokenService | null = null;
    private servicesResolved = false;

    /**
     * Integrate options
     */
    constructor(
      @Optional() protected readonly options?: AuthModuleOptions,
      @Optional() private readonly moduleRef?: ModuleRef,
    ) {
      this.options = this.options || {};
      if (!type && !this.options.defaultStrategy) {
        this.logger.error(NO_STRATEGY_ERROR);
      }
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
        // BetterAuth not available - that's fine for JWT-only setups
      }

      try {
        this.tokenService = this.moduleRef.get(BetterAuthTokenService, { strict: false });
      } catch {
        // BetterAuthTokenService not available
      }

      this.servicesResolved = true;
    }

    /**
     * Check if user can activate the route
     */
    async canActivate(context: ExecutionContext): Promise<boolean> {
      const args = context.getArgs();
      if (args.length > 0 && args[args.length - 1]?.operation?.operation === 'subscription') {
        return true;
      }

      const options = { ...defaultOptions, ...this.options };
      const request = this.getRequest(context);
      // An agent function / MCP call without a request is anonymous (nestjs-ai plan §1): this guard authenticates, so
      // it refuses — Passport would otherwise be handed nothing, or the call's arguments.
      if (!request && isAgentCallContext(context)) {
        throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
      }
      const existingUser = request?.[options.property || defaultOptions.property];

      // An API token was already authenticated by CoreApiTokenMiddleware. Neither Passport nor
      // BetterAuthTokenService knows its credential, so verifying it again here refused every token with
      // 401 — also on a route that released it via @ApiTokenScopes(). The route is decided here with the
      // same function the role guards use (deny by default, scopes, tenant binding), so the policy holds
      // even where this guard runs without a framework role guard in front of it.
      if (getApiTokenContext(existingUser) && isSatisfiedByApiToken(type || this.options?.defaultStrategy)) {
        enforceApiTokenRoute({ controllerClass: context.getClass(), handler: context.getHandler(), request });
        request[options.property || defaultOptions.property] = this.handleRequest(null, existingUser, null, context);
        return true;
      }

      // Check if user is already authenticated via Better-Auth middleware
      // Only skip Passport for Better-Auth users (marked with _authenticatedViaBetterAuth)
      // This ensures JWT_REFRESH guard still validates refresh tokens properly
      if (existingUser && existingUser._authenticatedViaBetterAuth === true) {
        // User is authenticated via Better-Auth - skip Passport authentication
        // Validate through handleRequest to ensure role checks work
        const validatedUser = this.handleRequest(null, existingUser, null, context);
        request[options.property || defaultOptions.property] = validatedUser;
        return true;
      }

      // For BETTER_AUTH strategy, use BetterAuthTokenService directly (no Passport)
      if (type === AuthGuardStrategy.BETTER_AUTH) {
        return this.handleBetterAuthStrategy(context, request, options);
      }

      // Proceed with Passport authentication for other strategies
      // On an agent / MCP call the second argument is the call, not a response: Passport gets the request's own
      // response object (Express sets `req.res`).
      const response = isAgentCallContext(context) ? request?.res : context?.switchToHttp()?.getResponse();
      const passportFn = createPassportContext(request, response);
      const user = await passportFn(
        type || this.options?.defaultStrategy,
        options,
        (err: any, currentUser: any, info: any) => this.handleRequest(err, currentUser, info, context),
      );
      request[options.property || defaultOptions.property] = user;
      return true;
    }

    /**
     * Handle BETTER_AUTH strategy authentication.
     * Validates tokens via BetterAuthTokenService without using Passport.
     */
    private async handleBetterAuthStrategy(
      context: ExecutionContext,
      request: any,
      options: AuthModuleOptions,
    ): Promise<boolean> {
      // Resolve services lazily
      this.resolveServices();

      if (!this.betterAuthService?.isEnabled()) {
        this.logger.warn('BETTER_AUTH strategy used but BetterAuth is not enabled');
        throw new InvalidTokenException();
      }

      // Try to validate token via BetterAuthTokenService
      const user = await this.verifyBetterAuthToken(request);

      if (!user) {
        throw new InvalidTokenException();
      }

      // Validate through handleRequest and set user on request
      const validatedUser = this.handleRequest(null, user, null, context);
      request[options.property || defaultOptions.property] = validatedUser;
      return true;
    }

    /**
     * Verify BetterAuth token (JWT or session) and load the corresponding user.
     *
     * Delegates to BetterAuthTokenService for token verification and user loading.
     *
     * @param request - HTTP request object
     * @returns User object if verification succeeds, null otherwise
     */
    private async verifyBetterAuthToken(request: any): Promise<BetterAuthenticatedUser | null> {
      if (!this.tokenService) {
        return null;
      }

      try {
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
     * Prepare request
     */
    getRequest<T = any>(context: ExecutionContext): T {
      // An agent function / MCP call: the request it runs in, never its arguments (nestjs-ai plan §1)
      if (isAgentCallContext(context)) {
        return (resolveAgentCallRequest(context) ?? null) as T;
      }

      // Try to get request GraphQL context
      try {
        const ctx = GqlExecutionContext.create(context)?.getContext();
        if (ctx?.req) {
          return ctx.req;
        }
      } catch {
        // GraphQL context not available
      }

      // Else return HTTP request
      return context && context.switchToHttp() ? context.switchToHttp().getRequest() : null;
    }

    /**
     * Login for session handling
     */
    async logIn<TRequest extends { logIn: (...params: any[]) => any } = any>(request: TRequest) {
      const user = request[this.options?.property || defaultOptions.property];
      await new Promise<void>((resolve, reject) => request.logIn(user, (err: any) => (err ? reject(err) : resolve())));
    }

    /**
     * Process request
     */
    handleRequest(err: Error | null, user: any, info: any, _context: ExecutionContext): TUser {
      if (err) {
        // The user lookup failed because the database is unreachable: 503, not "invalid token" (12.16.0)
        rethrowDatabaseOutage(err);
        throw new InvalidTokenException();
      }
      if (!user) {
        if (info?.name === 'TokenExpiredError') {
          if (type === AuthGuardStrategy.JWT_REFRESH) {
            throw new ExpiredRefreshTokenException();
          } else {
            throw new ExpiredTokenException();
          }
        }
        throw new InvalidTokenException();
      }
      return user;
    }
  }

  const guard = mixin<MixinAuthGuard>(MixinAuthGuard);
  return guard;
}

/**
 * Export AuthGuard
 */
export const AuthGuard: (type?: AuthGuardStrategy | string | string[]) => Type<IAuthGuard> = memoize(createAuthGuard);
