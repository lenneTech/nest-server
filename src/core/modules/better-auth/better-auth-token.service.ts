import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '../../common/persistence/mongo/mongoose-compat.js';
import type { Connection } from 'mongoose';

import { isQueryableString } from '../../common/helpers/input.helper.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { BetterAuthenticatedUser } from './better-auth.types.js';
import { BetterAuthMongoUsers, type IamUserLookup } from './core-better-auth-mongo.users.js';
import { getBetterAuthSqlStore } from './core-better-auth-sql.registry.js';
import { CoreBetterAuthService } from './core-better-auth.service.js';

/**
 * Result of token extraction from a request
 */
export interface TokenExtractionResult {
  /** Source of the token (header or cookie) */
  source: 'cookie' | 'header' | null;
  /** The extracted token, if found */
  token: null | string;
}

/**
 * BetterAuthTokenService provides centralized token extraction and user loading
 * for BetterAuth authentication.
 *
 * This service consolidates the token verification logic that was previously
 * duplicated in AuthGuard and RolesGuard, providing:
 * - Token extraction from Authorization header or cookies
 * - JWT token verification via BetterAuth
 * - Session token verification via database lookup
 * - User loading from MongoDB with hasRole() capability
 *
 * @example
 * ```typescript
 * const token = this.tokenService.extractTokenFromRequest(request);
 * if (token) {
 *   const user = await this.tokenService.verifyAndLoadUser(token);
 *   if (user) {
 *     request.user = user;
 *   }
 * }
 * ```
 */
@Injectable()
export class BetterAuthTokenService {
  private readonly logger = new Logger(BetterAuthTokenService.name);

  constructor(
    @Optional() private readonly betterAuthService?: CoreBetterAuthService,
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  /**
   * Extracts a token from the request's Authorization header or cookies.
   *
   * Cookie priority (v11.12+):
   * 1. Authorization header (Bearer token)
   * 2. `{basePath}.session_token` (e.g., `iam.session_token`) - Better-Auth native
   * 3. `token` - Legacy nest-server cookie
   *
   * @param request - HTTP request object with headers and cookies
   * @returns Token extraction result with token and source
   */
  extractTokenFromRequest(request: {
    cookies?: Record<string, unknown>;
    headers?: Record<string, string | string[] | undefined>;
  }): TokenExtractionResult {
    // Try Authorization header first
    const authHeader = request.headers?.authorization || request.headers?.Authorization;
    const headerValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;

    if (headerValue) {
      if (headerValue.startsWith('Bearer ') || headerValue.startsWith('bearer ')) {
        return { source: 'header', token: headerValue.substring(7) };
      }
    }

    // Try cookies - Better-Auth native cookie first, then legacy.
    // Only a non-empty string is a token (DEV-4138): cookie-parser turns a value starting with `j:` into the parsed
    // JSON, so `iam.session_token=j:{"$ne":null}` arrives here as an object — which the session lookup would read as a
    // MongoDB operator and answer with somebody else's session (a number, `j:7`, does the same on MySQL / MariaDB).
    // A non-string cookie is skipped, never passed on.
    if (request.cookies && this.betterAuthService) {
      const cookieName = this.betterAuthService.getSessionCookieName();
      const token = [request.cookies[cookieName], request.cookies['token']].find(isQueryableString);

      if (token) {
        return { source: 'cookie', token };
      }
    }

    return { source: null, token: null };
  }

  /**
   * Verifies a token (JWT or session) and loads the corresponding user from MongoDB.
   *
   * This method tries multiple verification strategies:
   * 1. BetterAuth JWT verification (if JWT plugin is enabled)
   * 2. BetterAuth session token lookup (database lookup)
   *
   * @param token - The token to verify
   * @returns User object with hasRole method, or null if verification fails
   */
  async verifyAndLoadUser(token: string): Promise<BetterAuthenticatedUser | null> {
    if (!this.betterAuthService || !this.users()) {
      return null;
    }

    // Strategy 1: Try JWT verification (if JWT plugin is enabled)
    if (this.betterAuthService.isJwtEnabled()) {
      try {
        const payload = await this.betterAuthService.verifyJwtToken(token);
        if (payload?.sub) {
          const user = await this.loadUserFromPayload(payload);
          if (user) {
            return user;
          }
        }
      } catch (error) {
        rethrowDatabaseOutage(error);
        // Check for token expiration
        if (error instanceof Error && error.message.includes('expired')) {
          this.logger.debug('JWT token expired');
          throw error; // Re-throw for proper handling by guards
        }
        // Other JWT verification failures - try session token next
        this.logger.debug(
          `JWT verification failed, trying session: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }

    // Strategy 2: Try session token lookup (database lookup)
    try {
      const sessionResult = await this.betterAuthService.getSessionByToken(token);
      if (sessionResult?.user) {
        return this.loadUserFromSessionResult(sessionResult.user);
      }
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`Session lookup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }

    return null;
  }

  /**
   * Creates a user object with hasRole method from a MongoDB document.
   *
   * @param user - Raw MongoDB user document
   * @returns User object with hasRole method
   */
  createUserWithHasRole(user: Record<string, unknown>): BetterAuthenticatedUser {
    return {
      ...user,
      _authenticatedViaBetterAuth: true,
      hasRole: (roles: string[]): boolean => {
        const userRoles = user.roles;
        if (!userRoles || !Array.isArray(userRoles)) {
          return false;
        }
        return roles.some((role) => userRoles.includes(role));
      },
      // The row's id as a string, whatever the database: MongoDB's `_id`, the column `id` on SQL
      id: user._id?.toString() || (user.id as string),
    } as BetterAuthenticatedUser;
  }

  /**
   * Where the app user is looked up: the SQL store when Better-Auth runs on SQL, MongoDB otherwise. Ids stay strings
   * here — only the MongoDB lookup knows what an ObjectId is.
   */
  protected users(): IamUserLookup | undefined {
    return getBetterAuthSqlStore() ?? (this.connection ? new BetterAuthMongoUsers(this.connection) : undefined);
  }

  /**
   * Loads a user from JWT payload using direct MongoDB query.
   *
   * @param payload - JWT payload with sub (user ID or iamId)
   * @returns User object with hasRole method, or null if not found
   */
  private async loadUserFromPayload(payload: {
    [key: string]: unknown;
    sub: string;
  }): Promise<BetterAuthenticatedUser | null> {
    const users = this.users();
    if (!users) {
      return null;
    }

    try {
      // By the row's id first, then by iamId
      const user = (await users.findUser({ id: payload.sub })) ?? (await users.findUser({ iamId: payload.sub }));

      if (!user) {
        return null;
      }

      return this.createUserWithHasRole(user);
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(
        `Failed to load user from payload: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }

  /**
   * Loads a user from session result (from getSessionByToken).
   *
   * @param sessionUser - User object from session lookup
   * @returns User object with hasRole method, or null if not found
   */
  private async loadUserFromSessionResult(sessionUser: {
    email?: string;
    id?: string;
  }): Promise<BetterAuthenticatedUser | null> {
    const users = this.users();
    if (!users || !sessionUser) {
      return null;
    }

    try {
      // By email (most reliable), then by iamId, then by the row's id
      const user =
        (await users.findUser({ email: sessionUser.email })) ??
        (await users.findUser({ iamId: sessionUser.id })) ??
        (await users.findUser({ id: sessionUser.id }));

      if (!user) {
        return null;
      }

      return this.createUserWithHasRole(user);
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(
        `Failed to load user from session: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }
}
