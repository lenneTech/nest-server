import {
  All,
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  Optional,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiExcludeEndpoint,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiTags,
} from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import type { Request, Response } from 'express';

import { Roles } from '../../common/decorators/roles.decorator.js';
import { RoleEnum } from '../../common/enums/role.enum.js';
import { isCookiesEnabled, isExposeTokenInBodyEnabled } from '../../common/helpers/cookies.helper.js';
import type { ICookiesConfig } from '../../common/interfaces/server-options.interface.js';
import { maskEmail, maskToken } from '../../common/helpers/logging.helper.js';
import { ConfigService } from '../../common/services/config.service.js';
import { rethrowDatabaseOutage } from '../../common/helpers/database-outage.helper.js';
import { ErrorCode } from '../error-code/error-codes.js';
import {
  BetterAuthSignInResponse,
  hasSession,
  hasUser,
  requires2FA,
  sessionTokenFromResponse,
} from './better-auth.types.js';
import { applyBetterAuthClientIp } from './core-better-auth-client-ip.helper.js';
import { BetterAuthCookieHelper, createCookieHelper } from './core-better-auth-cookie.helper.js';
import {
  CoreBetterAuthEmailVerificationService,
  type ResendVerificationReason,
} from './core-better-auth-email-verification.service.js';
import { CoreBetterAuthSignUpValidatorService } from './core-better-auth-signup-validator.service.js';
import { bearerTokenFromHeader, isJwtShaped, isSessionToken } from './core-better-auth-token.helper.js';
import { presentTwoFactorMethods } from './core-better-auth-two-factor.helper.js';
import { BetterAuthSessionUser, CoreBetterAuthUserMapper } from './core-better-auth-user.mapper.js';
import { convertExpressHeaders, toWebRequest } from './core-better-auth-web.helper.js';
import { CoreBetterAuthService } from './core-better-auth.service.js';
import { registerBetterAuthHandlerClass } from './core-better-auth.registry.js';

// ===================================================================================================================
// Response Models
// ===================================================================================================================

/**
 * Session info for REST responses
 *
 * NOTE: The session token is NOT included in this response for security reasons.
 * It is set as an httpOnly cookie instead.
 */
export class CoreBetterAuthSessionInfo {
  @ApiProperty({ description: 'Session expiration time' })
  expiresAt: string;

  @ApiProperty({ description: 'Session ID' })
  id: string;
}

/**
 * User model for REST responses
 */
export class CoreBetterAuthUserResponse {
  @ApiProperty({ description: 'User email address' })
  email: string;

  @ApiProperty({ description: 'Whether email is verified' })
  emailVerified: boolean;

  @ApiProperty({ description: 'User ID from Better-Auth' })
  id: string;

  @ApiProperty({ description: 'User display name' })
  name: string;

  @ApiProperty({
    description: 'Roles of the user (e.g. ["admin"]) — populated from the synced legacy user.',
    isArray: true,
    required: false,
    type: String,
  })
  roles?: string[];

  @ApiProperty({ description: 'Whether 2FA is enabled', required: false })
  twoFactorEnabled?: boolean;
}

/**
 * Standard auth response
 */
export class CoreBetterAuthResponse {
  @ApiProperty({ description: 'Whether email verification is required before login', required: false })
  emailVerificationRequired?: boolean;

  @ApiProperty({ description: 'Error message if failed', required: false })
  error?: string;

  @ApiProperty({ description: 'Whether 2FA is required', required: false })
  requiresTwoFactor?: boolean;

  @ApiProperty({ description: 'Session information', required: false, type: CoreBetterAuthSessionInfo })
  session?: CoreBetterAuthSessionInfo;

  @ApiProperty({ description: 'Whether operation succeeded' })
  success: boolean;

  @ApiProperty({ description: 'JWT token (if JWT plugin enabled)', required: false })
  token?: string;

  @ApiProperty({
    description:
      'The second factors the user can answer with when requiresTwoFactor is true: `otp` (a code by e-mail, ' +
      'POST two-factor/send-otp then two-factor/verify-otp) and/or `totp` (an authenticator app, two-factor/verify-totp)',
    isArray: true,
    required: false,
    type: String,
  })
  twoFactorMethods?: string[];

  @ApiProperty({ description: 'User information', required: false, type: CoreBetterAuthUserResponse })
  user?: CoreBetterAuthUserResponse;
}

// ===================================================================================================================
// Type Guards
// ===================================================================================================================

/**
 * Sign-in input DTO
 */
export class CoreBetterAuthSignInInput {
  // Validated, not merely documented. Without these the sign-in endpoint — the
  // most-probed surface of any deployment — answered malformed input with a
  // 500 from the first property read, which tells a client to retry something
  // that can never work and buries real faults in the same bucket.
  @ApiProperty({ description: 'User email address', example: 'user@example.com' })
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @ApiProperty({ description: 'User password' })
  @IsNotEmpty()
  @IsString()
  password: string;
}

/**
 * Input of `POST /iam/resend-verification-email`: the token of a verification link, an expired one included
 */
export class CoreBetterAuthResendVerificationInput {
  @ApiProperty({ description: 'The token of the verification link, also when it has expired' })
  @IsNotEmpty()
  @IsString()
  token: string;
}

/**
 * Answer of `POST /iam/resend-verification-email`. It says nothing about the account: `reason` depends on the token
 * alone, and apart from it the answer is the same whatever happened.
 */
export class CoreBetterAuthResendVerificationResponse {
  @ApiProperty({
    description: 'The address the token belongs to, masked (k***@example.com); null for an invalid token',
    nullable: true,
    type: String,
  })
  email: null | string;

  @ApiProperty({
    description:
      'Only set when no mail is sent because of the token itself. EMAIL_CHANGE: the link belongs to a change of the ' +
      'address, which has to be started again',
    enum: ['EMAIL_CHANGE'],
    required: false,
  })
  reason?: ResendVerificationReason;

  @ApiProperty({ description: 'Always true' })
  success: boolean;
}

/**
 * Sign-up input DTO
 */
export class CoreBetterAuthSignUpInput {
  @ApiProperty({ description: 'User email address', example: 'user@example.com' })
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @ApiProperty({ description: 'Display name', example: 'John Doe', required: false })
  @IsOptional()
  @IsString()
  name?: string;

  @ApiProperty({ description: 'User password (min 8 characters)' })
  @IsNotEmpty()
  @IsString()
  password: string;

  // Deliberately left without a validator, unlike its three neighbours. Whether this field is
  // REQUIRED is a policy question the framework cannot answer here — it depends on
  // `betterAuth.signUpValidation`, which the handler consults through
  // CoreBetterAuthSignUpValidatorService before anything else happens. A `@IsNotEmpty()` here would
  // hard-code "consent is mandatory" into the DTO and reject a sign-up for a deployment that never
  // asked for consent, with a message that names the wrong cause. The others carry validators
  // because "an email must look like an email" needs no policy.
  @ApiProperty({ description: 'Whether user accepted terms and privacy policy', required: false })
  @IsBoolean()
  @IsOptional()
  termsAndPrivacyAccepted?: boolean;
}

// ===================================================================================================================
// Controller
// ===================================================================================================================

/**
 * Core Better-Auth REST Controller
 *
 * Provides REST endpoints for Better-Auth authentication operations.
 * This controller follows the same pattern as CoreAuthController and can be
 * extended by project-specific implementations.
 *
 * ## Why Custom Controller Instead of Native Better-Auth Endpoints?
 *
 * This controller implements custom endpoints rather than directly using Better-Auth's
 * native API. This architecture is **necessary** for nest-server's requirements:
 *
 * ### 1. Better-Auth Hooks Cannot:
 * - Access plaintext passwords in after-hooks (needed for Legacy sync)
 * - Modify HTTP responses (needed for custom response format)
 * - Set cookies (needed for multi-cookie auth strategy)
 * - Access NestJS Dependency Injection (needed for UserService, etc.)
 *
 * ### 2. Custom Endpoints Enable:
 * - **Hybrid Auth**: Bidirectional Legacy Auth ↔ Better-Auth synchronization
 * - **Password Normalization**: SHA256 pre-hashing for security
 * - **Legacy Migration**: Automatic migration of legacy users on sign-in
 * - **Multi-Cookie Support**: Setting multiple auth cookies for compatibility
 * - **Role Mapping**: Integration with nest-server's role-based access control
 *
 * ### 3. Native Handler Where Possible:
 * Despite custom endpoints, we use `authInstance.handler()` for:
 * - Plugin routes (Passkey, 2FA, OAuth)
 * - 2FA verification (for correct cookie handling)
 * - All plugin-provided functionality
 *
 * See README.md section "Architecture: Why Custom Controllers?" for details.
 *
 * @example
 * ```typescript
 * // In your project - src/server/modules/better-auth/better-auth.controller.ts
 * @Controller('iam')
 * export class BetterAuthController extends CoreBetterAuthController {
 *   constructor(
 *     betterAuthService: CoreBetterAuthService,
 *     userMapper: CoreBetterAuthUserMapper,
 *     configService: ConfigService,
 *     private readonly emailService: EmailService,
 *   ) {
 *     super(betterAuthService, userMapper, configService);
 *   }
 *
 *   override async signUp(res: Response, input: CoreBetterAuthSignUpInput) {
 *     const result = await super.signUp(res, input);
 *     if (result.success && result.user) {
 *       await this.emailService.sendWelcomeEmail(result.user.email);
 *     }
 *     return result;
 *   }
 * }
 * ```
 */
@ApiTags('Better-Auth')
@Controller('iam')
@Roles(RoleEnum.ADMIN)
export class CoreBetterAuthController {
  protected readonly logger = new Logger(CoreBetterAuthController.name);
  protected readonly cookieHelper: BetterAuthCookieHelper;

  constructor(
    protected readonly betterAuthService: CoreBetterAuthService,
    protected readonly userMapper: CoreBetterAuthUserMapper,
    protected readonly configService: ConfigService,
    @Optional() protected readonly signUpValidator?: CoreBetterAuthSignUpValidatorService,
    @Optional() protected readonly emailVerificationService?: CoreBetterAuthEmailVerificationService,
  ) {
    // Detect if Legacy Auth is active (for < 11.7.0 compatibility)
    // Legacy Auth is active when JWT secret is configured
    const jwtConfig = this.configService.getFastButReadOnly('jwt');
    const legacyAuthEnabled = !!(jwtConfig?.secret || jwtConfig?.secretOrPrivateKey);

    // Get Better-Auth secret for cookie signing
    // CRITICAL: Cookies must be signed for Passkey/2FA to work
    const betterAuthConfig = this.betterAuthService.getConfig();

    // Initialize cookie helper with Legacy Auth detection, secret, and optional cross-subdomain domain
    this.cookieHelper = createCookieHelper(
      this.betterAuthService.getBasePath(),
      {
        domain: this.betterAuthService.getCookieDomain(),
        env: this.configService.getFastButReadOnly<string>('env'),
        legacyCookieEnabled: legacyAuthEnabled,
        secret: betterAuthConfig?.secret,
        // Mirror Better-Auth's own `Secure` decision, so the cookie this controller writes and the
        // one Better-Auth's handlers write follow the same transport rule on every https deployment.
        // Optional call: a project's test stub of the service may predate the method.
        secureTransport: this.betterAuthService.usesSecureCookies?.() === true,
      },
      this.logger,
    );
  }

  // ===================================================================================================================
  // Token Resolution
  // ===================================================================================================================

  /**
   * Resolves a session token to a JWT when cookies are disabled and JWT is enabled.
   * Delegates to CoreBetterAuthService.resolveJwtToken().
   *
   * @param token - The token from BetterAuth response (may be session token or JWT)
   * @returns A proper JWT token, or the original token if conversion is not needed/possible
   */
  protected async resolveJwtToken(token: string | undefined): Promise<string | undefined> {
    return this.betterAuthService.resolveJwtToken(token);
  }

  // ===================================================================================================================
  // Feature Discovery
  // ===================================================================================================================

  /**
   * Get enabled Better-Auth features
   *
   * Returns public feature flags for client-side feature detection.
   * This allows frontends to adapt their UI based on enabled features
   * (e.g., show/hide email verification step, passkey options, etc.).
   *
   * @since 11.13.0
   */
  @ApiOkResponse({ description: 'Better-Auth feature flags' })
  @ApiOperation({
    description: 'Get enabled Better-Auth features for client-side feature detection',
    summary: 'Get Features',
  })
  @Get('features')
  @Roles(RoleEnum.S_EVERYONE)
  getFeatures(): Record<string, boolean | number | string[]> {
    return {
      emailAndPassword: this.betterAuthService.isEmailAndPasswordEnabled(),
      emailVerification: this.emailVerificationService?.isEnabled() ?? false,
      enabled: this.betterAuthService.isEnabled(),
      jwt: this.betterAuthService.isJwtEnabled(),
      passkey: this.betterAuthService.isPasskeyEnabled(),
      resendCooldownSeconds: this.emailVerificationService?.getConfig()?.resendCooldownSeconds ?? 60,
      // POST /iam/resend-verification-email: a page may offer "send a new email" with the token of the link alone
      resendVerificationByToken: this.emailVerificationService?.isEnabled() ?? false,
      signUpChecks: this.signUpValidator?.isEnabled() ?? false,
      signUpEnabled: this.betterAuthService.isSignUpEnabled(),
      socialProviders: this.betterAuthService.getEnabledSocialProviders(),
      twoFactor: this.betterAuthService.isTwoFactorEnabled(),
      // The second factors the server offers (12.20.1): `otp` (codes by e-mail), `totp` (authenticator app)
      twoFactorMethods: this.betterAuthService.getTwoFactorMethods(),
    };
  }

  /**
   * The second factors a user with a pending two-factor sign-in can answer with (12.20.1): Better-Auth names them in
   * its answer, `presentTwoFactorMethods()` leaves out the e-mail code for a user with an authenticator app (the code
   * mail withholds it from them too). Never throws: the list only guides the client, and a failure to read it must not
   * turn a correct password into a refused sign-in — it is then left out.
   */
  protected async twoFactorMethodsOf(nativeResponse: globalThis.Response): Promise<string[] | undefined> {
    try {
      const body = (await nativeResponse.json()) as { twoFactorMethods?: unknown } | null;
      return presentTwoFactorMethods(body?.twoFactorMethods, this.betterAuthService.getTwoFactorSettings());
    } catch {
      return undefined;
    }
  }

  // ===================================================================================================================
  // Authentication Endpoints
  // ===================================================================================================================

  /**
   * Sign in with email and password
   *
   * **Why Custom Implementation (not hooks):**
   * - Hooks cannot access plaintext password for legacy migration
   * - Hooks cannot modify response format
   * - Hooks cannot set multi-cookie auth strategy
   *
   * **Flow:**
   * 1. Try legacy user migration if the user exists in legacy system
   *    → Requires plaintext password (unavailable in after-hooks)
   * 2. Normalize password to SHA256 format for Better Auth
   * 3. Call Better Auth API directly for consistent response format
   * 4. For 2FA: Use native handler to ensure cookies are set correctly
   *    → Hooks cannot set cookies, so we use authInstance.handler()
   * 5. Return response with multiple auth cookies
   *    → Hooks cannot modify response or set cookies
   *
   * @see README.md "Architecture: Why Custom Controllers?"
   */
  @ApiBody({ type: CoreBetterAuthSignInInput })
  @ApiCreatedResponse({ description: 'Signed in successfully', type: CoreBetterAuthResponse })
  @ApiOperation({ description: 'Sign in via Better-Auth with email and password', summary: 'Sign In' })
  @HttpCode(HttpStatus.OK)
  @Post('sign-in/email')
  @Roles(RoleEnum.S_EVERYONE)
  async signIn(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() input: CoreBetterAuthSignInInput,
  ): Promise<CoreBetterAuthResponse> {
    this.ensureEnabled();

    // A request with no body at all reaches here as `undefined`, and every line
    // below reads `input.email`. Without this the caller gets a 500 for what is
    // plainly their own malformed request — and a 500 tells a client to retry
    // later, which will never help. The legacy sign-in answered this case with
    // a 400 "Missing input"; keep that contract.
    if (!input) {
      throw new BadRequestException('Missing input');
    }

    const api = this.betterAuthService.getApi();
    if (!api) {
      throw new BadRequestException(ErrorCode.BETTERAUTH_API_NOT_AVAILABLE);
    }

    // Step 1: Try legacy user migration BEFORE Better Auth handles the request
    // This allows users who exist in legacy system to be migrated automatically
    // `true` also means "already migrated" (every sign-in of a user with a synchronised legacy password); the mapper
    // logs a real migration itself (12.7.2, DEV-4128)
    try {
      await this.userMapper.migrateAccountToIam(input.email, input.password);
    } catch (error) {
      rethrowDatabaseOutage(error);
      // Migration failure is not fatal - user might not exist in legacy or already migrated
      this.logger.debug(`Legacy migration check: ${error instanceof Error ? error.message : 'not needed'}`);
    }

    // Step 2: Normalize password for Better Auth (SHA256 format)
    const normalizedPassword = this.userMapper.normalizePasswordForIam(input.password);

    // Step 3: Call Better Auth API to check response type
    try {
      const response = (await api.signInEmail({
        body: {
          email: input.email,
          password: normalizedPassword,
        },
        // With a request, Better-Auth answers a Response by default; this controller reads the data.
        asResponse: false,
        request: this.csrfCheckedRequest(req ?? (res as any)?.req, '/sign-in/email'),
      })) as BetterAuthSignInResponse | null;

      if (!response) {
        throw new UnauthorizedException(ErrorCode.INVALID_CREDENTIALS);
      }

      // Check for 2FA requirement
      // When 2FA is required, we need to use the native Better Auth handler
      // because api.signInEmail() doesn't return the session token needed for 2FA verification
      if (requires2FA(response)) {
        // Defense-in-depth: Check email verification even for 2FA users
        // Without this, users with 2FA enabled but unverified email could bypass verification
        await this.checkEmailVerificationByEmail(input.email);

        this.logger.debug(
          `2FA required for ${maskEmail(input.email)}, forwarding to native handler for cookie handling`,
        );

        // Forward to native Better Auth handler which sets the session cookie correctly
        // We need to modify the request body to use the normalized password
        const authInstance = this.betterAuthService.getInstance();
        if (!authInstance) {
          throw new InternalServerErrorException(ErrorCode.BETTERAUTH_NOT_INITIALIZED);
        }

        // Create a modified request body with normalized password
        const modifiedBody = JSON.stringify({
          email: input.email,
          password: normalizedPassword,
        });

        // Build the sign-in URL
        const basePath = this.betterAuthService.getBasePath();
        const baseUrl = this.betterAuthService.getBaseUrl();
        const signInUrl = new URL(`${basePath}/sign-in/email`, baseUrl);

        // Create a new Web Request for Better Auth's native handler
        const nativeHeaders = new Headers({
          'Content-Type': 'application/json',
          Origin: req.headers.origin || baseUrl,
        });
        // The handler runs Better-Auth's rate limit (3 per 10 s on /sign-in). Without the client IP every 2FA sign-in
        // of every user counted against ONE shared counter (`no-trusted-ip|/sign-in/email`) in production (12.15.4).
        applyBetterAuthClientIp(nativeHeaders, req);
        const webRequest = new globalThis.Request(signInUrl.toString(), {
          body: modifiedBody,
          headers: nativeHeaders,
          method: 'POST',
        });

        // Call Better Auth's native handler
        const nativeResponse = await authInstance.handler(webRequest);

        // Extract and forward Set-Cookie headers
        const setCookieHeaders = nativeResponse.headers.getSetCookie?.() || [];
        for (const cookie of setCookieHeaders) {
          res.setHeader('Set-Cookie', cookie);
        }

        // Return the structured response, with the second factors this user can answer with (12.20.1)
        return {
          requiresTwoFactor: true,
          success: false,
          twoFactorMethods: await this.twoFactorMethodsOf(nativeResponse),
        };
      }

      // Check if response indicates an error
      const responseAny = response as any;
      if (responseAny?.error || responseAny?.code === 'CREDENTIAL_ACCOUNT_NOT_FOUND') {
        throw new UnauthorizedException(ErrorCode.INVALID_CREDENTIALS);
      }

      if (hasUser(response)) {
        // Check email verification before allowing login
        this.checkEmailVerification(response.user);

        // Link or create user in our database (in case it doesn't exist)
        await this.userMapper.linkOrCreateUser(response.user);

        const mappedUser = await this.userMapper.mapSessionUser(response.user);

        // Get token: JWT accessToken > top-level token > session.token
        const rawToken =
          responseAny.accessToken || responseAny.token || (hasSession(response) ? response.session.token : undefined);
        // `rawToken` prefers the top-level token; `sessionTokenForCookie()` prefers `session.token`.
        // The inversion is deliberate: the body wants whatever Better-Auth called the token, the
        // cookie wants the stored session value specifically.
        const token = await this.resolveJwtToken(rawToken);

        // Kept separately from `token`: `resolveJwtToken` turns the session token into a JWT when
        // the body is meant to carry one, and the cookie must not get that JWT.
        const sessionToken = this.sessionTokenForCookie(response);

        const result: CoreBetterAuthResponse = {
          requiresTwoFactor: false,
          session: hasSession(response) ? this.mapSession(response.session) : undefined,
          success: true,
          token,
          user: mappedUser ? this.mapUser(response.user, mappedUser) : undefined,
        };

        return this.processCookies(res, result, sessionToken);
      }

      throw new UnauthorizedException(ErrorCode.INVALID_CREDENTIALS);
    } catch (error) {
      rethrowDatabaseOutage(error);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.debug(`Sign-in error: ${errorMessage}`);

      if (error instanceof UnauthorizedException) {
        throw error;
      }
      this.rethrowCsrfRefusal(error, 'sign-in');

      throw new UnauthorizedException(ErrorCode.INVALID_CREDENTIALS);
    }
  }

  /**
   * Sign up with email and password
   *
   * **Why Custom Implementation (not hooks):**
   * - After-hooks don't have access to plaintext password
   *   → Cannot call syncPasswordToLegacy() in hooks
   * - Hooks cannot access NestJS services
   *   → Cannot use UserMapper for user linking
   * - Hooks cannot modify response format
   *
   * **Custom Logic:**
   * 1. Normalize password to SHA256 for Better Auth storage
   * 2. Create user via Better Auth API
   * 3. Link user to Legacy system (requires NestJS UserMapper)
   * 4. Sync plaintext password to Legacy Auth (bcrypt hash)
   *    → CRITICAL: This requires plaintext, unavailable in after-hooks
   * 5. Return response with session cookies
   *
   * @see README.md "Architecture: Why Custom Controllers?"
   */
  @ApiBody({ type: CoreBetterAuthSignUpInput })
  @ApiCreatedResponse({ description: 'Signed up successfully', type: CoreBetterAuthResponse })
  @ApiOperation({ description: 'Sign up via Better-Auth with email and password', summary: 'Sign Up' })
  @Post('sign-up/email')
  @Roles(RoleEnum.S_EVERYONE)
  async signUp(
    @Res({ passthrough: true }) res: Response,
    @Body() input: CoreBetterAuthSignUpInput,
  ): Promise<CoreBetterAuthResponse> {
    this.ensureEnabled();
    this.betterAuthService.ensureSignUpEnabled();

    // Same reasoning as in signIn: a body-less request must not become a 500.
    if (!input) {
      throw new BadRequestException('Missing input');
    }

    // Validate sign-up input (termsAndPrivacyAccepted is required by default)
    if (this.signUpValidator) {
      this.signUpValidator.validateSignUpInput({ termsAndPrivacyAccepted: input.termsAndPrivacyAccepted });
    }

    const api = this.betterAuthService.getApi();
    if (!api) {
      throw new BadRequestException(ErrorCode.BETTERAUTH_API_NOT_AVAILABLE);
    }

    // Normalize password to SHA256 format for consistency with Legacy Auth
    const normalizedPassword = this.userMapper.normalizePasswordForIam(input.password);

    try {
      const response = await api.signUpEmail({
        body: {
          email: input.email,
          name: input.name || input.email.split('@')[0],
          password: normalizedPassword,
        },
        // With a request, Better-Auth answers a Response by default; this controller reads the data.
        asResponse: false,
        request: this.csrfCheckedRequest((res as any)?.req, '/sign-up/email'),
      });

      if (!response) {
        throw new BadRequestException(ErrorCode.SIGNUP_FAILED);
      }

      if (hasUser(response)) {
        // An already registered address: with `requireEmailVerification` or `autoSignIn: false` Better-Auth answers it
        // like a new sign-up, with a placeholder user it never stored (enumeration protection). Linking that user
        // re-pointed the real account found by address and overwrote its legacy password with the caller's (12.8.1).
        // The answer below stays that of a new sign-up; only the writes are left out.
        const isPlaceholder = !(await this.betterAuthService.isPersistedUser(response.user.id));

        if (isPlaceholder) {
          // The same bcrypt round as the legacy sync, so the response time does not tell the address exists
          await this.userMapper.equalizeLegacyPasswordSync(input.password);
        } else {
          // Link or create user in our database
          // Pass termsAndPrivacyAccepted to store the acceptance timestamp
          await this.userMapper.linkOrCreateUser(response.user, {
            termsAndPrivacyAccepted: input.termsAndPrivacyAccepted,
          });

          // Sync password to legacy (enables IAM Sign-Up → Legacy Sign-In)
          // Pass the plain password so it can be hashed with bcrypt for Legacy Auth
          await this.userMapper.syncPasswordToLegacy(response.user.id, response.user.email, input.password);
        }

        // A new user has no roles yet; the placeholder must not carry those of the account it stands for
        const mappedUser = isPlaceholder
          ? this.userMapper.mapUnstoredSessionUser(response.user)
          : await this.userMapper.mapSessionUser(response.user);

        // Get token: JWT accessToken > top-level token > session.token
        // Without this, no session cookies are set after sign-up, causing 401 on
        // subsequent authenticated requests (e.g., Passkey, 2FA, /token)
        const responseAny = response as any;
        const rawToken =
          responseAny.accessToken || responseAny.token || (hasSession(response) ? response.session.token : undefined);
        const token = await this.resolveJwtToken(rawToken);

        // If email verification is enabled, revoke the session and don't return session data
        // The user must verify their email before they can use any session
        if (this.emailVerificationService?.isEnabled()) {
          // Revoke the Better-Auth session server-side so the token is invalidated
          // Shared chain, NOT `hasSession(response) ? response.session.token : undefined`: `token` is
          // optional on the guard, so that expression returns `undefined` for a response shape that
          // still carries a revocable token — and the endpoint would then report a revoked session
          // while a live one remained in the database.
          const sessionToken = sessionTokenFromResponse(response);
          if (sessionToken) {
            await this.betterAuthService.revokeSession(sessionToken);
          }
          this.clearAuthCookies(res);
          this.logger.debug(
            `[SignUp] Email verification required for ${maskEmail(response.user.email)}, session revoked`,
          );
          return {
            emailVerificationRequired: true,
            requiresTwoFactor: false,
            success: true,
            user: mappedUser ? this.mapUser(response.user, mappedUser) : undefined,
          };
        }

        const result: CoreBetterAuthResponse = {
          requiresTwoFactor: false,
          session: hasSession(response) ? this.mapSession(response.session) : undefined,
          success: true,
          token,
          user: mappedUser ? this.mapUser(response.user, mappedUser) : undefined,
        };

        // Same as sign-in: the cookie gets the opaque session token, the body keeps whatever
        // `resolveJwtToken` produced.
        return this.processCookies(res, result, this.sessionTokenForCookie(response));
      }

      throw new BadRequestException(ErrorCode.SIGNUP_FAILED);
    } catch (error) {
      rethrowDatabaseOutage(error);
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.debug(`Sign-up error: ${errorMessage}`);
      this.rethrowCsrfRefusal(error, 'sign-up');
      if (errorMessage.includes('already exists')) {
        throw new BadRequestException(ErrorCode.EMAIL_ALREADY_EXISTS);
      }
      throw new BadRequestException(ErrorCode.SIGNUP_FAILED);
    }
  }

  /**
   * The Web `Request` handed to `api.signInEmail()` / `api.signUpEmail()`, so Better-Auth's own CSRF
   * protection runs. Both endpoints carry `formCsrfMiddleware`: it refuses a cross-site NAVIGATION
   * (`Sec-Fetch-Site: cross-site` + `Sec-Fetch-Mode: navigate`, i.e. a form a hostile page submits)
   * and checks a present `Origin` / `Referer` against `trustedOrigins`. It reads them from
   * `ctx.request` — and called without one, the API skipped the check entirely, so a hostile page
   * could sign a visitor in to an account of the attacker's choosing (login CSRF): whatever the
   * visitor did next, including approving an MCP client on the consent page, happened in the
   * attacker's account.
   *
   * Only those signals are forwarded, and only from a request that comes from a browser — login CSRF
   * needs a victim's browser, so a client without one has nothing to protect. A browser sends `Origin`
   * on every POST and `Sec-Fetch-Site` with all fetch metadata; a request carrying neither (nor a
   * `Referer`) is not one. That matters because Node's built-in `fetch` (undici) sends a lone
   * `Sec-Fetch-Mode: cors` and no `Origin`, which Better-Auth reads as a browser request missing its
   * origin and refuses — every server-side script, seeder or SSR route signing in with `fetch` would
   * answer 403. Not the cookie either: its presence alone makes Better-Auth demand an `Origin`, which
   * would refuse non-browser clients that keep a cookie jar (API tests, apps) — a change unrelated to
   * CSRF, since every browser sends `Origin` on a cross-site POST anyway.
   * Returns `undefined` without a request (a subclass calling `super` with a stub), which keeps the
   * call working as before.
   */
  protected csrfCheckedRequest(req: Request | undefined, path: string): globalThis.Request | undefined {
    if (!req?.headers) {
      return undefined;
    }
    const header = (name: string) => {
      const value = req.headers[name];
      return typeof value === 'string' && value ? value : undefined;
    };
    const fromBrowser = ['origin', 'referer', 'sec-fetch-site'].some((name) => header(name));
    const headers = new Headers();
    if (fromBrowser) {
      for (const name of ['origin', 'referer', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site']) {
        const value = header(name);
        if (value) {
          headers.set(name, value);
        }
      }
    }
    // The URL only names the endpoint; the checks read the headers. A missing baseUrl must not turn
    // every sign-in into an error, so it falls back to a placeholder origin.
    const url = new URL(
      `${this.betterAuthService.getBasePath()}${path}`,
      this.betterAuthService.getBaseUrl() || 'http://localhost',
    );
    return new globalThis.Request(url, { headers, method: 'POST' });
  }

  /**
   * Answers a request Better-Auth's CSRF protection refused with 403, not as bad credentials: no
   * sign-in can ever make it succeed, and "invalid credentials" would send whoever debugs a missing
   * `trustedOrigins` entry looking at the password.
   */
  protected rethrowCsrfRefusal(error: unknown, action: string): void {
    const code = (error as { body?: { code?: string } })?.body?.code;
    if (code && ['CROSS_SITE_NAVIGATION_LOGIN_BLOCKED', 'INVALID_ORIGIN', 'MISSING_OR_NULL_ORIGIN'].includes(code)) {
      this.logger.warn(
        `Refused ${action}: ${code} (Better-Auth CSRF protection). If this is your own frontend, add its origin to ` +
          'cors.allowedOrigins — an explicit betterAuth.trustedOrigins replaces the derived list.',
      );
      throw new ForbiddenException(ErrorCode.ACCESS_DENIED);
    }
  }

  /**
   * Sign out (logout)
   *
   * **Why Custom Implementation (not hooks):**
   * - Must clear session cookies (basePath.session_token + optional legacy token)
   * - Hooks cannot modify response or set/clear cookies
   *
   * NOTE: Better-Auth uses POST for sign-out (matches better-auth convention)
   *
   * @see README.md "Architecture: Why Custom Controllers?"
   */
  /**
   * Send a new verification mail for the token of a verification link — an expired one is the case this exists for.
   * The address never travels: the server reads it from the token, and the answer carries it masked.
   *
   * Never verifies, signs in or creates a session. The answer is the same whether the account exists, is already
   * verified, or a mail went out; only the token of an address change is told apart (`reason: 'EMAIL_CHANGE'`).
   * See `CoreBetterAuthEmailVerificationService.resendVerificationByToken()` for the checks and the rate limits
   * (429 `LTNS_0020`).
   */
  @ApiBody({ type: CoreBetterAuthResendVerificationInput })
  @ApiOkResponse({
    description:
      'email is the masked address of the token, or null for an invalid token; reason is EMAIL_CHANGE for the link of ' +
      'an address change, which sends nothing. Nothing tells whether the account exists or a mail went out',
    type: CoreBetterAuthResendVerificationResponse,
  })
  @ApiOperation({
    description: 'Send a new verification email for the token of a verification link, also an expired one',
    summary: 'Resend Verification Email by Token',
  })
  @HttpCode(HttpStatus.OK)
  @Post('resend-verification-email')
  @Roles(RoleEnum.S_EVERYONE)
  async resendVerificationEmail(
    @Req() req: Request,
    @Body() input: CoreBetterAuthResendVerificationInput,
  ): Promise<CoreBetterAuthResendVerificationResponse> {
    if (!this.emailVerificationService) {
      return { email: null, success: true };
    }
    return this.emailVerificationService.resendVerificationByToken(
      this.betterAuthService.getInstance(),
      input?.token,
      req.ip,
    );
  }

  @ApiOkResponse({ description: 'Signed out successfully', type: CoreBetterAuthResponse })
  @ApiOperation({ description: 'Sign out from Better-Auth', summary: 'Sign Out' })
  @Post('sign-out')
  @Roles(RoleEnum.S_EVERYONE)
  async signOut(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<CoreBetterAuthResponse> {
    if (!this.betterAuthService.isEnabled()) {
      return { success: true };
    }

    try {
      // The session the middleware validated first — for a JWT request the JWT's own session (12.11.0) —, then the
      // session cookie. Until 12.11.0 a JWT client's sign-out read the cookie alone, found none and ended nothing: the
      // answer said success, and the session and every JWT issued from it lived on.
      const sessionToken = this.getSessionTokenFromRequest(req);

      if (sessionToken) {
        await this.betterAuthService.revokeSession(sessionToken);
      }

      // Clear cookies
      this.clearAuthCookies(res);

      return { success: true };
    } catch (error) {
      this.logger.debug(`Sign-out error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      // Still return success - user is logged out from our perspective
      this.clearAuthCookies(res);
      return { success: true };
    }
  }

  /**
   * Get current session
   *
   * **Why Custom Implementation (not hooks):**
   * - Must map Better Auth user to nest-server user with roles
   * - Hooks cannot access NestJS UserMapper service
   * - Custom response format with mapped user data
   *
   * @see README.md "Architecture: Why Custom Controllers?"
   */
  @ApiOkResponse({ description: 'Current session', type: CoreBetterAuthResponse })
  @ApiOperation({ description: 'Get current session from Better-Auth', summary: 'Get Session' })
  @Get('session')
  @Roles(RoleEnum.S_EVERYONE)
  async getSession(@Req() req: Request): Promise<CoreBetterAuthResponse> {
    if (!this.betterAuthService.isEnabled()) {
      return { error: 'Better-Auth is disabled', success: false };
    }

    try {
      const { session, user } = await this.betterAuthService.getSession(req);

      if (!session || !user) {
        return { success: false };
      }

      const mappedUser = await this.userMapper.mapSessionUser(user);

      return {
        session: this.mapSession(session),
        success: true,
        user: mappedUser ? this.mapUser(user, mappedUser) : undefined,
      };
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.debug(`Get session error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return { success: false };
    }
  }

  // ===================================================================================================================
  // Catch-All Route for Better Auth Plugins
  // ===================================================================================================================

  /**
   * Catch-all route for all other Better Auth plugin endpoints.
   *
   * **This route USES the native Better Auth handler** via `authInstance.handler()`.
   * It's the best of both worlds:
   * - Custom endpoints where we need NestJS features (sign-in, sign-up, etc.)
   * - Native handler for plugins that work correctly out-of-the-box
   *
   * **Why Not Fully Native:**
   * Even this catch-all requires custom logic:
   * - Session token injection into request (before-hooks can't inject tokens)
   * - Converting Express Request to Web Standard Request
   *
   * **Handles:**
   * - Passkey/WebAuthn (all endpoints)
   * - Two-Factor Authentication (all endpoints)
   * - Social Login OAuth flows
   * - Email verification
   * - Magic link authentication
   * - Any other Better Auth plugin functionality
   *
   * IMPORTANT: This route must be defined LAST in the controller to ensure
   * it doesn't intercept the explicitly defined routes above.
   *
   * Better Auth handles authentication internally - it returns appropriate
   * errors (401, 403) if a user is not authenticated for protected endpoints.
   *
   * @see README.md "Architecture: Why Custom Controllers?"
   */
  @All('*path')
  @ApiExcludeEndpoint() // A pass-through to Better-Auth: one `/iam/{path}` per HTTP method, with nothing to document
  @Roles(RoleEnum.S_EVERYONE)
  async handlePluginRoutes(@Req() req: Request, @Res() res: Response): Promise<void> {
    return this.handleBetterAuthPlugins(req, res);
  }

  // ===================================================================================================================
  // Helper Methods (protected for extension)
  // ===================================================================================================================

  /**
   * Ensure Better-Auth is enabled
   */
  protected ensureEnabled(): void {
    if (!this.betterAuthService.isEnabled()) {
      throw new BadRequestException(ErrorCode.BETTERAUTH_DISABLED);
    }
  }

  /**
   * Check if email verification is required and the user's email is verified.
   * Throws UnauthorizedException with EMAIL_VERIFICATION_REQUIRED if:
   * - emailVerificationService is available AND enabled
   * - AND the user's email is NOT verified
   *
   * Override this method to customize the email verification check behavior.
   *
   * @param sessionUser - The user from Better-Auth sign-in response
   * @throws UnauthorizedException if email is not verified and verification is required
   */
  protected checkEmailVerification(sessionUser: BetterAuthSessionUser): void {
    if (this.emailVerificationService?.isEnabled() && !sessionUser.emailVerified) {
      this.logger.debug(`[SignIn] Email not verified for ${maskEmail(sessionUser.email)}, blocking login`);
      throw new UnauthorizedException(ErrorCode.EMAIL_VERIFICATION_REQUIRED);
    }
  }

  /**
   * Check email verification by looking up the user by email address.
   *
   * This is used in the 2FA path where the sign-in response does NOT include user data
   * (only a 2FA challenge), so we cannot use checkEmailVerification(sessionUser).
   * Instead, we look up the user via CoreBetterAuthService.isUserEmailVerified().
   *
   * @param email - The email address to check
   * @throws UnauthorizedException if email is not verified and verification is required
   */
  protected async checkEmailVerificationByEmail(email: string): Promise<void> {
    if (!this.emailVerificationService?.isEnabled()) {
      return;
    }

    const verified = await this.betterAuthService.isUserEmailVerified(email);
    if (verified === false) {
      this.logger.debug(`[SignIn/2FA] Email not verified for ${maskEmail(email)}, blocking login`);
      throw new UnauthorizedException(ErrorCode.EMAIL_VERIFICATION_REQUIRED);
    }
  }

  /**
   * Extract session token from request
   *
   * Cookie priority (v11.12+):
   * 1. Authorization: Bearer header (only if it's a session token, NOT a JWT)
   * 2. `{basePath}.session_token` (e.g., `iam.session_token`) - Better-Auth native
   * 3. `token` - Legacy compatibility (only if Legacy Auth might be active)
   *
   * JWTs in the Authorization header are NOT returned here because they cannot
   * be used as session tokens for BetterAuth's plugin endpoints (2FA, Passkey, etc.).
   * The middleware resolves a JWT to its own session separately via getJwtSession().
   */
  protected extractSessionToken(req: Request): null | string {
    // Check Authorization header - only return session tokens, not JWTs
    const bearerToken = bearerTokenFromHeader(req.headers.authorization);
    if (bearerToken && isSessionToken(bearerToken)) {
      return bearerToken;
    }

    // Check cookies - Better-Auth native cookie first, then legacy token
    const cookieName = this.betterAuthService.getSessionCookieName();
    return req.cookies?.[cookieName] || req.cookies?.['token'] || null;
  }

  /**
   * Extract headers for Better-Auth API calls
   */
  protected extractHeaders(req: Request): Headers {
    return convertExpressHeaders(req.headers as Record<string, string | string[] | undefined>);
  }

  /**
   * Map session to response format
   *
   * NOTE: The session token is intentionally NOT included in the response.
   * It is set as an httpOnly cookie for security.
   */
  protected mapSession(
    session: null | undefined | { expiresAt: Date; id: string; token?: string },
  ): CoreBetterAuthSessionInfo | undefined {
    if (!session) return undefined;
    return {
      expiresAt: session.expiresAt instanceof Date ? session.expiresAt.toISOString() : String(session.expiresAt),
      id: session.id,
      // NOTE: token is intentionally NOT returned - it's set as httpOnly cookie
    };
  }

  /**
   * Map user to response format
   *
   * The `mappedUser` parameter is the synced legacy user from `mapSessionUser()` — it
   * carries DB-only fields like `roles` that are not part of the Better-Auth session
   * payload but are required by consumers for admin gating / RBAC. The base
   * implementation forwards `roles` so the client-side state (`useLtAuth().setUser()`
   * cache, `lt-auth-state` cookie) can route admin areas without a second round-trip.
   *
   * Subclasses can override to add project-specific fields (e.g. `status`, `type`).
   *
   * @param sessionUser - The user from Better-Auth session
   * @param mappedUser - The synced user from legacy system (includes `roles`)
   */
  protected mapUser(sessionUser: BetterAuthSessionUser, mappedUser: any): CoreBetterAuthUserResponse {
    return {
      email: sessionUser.email,
      emailVerified: sessionUser.emailVerified || false,
      id: sessionUser.id,
      name: sessionUser.name || sessionUser.email.split('@')[0],
      roles: Array.isArray(mappedUser?.roles) ? mappedUser.roles : [],
    };
  }

  /**
   * The value that belongs in the SESSION COOKIE — never the value destined for the response body.
   *
   * Not to be confused with {@link extractSessionToken}, which reads a token out of an INCOMING
   * request. This one derives it from an OUTGOING Better-Auth response; the two run in opposite
   * directions, which is why they do not share a name.
   *
   * The precedence chain itself lives in {@link sessionTokenFromResponse}, shared with the
   * session-revocation paths so the two cannot drift. What this method adds is the COOKIE-specific
   * half: a JWT-shaped result is refused outright, because Better-Auth resolves a session by the
   * opaque value it stored and a JWT in the cookie would authenticate nothing.
   *
   * Override to source the cookie token differently. `setSessionCookies()` refuses a JWT-shaped
   * value regardless, so an override cannot reintroduce the defect either.
   */
  protected sessionTokenForCookie(response: unknown): string | undefined {
    const resolved = sessionTokenFromResponse(response);
    // A JWT here means somebody handed over the body's value; refuse rather than pass it on.
    return isJwtShaped(resolved) ? undefined : resolved;
  }

  /**
   * Process cookies for response
   *
   * Sets multiple cookies for authentication compatibility using the centralized cookie helper.
   * See BetterAuthCookieHelper for the complete cookie strategy.
   *
   * IMPORTANT: Better Auth's sign-in returns a session token in `result.token`.
   * This is NOT a JWT - it's the session token stored in the database.
   * The JWT plugin generates JWTs separately via the /token endpoint when needed.
   *
   * @param res - Express Response object
   * @param result - The CoreBetterAuthResponse to return
   * @param sessionToken - Optional session token to set in cookies (if not provided, uses result.token)
   */
  protected processCookies(
    res: Response,
    result: CoreBetterAuthResponse,
    sessionToken?: string,
  ): CoreBetterAuthResponse {
    // Cookies config is read per-request (not cached in the constructor) because tests
    // and runtime config changes (e.g. `ConfigService.setProperty('cookies', ...)`) must
    // take effect immediately. The `getFastButReadOnly` call is a single property access
    // on a frozen snapshot — overhead is negligible.
    const cookiesConfig = this.configService.getFastButReadOnly<boolean | ICookiesConfig>('cookies');
    const cookiesEnabled = isCookiesEnabled(cookiesConfig);
    const exposeTokenInBody = isExposeTokenInBodyEnabled(cookiesConfig);

    // If a specific session token is provided, use it directly
    if (sessionToken && cookiesEnabled) {
      this.cookieHelper.setSessionCookies(res, sessionToken, result.session?.id);
      if (!exposeTokenInBody && result.token) {
        delete result.token;
      }
      return result;
    }

    // Otherwise the helper's standard processing. Read this carefully before deleting anything:
    // a TRUTHY `sessionToken` reaches here only when cookies are disabled, in which case
    // `processAuthResult` returns immediately anyway. But `sessionTokenForCookie()` legitimately
    // returns `undefined` — no token in the response, or a JWT it refused — and THAT case falls
    // through with cookies ENABLED, where `cookieToken` falls back to `result.token`, i.e. the
    // body's JWT. What makes that safe is not unreachability; it is `setSessionCookies()` refusing
    // a JWT-shaped value. Remove the refusal and this line reinstates the defect.
    return this.cookieHelper.processAuthResult(res, result, cookiesEnabled, exposeTokenInBody, sessionToken);
  }

  /**
   * Clear authentication cookies using the centralized cookie helper.
   */
  protected clearAuthCookies(res: Response): void {
    this.cookieHelper.clearSessionCookies(res);
  }

  // ===================================================================================================================
  // Better Auth Plugin Handler (shared implementation)
  // ===================================================================================================================

  /**
   * Handler for Better Auth plugin endpoints (Passkey, Social Login, etc.)
   *
   * This method forwards requests to Better Auth's native handler. It enables:
   * - Passkey/WebAuthn registration and authentication
   * - Social Login OAuth flows
   * - Email verification links
   * - Magic link authentication
   * - And other plugin-provided functionality
   *
   * IMPORTANT: This method injects the session token into both cookies AND
   * Authorization header to ensure Better Auth can find the session via
   * multiple lookup strategies.
   */
  @ApiExcludeEndpoint() // Don't show in Swagger docs
  protected async handleBetterAuthPlugins(req: Request, res: Response): Promise<void> {
    this.ensureEnabled();

    const authInstance = this.betterAuthService.getInstance();
    if (!authInstance) {
      throw new InternalServerErrorException(ErrorCode.BETTERAUTH_NOT_INITIALIZED);
    }

    this.logger.debug(`Forwarding to Better Auth: ${req.method} ${req.path}`);

    try {
      // Extract session token from the validated middleware session or cookies
      const sessionToken = this.getSessionTokenFromRequest(req);

      this.logger.debug(`Session token for forwarding: ${maskToken(sessionToken)}`);

      // Get config for signing cookies
      const config = this.betterAuthService.getConfig();

      // Convert Express request to Web Standard Request with enhanced session context
      const webRequest = await toWebRequest(req, {
        basePath: this.betterAuthService.getBasePath(),
        baseUrl: this.betterAuthService.getBaseUrl(),
        logger: this.logger,
        secret: config.secret,
        sessionToken,
      });

      // Call Better Auth's native handler
      const response = await authInstance.handler(webRequest);

      this.logger.debug(`Better Auth handler response status: ${response.status}`);

      // Send the response back
      // Through the token policy: a forwarded route must not hand out what sign-in would not (12.6.1)
      await this.betterAuthService.sendBetterAuthResponse(res, response, { requestSessionToken: sessionToken });
    } catch (error) {
      rethrowDatabaseOutage(error);
      this.logger.error(`Better Auth handler error: ${error instanceof Error ? error.message : 'Unknown error'}`);

      // Re-throw NestJS exceptions. Matching HttpException (not an enumeration of subclasses) keeps
      // any deliberately thrown status intact — an enumeration silently masks everything it forgets
      // (e.g. a 403 from the rights checks) as a 500.
      if (error instanceof HttpException) {
        throw error;
      }

      throw new InternalServerErrorException('Authentication handler error');
    }
  }

  /**
   * Gets the session token from the request.
   * Prioritizes the middleware-validated session, then falls back to cookies.
   */
  private getSessionTokenFromRequest(req: Request): null | string {
    // First, try to get token from middleware-validated session
    const betterAuthReq = req as any;
    if (betterAuthReq.betterAuthSession?.session?.token) {
      return betterAuthReq.betterAuthSession.session.token;
    }

    // Fall back to extracting from cookies
    return this.extractSessionToken(req);
  }
}

registerBetterAuthHandlerClass(CoreBetterAuthController);
