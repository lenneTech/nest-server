import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

import { hasApiTokenCredential } from '../api-token/core-api-token.helpers.js';
import { resolveJwtCookieName } from './better-auth-cookie-prefix.helper.js';
import { reportJwtWhileOff } from './core-better-auth-jwt-default.helper.js';
import { isIamSignOutRequest } from './core-better-auth-outage.helper.js';
import { isLegacyJwt } from './core-better-auth-token.helper.js';
import { BetterAuthSessionUser, CoreBetterAuthUserMapper, MappedUser } from './core-better-auth-user.mapper.js';
import { convertExpressHeaders, extractSessionToken } from './core-better-auth-web.helper.js';
import { CoreBetterAuthService } from './core-better-auth.service.js';
import { classifyDatabaseOutage, rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';

/**
 * Extended Express Request with Better-Auth session data
 */
export interface CoreBetterAuthRequest extends Request {
  betterAuthSession?: {
    session: any;
    user: BetterAuthSessionUser;
  };
  betterAuthUser?: BetterAuthSessionUser;
  user?: MappedUser | Request['user'];
}

/**
 * Middleware that processes Better-Auth sessions and maps users
 *
 * This middleware:
 * 1. Checks if Better-Auth is enabled
 * 2. Validates the session using Better-Auth's API
 * 3. Maps the Better-Auth user to our User model with hasRole() capability
 * 4. Attaches the mapped user to req.user for use with our security decorators
 *
 * Token priority: Authorization header > Cookies
 * The Authorization header is explicitly set by the client and takes precedence
 * over cookies which are implicitly sent by the browser.
 *
 * IMPORTANT: This middleware runs BEFORE guards, so the user will be available
 * for RolesGuard and other security checks.
 */
@Injectable()
export class CoreBetterAuthMiddleware implements NestMiddleware {
  private readonly logger = new Logger(CoreBetterAuthMiddleware.name);

  constructor(
    private readonly betterAuthService: CoreBetterAuthService,
    private readonly userMapper: CoreBetterAuthUserMapper,
  ) {}

  async use(req: CoreBetterAuthRequest, _res: Response, next: NextFunction) {
    // Skip if Better-Auth is not enabled
    if (!this.betterAuthService.isEnabled()) {
      return next();
    }

    // Skip if user is already set (e.g., by JWT auth)
    if (req.user) {
      return next();
    }

    // Leave API tokens to CoreApiTokenMiddleware (recognised by their configured prefix, `apiTokens`).
    // Not even the cookie fallback may run: a request that presents a token is a token request, and a
    // session cookie riding along must not turn it into a session request with the user's full rights.
    if (hasApiTokenCredential(req)) {
      return next();
    }

    // Strategy 1: Try Authorization header (Bearer token) - takes precedence
    // The Authorization header is explicitly set by the client, so it should
    // override cookies which are implicitly sent by the browser.
    if (req.headers.authorization) {
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7) : authHeader;
        const tokenParts = token.split('.').length;
        const isLegacy = tokenParts === 3 && isLegacyJwt(token);

        // Legacy JWTs are handled by Passport in the guard phase.
        // Skip BetterAuth verification but DO NOT return early — continue to
        // cookie fallback strategies so that a valid session cookie can still
        // authenticate the request when the legacy JWT is invalid.
        if (!isLegacy) {
          // Check if token looks like a JWT (has 3 parts)
          if (tokenParts === 3) {
            if (!this.betterAuthService.isJwtEnabled()) {
              reportJwtWhileOff(token, (message) => this.logger.warn(message));
            }
            // Try BetterAuth JWT verification
            if (this.betterAuthService.isJwtEnabled()) {
              const jwtPayload = await this.betterAuthService.verifyJwtFromRequest(req);

              if (jwtPayload?.sub) {
                // JWT payload contains user info - create a session-like user object
                const sessionUser: BetterAuthSessionUser = {
                  email: jwtPayload.email || '',
                  emailVerified: jwtPayload.emailVerified,
                  id: jwtPayload.sub,
                  name: jwtPayload.name,
                };

                req.betterAuthUser = sessionUser;

                // Also resolve the real session from DB so that BetterAuth's plugin endpoints
                // (2FA, Passkey, etc.) can authenticate via session token.
                // Without this, JWT-only clients cannot use plugin routes. The JWT's OWN session (its `sid`), since
                // 12.11.0 — before, the user's newest one, so a sign-out with one device's JWT ended another device.
                try {
                  const sessionResult = await this.betterAuthService.getJwtSession(jwtPayload);
                  if (sessionResult?.session && sessionResult?.user) {
                    req.betterAuthSession = { session: sessionResult.session, user: sessionResult.user };
                  }
                } catch (error) {
                  this.rethrowOutage(error, req);
                  // Session resolution is optional - JWT auth still works for NestJS routes
                }

                // Map the JWT user to our User model with hasRole()
                const mappedUser = await this.userMapper.mapSessionUser(sessionUser);

                if (mappedUser) {
                  req.user = { ...mappedUser, _authenticatedViaBetterAuth: true };
                  return next();
                }
              }
            }
          }

          // If user is still not set, try session token verification as fallback
          // This handles both non-JWT tokens and JWTs that couldn't be verified
          if (!req.user) {
            const sessionResult = await this.betterAuthService.getSessionByToken(token);
            if (sessionResult?.user) {
              req.betterAuthSession = { session: sessionResult.session, user: sessionResult.user };
              req.betterAuthUser = sessionResult.user;

              const mappedUser = await this.userMapper.mapSessionUser(sessionResult.user);
              if (mappedUser) {
                req.user = { ...mappedUser, _authenticatedViaBetterAuth: true };
                return next();
              }
            }
          }
        }
      } catch (error) {
        this.rethrowOutage(error, req);
        this.logger.debug(
          `Authorization header validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }

    // Strategy 2: Try JWT from cookie (for JWT mode when frontend stores JWT as cookie)
    // In JWT mode (cookies=false), the frontend may store the JWT in a cookie
    // (`lt-jwt-token`, `<COOKIE_PREFIX>-jwt-token` with a prefix) instead of sending it as an Authorization header.
    // This bridges the gap between cookie-based frontend storage and JWT verification.
    if (!req.user && !req.headers.authorization && this.betterAuthService.isJwtEnabled()) {
      try {
        // Try parsed cookies first, then raw header (cookie-parser may not have run yet). The name follows
        // COOKIE_PREFIX like the frontend's (`<prefix>-jwt-token`, else `lt-jwt-token`; 12.11.2).
        const jwtCookieName = resolveJwtCookieName();
        let jwtFromCookie = req.cookies?.[jwtCookieName];
        if (!jwtFromCookie && req.headers.cookie) {
          const match = req.headers.cookie.match(
            new RegExp(`(?:^|;\\s*)${jwtCookieName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^;]+)`),
          );
          if (match) {
            jwtFromCookie = decodeURIComponent(match[1]);
          }
        }
        if (jwtFromCookie && jwtFromCookie.split('.').length === 3 && !isLegacyJwt(jwtFromCookie)) {
          const jwtPayload = await this.betterAuthService.verifyJwtFromRequest(req, jwtFromCookie);

          if (jwtPayload?.sub) {
            const sessionUser: BetterAuthSessionUser = {
              email: jwtPayload.email || '',
              emailVerified: jwtPayload.emailVerified,
              id: jwtPayload.sub,
              name: jwtPayload.name,
            };

            req.betterAuthUser = sessionUser;

            // Resolve real DB session for plugin endpoints (2FA, Passkey, etc.)
            try {
              const sessionResult = await this.betterAuthService.getJwtSession(jwtPayload);
              if (sessionResult?.session && sessionResult?.user) {
                req.betterAuthSession = { session: sessionResult.session, user: sessionResult.user };
              }
            } catch (error) {
              this.rethrowOutage(error, req);
              // Session resolution is optional
            }

            const mappedUser = await this.userMapper.mapSessionUser(sessionUser);
            if (mappedUser) {
              req.user = { ...mappedUser, _authenticatedViaBetterAuth: true };
              return next();
            }
          }
        }
      } catch (error) {
        this.rethrowOutage(error, req);
        this.logger.debug(`JWT cookie validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }

    // Strategy 3: Fallback to session-based authentication (cookies)
    // Runs whenever no prior strategy authenticated the user, including when
    // the Authorization header contained an unverifiable token (e.g., expired
    // JWT or invalid legacy JWT). This ensures a valid session cookie can still
    // authenticate the request even if the explicit token is broken.
    if (!req.user) {
      try {
        // When an Authorization header was present but failed to authenticate,
        // skip it in cookie extraction to prevent garbage/invalid tokens from
        // being mistakenly returned as "session tokens" by extractSessionToken().
        const session = await this.getSession(req, {
          skipAuthHeader: !!req.headers.authorization,
        });

        if (session?.user) {
          // Store the original Better-Auth session
          req.betterAuthSession = session;
          req.betterAuthUser = session.user;

          // Map the Better-Auth user to our User model with hasRole()
          const mappedUser = await this.userMapper.mapSessionUser(session.user);

          if (mappedUser) {
            // Attach the mapped user to the request
            // This makes it compatible with @CurrentUser() and RolesGuard
            // Set _authenticatedViaBetterAuth flag so AuthGuard skips Passport JWT verification
            req.user = { ...mappedUser, _authenticatedViaBetterAuth: true };
            return next();
          }
        }
      } catch (error) {
        this.rethrowOutage(error, req);
        this.logger.debug(
          `Session cookie validation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
      }
    }

    next();
  }

  /**
   * Rethrows a database outage (12.16.0: 503, never "no session") — except on the sign-out (`isIamSignOutRequest()`):
   * only the server can clear the httpOnly session cookie, so the sign-out goes on anonymous and
   * `CoreBetterAuthController.signOut()` clears the cookies and answers success.
   */
  protected rethrowOutage(error: unknown, req: Request): void {
    // Only an outage reads the path: every other caught error (a garbage credential) skips it
    if (classifyDatabaseOutage(error) && !isIamSignOutRequest(req, this.betterAuthService.getBasePath())) {
      rethrowDatabaseOutage(error);
    }
  }

  /**
   * Gets the session from Better-Auth using session token from cookies
   *
   * This method first tries to extract the session token from cookies
   * (checking multiple cookie names for compatibility), then validates
   * the session directly from the database using getSessionByToken().
   */
  private async getSession(
    req: Request,
    options?: { skipAuthHeader?: boolean },
  ): Promise<null | { session: any; user: BetterAuthSessionUser }> {
    try {
      // Try to get session token from cookies using shared helper.
      // When skipAuthHeader is true, the Authorization header is ignored so that
      // a garbage/invalid token in the header doesn't prevent cookie-based session
      // resolution (used by the cookie fallback strategy).
      const basePath = this.betterAuthService.getBasePath();
      const sessionToken = extractSessionToken(req, basePath, { skipAuthHeader: options?.skipAuthHeader });

      if (sessionToken) {
        // Use getSessionByToken to validate session directly from database
        const sessionResult = await this.betterAuthService.getSessionByToken(sessionToken);

        if (sessionResult?.user && sessionResult?.session) {
          return sessionResult as { session: any; user: BetterAuthSessionUser };
        }
      }

      // Strategy 2: Fallback to api.getSession() for edge cases
      const api = this.betterAuthService.getApi();
      if (!api) {
        return null;
      }

      // Convert Express headers to the format Better-Auth expects
      const headers = convertExpressHeaders(req.headers as Record<string, string | string[] | undefined>);

      // Call Better-Auth's getSession API
      const response = await api.getSession({ headers });

      if (response && typeof response === 'object' && 'user' in response) {
        return response as { session: any; user: BetterAuthSessionUser };
      }

      return null;
    } catch (error) {
      this.rethrowOutage(error, req);
      this.logger.debug(`getSession error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return null;
    }
  }
}
