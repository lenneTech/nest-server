/**
 * Lenne Tech Nest Server Error Codes - Structured Registry
 *
 * Single Source of Truth for all error codes, messages, and translations.
 * This file serves as the central registry that:
 * - Defines error codes with human-readable messages
 * - Provides translations for multiple languages
 * - Generates the i18n JSON endpoint automatically
 *
 * API Response Format: #PREFIX_XXXX: Short technical description
 * - # = Marker for machine parsing
 * - PREFIX = LTNS (Lenne Tech Nest Server) or project-specific
 * - XXXX = Unique number within range
 * - : = Separator
 * - Description = English developer-friendly message
 *
 * Error code ranges:
 * - LTNS_0001-LTNS_0099: Authentication errors
 * - LTNS_0100-LTNS_0199: Authorization errors
 * - LTNS_0200-LTNS_0299: User errors
 * - LTNS_0300-LTNS_0399: Validation errors
 * - LTNS_0400-LTNS_0499: Resource errors
 * - LTNS_0500-LTNS_0599: File errors
 * - LTNS_0600-LTNS_0699: AI errors
 * - LTNS_0700-LTNS_0799: Offline sync errors
 * - LTNS_0900-LTNS_0999: Internal errors
 *
 * @example
 * ```typescript
 * import { UnauthorizedException } from '@nestjs/common';
 * import { ErrorCode } from '@lenne.tech/nest-server';
 *
 * throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
 * // Response: { statusCode: 401, message: "#LTNS_0100: Unauthorized - User is not logged in" }
 * ```
 */

// =====================================================
// Type Definitions
// =====================================================

/**
 * Structure for a single error definition
 */
export interface IErrorDefinition {
  /** Unique error code (e.g., LTNS_0100) */
  code: string;
  /** English developer message */
  message: string;
  /** Translations for end users */
  translations: {
    [locale: string]: string;
    de: string;
    en: string;
  };
}

/**
 * Registry type for error definitions
 */
export type IErrorRegistry = Record<string, IErrorDefinition>;

// =====================================================
// Core Error Registry (Single Source of Truth)
// =====================================================

/**
 * LTNS Error Registry - Contains all core error definitions
 *
 * Each entry includes:
 * - code: The unique identifier
 * - message: English technical description for developers
 * - translations: Localized messages for end users
 *
 * NOTE: Entries are grouped by error code range for maintainability.
 * Do not sort alphabetically - the numeric grouping is intentional.
 */
export const LtnsErrors = {
  // =====================================================
  // Authentication Errors (LTNS_0001-LTNS_0099)
  // =====================================================

  USER_NOT_FOUND: {
    code: 'LTNS_0001',
    message: 'User not found',
    translations: {
      de: 'Benutzer wurde nicht gefunden.',
      en: 'User not found.',
    },
  },

  INVALID_PASSWORD: {
    code: 'LTNS_0002',
    message: 'Invalid password',
    translations: {
      de: 'Das eingegebene Passwort ist ungültig.',
      en: 'The provided password is invalid.',
    },
  },

  INVALID_TOKEN: {
    code: 'LTNS_0003',
    message: 'Invalid or malformed token',
    translations: {
      de: 'Der Token ist ungültig oder fehlerhaft.',
      en: 'The token is invalid or malformed.',
    },
  },

  TOKEN_EXPIRED: {
    code: 'LTNS_0004',
    message: 'Token has expired',
    translations: {
      de: 'Der Token ist abgelaufen. Bitte melden Sie sich erneut an.',
      en: 'The token has expired. Please sign in again.',
    },
  },

  REFRESH_TOKEN_REQUIRED: {
    code: 'LTNS_0005',
    message: 'Refresh token required',
    translations: {
      de: 'Ein Refresh-Token wird benötigt.',
      en: 'A refresh token is required.',
    },
  },

  USER_NOT_VERIFIED: {
    code: 'LTNS_0006',
    message: 'User email not verified',
    translations: {
      de: 'Ihre E-Mail-Adresse wurde noch nicht verifiziert.',
      en: 'Your email address has not been verified yet.',
    },
  },

  // BetterAuth specific errors (LTNS_0010-LTNS_0049)
  INVALID_CREDENTIALS: {
    code: 'LTNS_0010',
    message: 'Invalid credentials',
    translations: {
      de: 'Ungültige Anmeldedaten.',
      en: 'Invalid credentials.',
    },
  },

  INVALID_2FA_CODE: {
    code: 'LTNS_0011',
    message: 'Invalid 2FA code',
    translations: {
      de: 'Der 2FA-Code ist ungültig.',
      en: 'The 2FA code is invalid.',
    },
  },

  TWO_FACTOR_NOT_ENABLED: {
    code: 'LTNS_0012',
    message: 'Two-factor authentication is not enabled',
    translations: {
      de: 'Zwei-Faktor-Authentifizierung ist nicht aktiviert.',
      en: 'Two-factor authentication is not enabled.',
    },
  },

  TWO_FACTOR_NOT_ENABLED_SERVER: {
    code: 'LTNS_0013',
    message: 'Two-factor authentication is not enabled on this server',
    translations: {
      de: 'Zwei-Faktor-Authentifizierung ist auf diesem Server nicht aktiviert.',
      en: 'Two-factor authentication is not enabled on this server.',
    },
  },

  PASSKEY_NOT_ENABLED_SERVER: {
    code: 'LTNS_0014',
    message: 'Passkey authentication is not enabled on this server',
    translations: {
      de: 'Passkey-Authentifizierung ist auf diesem Server nicht aktiviert.',
      en: 'Passkey authentication is not enabled on this server.',
    },
  },

  SIGNUP_FAILED: {
    code: 'LTNS_0015',
    message: 'Sign-up failed',
    translations: {
      de: 'Die Registrierung ist fehlgeschlagen.',
      en: 'Sign-up failed.',
    },
  },

  BETTERAUTH_NOT_INITIALIZED: {
    code: 'LTNS_0016',
    message: 'Better-Auth not initialized',
    translations: {
      de: 'Better-Auth ist nicht initialisiert.',
      en: 'Better-Auth is not initialized.',
    },
  },

  BETTERAUTH_DISABLED: {
    code: 'LTNS_0017',
    message: 'Better-Auth is disabled',
    translations: {
      de: 'Better-Auth ist deaktiviert.',
      en: 'Better-Auth is disabled.',
    },
  },

  BETTERAUTH_API_NOT_AVAILABLE: {
    code: 'LTNS_0018',
    message: 'Better-Auth API not available',
    translations: {
      de: 'Better-Auth API ist nicht verfügbar.',
      en: 'Better-Auth API is not available.',
    },
  },

  TWO_FACTOR_METHOD_NOT_AVAILABLE: {
    code: 'LTNS_0019',
    message: '2FA verification method not available',
    translations: {
      de: '2FA-Verifizierungsmethode ist nicht verfügbar.',
      en: '2FA verification method is not available.',
    },
  },

  RATE_LIMIT_EXCEEDED: {
    code: 'LTNS_0020',
    message: 'Too many requests',
    translations: {
      de: 'Zu viele Anfragen. Bitte versuchen Sie es später erneut.',
      en: 'Too many requests. Please try again later.',
    },
  },

  SIGNUP_TERMS_NOT_ACCEPTED: {
    code: 'LTNS_0021',
    message: 'Terms and privacy policy must be accepted',
    translations: {
      de: 'Die Nutzungsbedingungen und Datenschutzrichtlinie müssen akzeptiert werden.',
      en: 'Terms and privacy policy must be accepted.',
    },
  },

  SIGNUP_MISSING_REQUIRED_FIELDS: {
    code: 'LTNS_0022',
    message: 'Required sign-up fields are missing',
    translations: {
      de: 'Erforderliche Registrierungsfelder fehlen.',
      en: 'Required sign-up fields are missing.',
    },
  },

  EMAIL_VERIFICATION_REQUIRED: {
    code: 'LTNS_0023',
    message: 'Email verification required',
    translations: {
      de: 'Bitte verifizieren Sie Ihre E-Mail-Adresse.',
      en: 'Please verify your email address.',
    },
  },

  EMAIL_VERIFICATION_TOKEN_INVALID: {
    code: 'LTNS_0024',
    message: 'Email verification token is invalid or expired',
    translations: {
      de: 'Der E-Mail-Verifizierungslink ist ungültig oder abgelaufen.',
      en: 'The email verification link is invalid or expired.',
    },
  },

  EMAIL_ALREADY_VERIFIED: {
    code: 'LTNS_0025',
    message: 'Email is already verified',
    translations: {
      de: 'Die E-Mail-Adresse ist bereits verifiziert.',
      en: 'The email address is already verified.',
    },
  },

  SIGNUP_DISABLED: {
    code: 'LTNS_0026',
    message: 'Sign-up is currently disabled',
    translations: {
      de: 'Die Registrierung ist derzeit deaktiviert.',
      en: 'Sign-up is currently disabled.',
    },
  },

  /**
   * A link the user followed from an email is invalid, already used, or expired.
   *
   * Deliberately SEPARATE from `INVALID_TOKEN` (LTNS_0003), which the legacy auth service uses for
   * refresh/session tokens. Those two look alike to a developer and are opposites to a user: one
   * means "your session ended, sign in again", the other means "the link in your mail is dead,
   * request another". Telling somebody who cannot sign in to sign in is the worse of the two.
   *
   * Deliberately BROADER than `EMAIL_VERIFICATION_TOKEN_INVALID` (LTNS_0024), because the
   * underlying `INVALID_TOKEN` from Better-Auth covers password reset, email verification and
   * magic links alike, and cannot tell them apart.
   *
   * "nicht (mehr) gültig" covers unknown AND expired on purpose: Better-Auth answers both with the
   * same code, so a message claiming to know which one would be guessing half the time.
   */
  /**
   * The submitted password is outside the configured length bounds.
   *
   * Separate codes rather than one "does not meet requirements", because the recipient can only
   * act on a message that names the direction. Better-Auth answers `PASSWORD_TOO_LONG` with the
   * same HTTP 400 it uses for an invalid token, so without a distinct code a reset page shows
   * "this link is no longer valid" — the user requests a new link, pastes the same over-long
   * passphrase from their password manager, and fails again. A closed loop with no hint at the
   * cause.
   *
   * The numbers are Better-Auth's defaults (8 / 128) and a project may configure others; the text
   * therefore names the common case rather than claiming to know the deployment's bounds.
   */
  PASSWORD_TOO_LONG: {
    code: 'LTNS_0028',
    message: 'Password exceeds the maximum length',
    translations: {
      de: 'Das Passwort ist zu lang. Erlaubt sind standardmäßig höchstens 128 Zeichen.',
      en: 'The password is too long. The default maximum is 128 characters.',
    },
  },

  PASSWORD_TOO_SHORT: {
    code: 'LTNS_0029',
    message: 'Password is below the minimum length',
    translations: {
      de: 'Das Passwort ist zu kurz. Erforderlich sind standardmäßig mindestens 8 Zeichen.',
      en: 'The password is too short. The default minimum is 8 characters.',
    },
  },

  LINK_INVALID_OR_EXPIRED: {
    code: 'LTNS_0027',
    message: 'Link is invalid or expired',
    translations: {
      de: 'Dieser Link ist nicht (mehr) gültig. Bitte fordern Sie einen neuen an.',
      en: 'This link is no longer valid. Please request a new one.',
    },
  },

  // =====================================================
  // Authorization Errors (LTNS_0100-LTNS_0199)
  // =====================================================

  UNAUTHORIZED: {
    code: 'LTNS_0100',
    message: 'Unauthorized - User is not logged in',
    translations: {
      de: 'Sie sind nicht angemeldet.',
      en: 'You are not logged in.',
    },
  },

  ACCESS_DENIED: {
    code: 'LTNS_0101',
    message: 'Access denied - Insufficient permissions',
    translations: {
      de: 'Zugriff verweigert. Sie haben nicht die erforderlichen Berechtigungen.',
      en: 'Access denied. You do not have the required permissions.',
    },
  },

  RESOURCE_FORBIDDEN: {
    code: 'LTNS_0102',
    message: 'Resource access forbidden',
    translations: {
      de: 'Der Zugriff auf diese Ressource ist nicht erlaubt.',
      en: 'Access to this resource is forbidden.',
    },
  },

  // CoreTenantGuard refusals (LTNS_0103-LTNS_0107). Each `message` is the guard's original
  // plain-string wording, kept verbatim: consumers match on it, and the `#CODE: ` prefix keeps a
  // substring match working. The code is what makes the refusal translatable at all.

  NOT_TENANT_MEMBER: {
    code: 'LTNS_0103',
    message: 'Not a member of this tenant',
    translations: {
      de: 'Sie sind kein Mitglied dieses Mandanten.',
      en: 'You are not a member of this tenant.',
    },
  },

  INSUFFICIENT_TENANT_ROLE: {
    code: 'LTNS_0104',
    message: 'Insufficient tenant role',
    translations: {
      de: 'Ihre Rolle in diesem Mandanten reicht für diese Aktion nicht aus.',
      en: 'Your role in this tenant does not allow this action.',
    },
  },

  INSUFFICIENT_ROLE: {
    code: 'LTNS_0105',
    message: 'Insufficient role',
    translations: {
      de: 'Ihre Rolle reicht für diese Aktion nicht aus.',
      en: 'Your role does not allow this action.',
    },
  },

  TENANT_INACTIVE: {
    code: 'LTNS_0106',
    message: 'Tenant is inactive',
    translations: {
      de: 'Dieser Mandant ist deaktiviert.',
      en: 'This tenant is deactivated.',
    },
  },

  VERIFICATION_REQUIRED: {
    code: 'LTNS_0107',
    message: 'Verification required',
    translations: {
      de: 'Für diese Aktion muss Ihr Konto verifiziert sein.',
      en: 'Your account must be verified for this action.',
    },
  },

  // A file write under `file.access: 'tenant'` that resolved no tenant (12.15.1): the file would be
  // stored without a tenant, which that preset lets nobody but an administrator read.
  TENANT_REQUIRED: {
    code: 'LTNS_0108',
    message: 'Tenant required',
    translations: {
      de: 'Für diese Aktion muss ein Mandant ausgewählt sein.',
      en: 'Select a tenant for this action.',
    },
  },

  // =====================================================
  // User Errors (LTNS_0200-LTNS_0299)
  // =====================================================

  EMAIL_ALREADY_EXISTS: {
    code: 'LTNS_0200',
    message: 'Email already registered',
    translations: {
      de: 'Diese E-Mail-Adresse ist bereits registriert.',
      en: 'This email address is already registered.',
    },
  },

  USERNAME_ALREADY_EXISTS: {
    code: 'LTNS_0201',
    message: 'Username already taken',
    translations: {
      de: 'Dieser Benutzername ist bereits vergeben.',
      en: 'This username is already taken.',
    },
  },

  // =====================================================
  // Validation Errors (LTNS_0300-LTNS_0399)
  // =====================================================

  VALIDATION_FAILED: {
    code: 'LTNS_0300',
    message: 'Validation failed',
    translations: {
      de: 'Die Validierung ist fehlgeschlagen.',
      en: 'Validation failed.',
    },
  },

  REQUIRED_FIELD_MISSING: {
    code: 'LTNS_0301',
    message: 'Required field missing',
    translations: {
      de: 'Ein erforderliches Feld fehlt.',
      en: 'A required field is missing.',
    },
  },

  INVALID_FIELD_FORMAT: {
    code: 'LTNS_0302',
    message: 'Invalid field format',
    translations: {
      de: 'Das Feldformat ist ungültig.',
      en: 'The field format is invalid.',
    },
  },

  NON_WHITELISTED_PROPERTIES: {
    code: 'LTNS_0303',
    message: 'Non-whitelisted properties found',
    translations: {
      de: 'Die folgenden Eigenschaften sind nicht erlaubt: {{properties}}. Nur mit @UnifiedField dekorierte Eigenschaften werden akzeptiert.',
      en: 'The following properties are not allowed: {{properties}}. Only properties decorated with @UnifiedField are accepted.',
    },
  },

  REQUEST_BODY_TOO_LARGE: {
    code: 'LTNS_0304',
    message: 'Request body too large',
    translations: {
      de: 'Die gesendeten Daten sind zu groß und wurden nicht verarbeitet.',
      en: 'The submitted data is too large and was not processed.',
    },
  },

  INVALID_REQUEST_PATH: {
    code: 'LTNS_0305',
    message: 'Invalid request path',
    translations: {
      de: 'Der Anfragepfad ist ungültig.',
      en: 'The request path is invalid.',
    },
  },

  /**
   * An object arrived where the route declares a string, number or boolean (`@Body('token') token: string`) — the
   * shape a MongoDB operator takes (`{ "$ne": null }`). Answered by `MapAndValidatePipe` (12.8.0, DEV-4144).
   */
  INVALID_PARAMETER_TYPE: {
    code: 'LTNS_0306',
    message: 'Invalid parameter type',
    translations: {
      de: 'Ein Parameter hat einen ungültigen Typ.',
      en: 'A parameter has an invalid type.',
    },
  },

  // =====================================================
  // Resource Errors (LTNS_0400-LTNS_0499)
  // =====================================================

  RESOURCE_NOT_FOUND: {
    code: 'LTNS_0400',
    message: 'Resource not found',
    translations: {
      de: 'Die angeforderte Ressource wurde nicht gefunden.',
      en: 'The requested resource was not found.',
    },
  },

  RESOURCE_ALREADY_EXISTS: {
    code: 'LTNS_0401',
    message: 'Resource already exists',
    translations: {
      de: 'Diese Ressource existiert bereits.',
      en: 'This resource already exists.',
    },
  },

  VERSION_CONFLICT: {
    code: 'LTNS_0402',
    message: 'Version conflict',
    translations: {
      de: 'Der Datensatz wurde inzwischen geändert.',
      en: 'The record was changed in the meantime.',
    },
  },

  // =====================================================
  // File Errors (LTNS_0500-LTNS_0599)
  // =====================================================

  FILE_NOT_FOUND: {
    code: 'LTNS_0500',
    message: 'File not found',
    translations: {
      de: 'Die Datei wurde nicht gefunden.',
      en: 'The file was not found.',
    },
  },

  FILE_UPLOAD_FAILED: {
    code: 'LTNS_0501',
    message: 'File upload failed',
    translations: {
      de: 'Der Datei-Upload ist fehlgeschlagen.',
      en: 'The file upload failed.',
    },
  },

  FILE_TYPE_NOT_ALLOWED: {
    code: 'LTNS_0502',
    message: 'File type not allowed',
    translations: {
      de: 'Dieser Dateityp ist nicht erlaubt.',
      en: 'This file type is not allowed.',
    },
  },

  /**
   * A download asked for a byte range that starts at or past the end of the file (`Range` header, HTTP 416). The
   * response carries `Content-Range: bytes * /<length>` (without the space), so the client learns the real size.
   */
  FILE_RANGE_NOT_SATISFIABLE: {
    code: 'LTNS_0503',
    message: 'Requested range not satisfiable',
    translations: {
      de: 'Der angeforderte Bereich liegt außerhalb der Datei.',
      en: 'The requested range lies outside the file.',
    },
  },

  /**
   * A download link (`downloadTickets`) that does not exist, was used already, has expired, or whose user no longer
   * exists or no longer belongs to the tenant it was issued in (HTTP 404). One answer for all of them, so the link
   * itself tells nobody anything.
   */
  DOWNLOAD_TICKET_INVALID: {
    code: 'LTNS_0504',
    message: 'Download link invalid, used or expired',
    translations: {
      de: 'Der Download-Link ist ungültig, wurde bereits verwendet oder ist abgelaufen.',
      en: 'The download link is invalid, was already used or has expired.',
    },
  },

  /**
   * A download link was requested by a request authenticated with an API token (HTTP 403). The link would be redeemed
   * with the full rights of the token's user, which the token does not carry.
   */
  DOWNLOAD_TICKET_API_TOKEN: {
    code: 'LTNS_0505',
    message: 'A download link cannot be issued for an API token',
    translations: {
      de: 'Für ein API-Token kann kein Download-Link ausgestellt werden.',
      en: 'A download link cannot be issued for an API token.',
    },
  },

  // =====================================================
  // Internal Errors (LTNS_0900-LTNS_0999)
  // =====================================================

  INTERNAL_ERROR: {
    code: 'LTNS_0900',
    message: 'Internal server error',
    translations: {
      de: 'Ein interner Serverfehler ist aufgetreten.',
      en: 'An internal server error occurred.',
    },
  },

  SERVICE_UNAVAILABLE: {
    code: 'LTNS_0901',
    message: 'Service temporarily unavailable',
    translations: {
      de: 'Der Dienst ist vorübergehend nicht verfügbar.',
      en: 'The service is temporarily unavailable.',
    },
  },

  LEGACY_AUTH_DISABLED: {
    code: 'LTNS_0902',
    message: 'Legacy authentication is disabled',
    translations: {
      de: 'Die Legacy-Authentifizierung ist deaktiviert. Bitte nutzen Sie die neue Authentifizierung.',
      en: 'Legacy authentication is disabled. Please use the new authentication.',
    },
  },

  /**
   * The database could not be reached for this request (12.16.0): a restarting server, a primary stepping down, a reset
   * connection. Answered with 503 by `DatabaseUnavailableFilter`, with `Retry-After` when repeating the
   * request is safe.
   */
  DATABASE_UNAVAILABLE: {
    code: 'LTNS_0903',
    message: 'Database temporarily unavailable',
    translations: {
      de: 'Die Datenbank ist vorübergehend nicht erreichbar. Bitte versuchen Sie es gleich noch einmal.',
      en: 'The database is temporarily unavailable. Please try again shortly.',
    },
  },

  // =====================================================
  // System Setup Errors (LTNS_0050-LTNS_0059)
  // =====================================================

  /**
   * Raised by BOTH guards in `createInitialAdmin()`, which is why the message names both.
   *
   * The first guard refuses because users exist. The second refuses because the initial-admin
   * claim in `system-setup-locks` is held — and that marker is removed only when creation FAILS,
   * so it OUTLIVES a successful setup by design. A test suite that resets the database by
   * emptying `users` therefore still hits the claim, and until 11.36.5 was told "users already
   * exist" while the users collection was empty. That mismatch cost a consumer project a full CI
   * cycle to diagnose, so the message now covers both conditions.
   */
  SYSTEM_SETUP_NOT_AVAILABLE: {
    code: 'LTNS_0050',
    message: 'System setup not available - users already exist, or the initial-admin setup is claimed',
    translations: {
      de: 'System-Setup nicht verfügbar - es existieren bereits Benutzer, oder das Initial-Admin-Setup ist bereits beansprucht.',
      en: 'System setup not available - users already exist, or the initial-admin setup is claimed.',
    },
  },

  SYSTEM_SETUP_DISABLED: {
    code: 'LTNS_0051',
    message: 'System setup is disabled',
    translations: {
      de: 'System-Setup ist deaktiviert.',
      en: 'System setup is disabled.',
    },
  },

  SYSTEM_SETUP_BETTERAUTH_REQUIRED: {
    code: 'LTNS_0052',
    message: 'System setup requires BetterAuth',
    translations: {
      de: 'System-Setup erfordert BetterAuth.',
      en: 'System setup requires BetterAuth.',
    },
  },

  /**
   * `POST /system-setup/init` is closed in this environment (12.4.0+): by default it is open only in `local`, `ci`
   * and `e2e`. A deployment provisions its first admin through `systemSetup.initialAdmin`, or opens the HTTP init
   * explicitly with `systemSetup.httpInit`.
   */
  SYSTEM_SETUP_HTTP_INIT_DISABLED: {
    code: 'LTNS_0053',
    message: 'Initial admin setup over HTTP is not enabled in this environment',
    translations: {
      de: 'Die Ersteinrichtung über die Oberfläche ist in dieser Umgebung nicht freigegeben.',
      en: 'Initial admin setup over HTTP is not enabled in this environment.',
    },
  },

  /**
   * `POST /system-setup/init` requires the setup token (`systemSetup.httpInit.token`) in the `X-System-Setup-Token`
   * header, and the request sent none or a different one (12.4.0+).
   */
  SYSTEM_SETUP_TOKEN_INVALID: {
    code: 'LTNS_0054',
    message: 'Missing or invalid system setup token',
    translations: {
      de: 'Der Einrichtungs-Token fehlt oder ist falsch.',
      en: 'The system setup token is missing or invalid.',
    },
  },

  // =====================================================
  // AI Errors (LTNS_0600-LTNS_0699)
  // =====================================================

  AI_NO_CONNECTION: {
    code: 'LTNS_0600',
    message: 'No usable AI connection configured',
    translations: {
      de: 'Es ist keine nutzbare KI-Verbindung konfiguriert.',
      en: 'No usable AI connection is configured.',
    },
  },

  AI_CONNECTION_DISABLED: {
    code: 'LTNS_0601',
    message: 'AI connection is disabled',
    translations: {
      de: 'Die KI-Verbindung ist deaktiviert.',
      en: 'The AI connection is disabled.',
    },
  },

  AI_CONNECTION_NOT_AVAILABLE: {
    code: 'LTNS_0602',
    message: 'The selected AI connection is not available',
    translations: {
      de: 'Die ausgewählte KI-Verbindung ist nicht verfügbar.',
      en: 'The selected AI connection is not available.',
    },
  },

  AI_CONNECTION_NOT_FOUND: {
    code: 'LTNS_0603',
    message: 'AI connection does not exist or is not usable',
    translations: {
      de: 'Die KI-Verbindung existiert nicht oder ist nicht nutzbar.',
      en: 'The AI connection does not exist or is not usable.',
    },
  },

  AI_PREFERENCES_UNAVAILABLE: {
    code: 'LTNS_0604',
    message: 'AI connection preferences are not available',
    translations: {
      de: 'KI-Verbindungseinstellungen sind nicht verfügbar.',
      en: 'AI connection preferences are not available.',
    },
  },

  AI_BUDGET_EXCEEDED: {
    code: 'LTNS_0605',
    message: 'AI token budget for this period is exhausted',
    translations: {
      de: 'Dein KI-Token-Kontingent für diesen Zeitraum ist aufgebraucht. Bitte versuche es nach dem nächsten Reset erneut.',
      en: 'Your AI token budget for this period is exhausted. Please try again after the next reset.',
    },
  },

  AI_RATE_LIMITED: {
    code: 'LTNS_0606',
    message: 'Too many AI requests',
    translations: {
      de: 'Zu viele KI-Anfragen. Bitte etwas langsamer.',
      en: 'Too many AI requests, please slow down.',
    },
  },

  AI_PROVIDER_ERROR: {
    code: 'LTNS_0607',
    message: 'The AI provider request failed',
    translations: {
      de: 'Die Anfrage an den KI-Anbieter ist fehlgeschlagen.',
      en: 'The AI provider request failed.',
    },
  },

  AI_CONNECTION_INVALID_URL: {
    code: 'LTNS_0608',
    message: 'AI connection has no valid base URL',
    translations: {
      de: 'Die KI-Verbindung hat keine gültige Basis-URL.',
      en: 'The AI connection has no valid base URL.',
    },
  },

  AI_SETTING_ENFORCED: {
    code: 'LTNS_0609',
    message: 'This AI setting is fixed by the server',
    translations: {
      de: 'Diese KI-Einstellung ist vom Server festgelegt und kann nicht geändert werden.',
      en: 'This AI setting is fixed by the server and cannot be changed.',
    },
  },

  // =====================================================
  // Offline Sync Errors (LTNS_0700-LTNS_0799)
  // =====================================================

  SYNC_RESYNC_REQUIRED: {
    code: 'LTNS_0700',
    message: 'Resync required',
    translations: {
      de: 'Die lokalen Daten müssen vollständig neu geladen werden.',
      en: 'The local data must be loaded again in full.',
    },
  },

  SYNC_MODEL_NOT_FOUND: {
    code: 'LTNS_0701',
    message: 'Model is not available for sync',
    translations: {
      de: 'Diese Daten können nicht synchronisiert werden.',
      en: 'This data cannot be synchronized.',
    },
  },

  SYNC_INVALID_REQUEST: {
    code: 'LTNS_0702',
    message: 'Invalid sync request',
    translations: {
      de: 'Die Synchronisierungsanfrage ist ungültig.',
      en: 'The synchronization request is invalid.',
    },
  },

  SYNC_ORIGIN_REFUSED: {
    code: 'LTNS_0703',
    message: 'Origin not allowed for this request',
    translations: {
      de: 'Diese Anfrage ist von dieser Seite aus nicht erlaubt.',
      en: 'This request is not allowed from this site.',
    },
  },

  SYNC_STORE_UNAVAILABLE: {
    code: 'LTNS_0704',
    message: 'Sync store unavailable',
    translations: {
      de: 'Die Synchronisierung ist gerade nicht verfügbar. Bitte später erneut versuchen.',
      en: 'Synchronization is unavailable right now. Please try again later.',
    },
  },
} as const satisfies IErrorRegistry;

// =====================================================
// Generated ErrorCode Object
// =====================================================

/**
 * Generate formatted error message from definition
 * Format: #CODE: Message
 */
function formatErrorMessage(def: IErrorDefinition): string {
  return `#${def.code}: ${def.message}`;
}

/**
 * Generate ErrorCode object from registry
 * Maps each key to its formatted error string
 */
function generateErrorCodes<T extends IErrorRegistry>(registry: T): { [K in keyof T]: string } {
  const result = {} as { [K in keyof T]: string };
  for (const key of Object.keys(registry) as Array<keyof T>) {
    result[key] = formatErrorMessage(registry[key]);
  }
  return result;
}

/**
 * ErrorCode - Use this in your code with NestJS exceptions
 *
 * @example
 * ```typescript
 * throw new UnauthorizedException(ErrorCode.UNAUTHORIZED);
 * // Response: { statusCode: 401, message: "#LTNS_0100: Unauthorized - User is not logged in" }
 * ```
 */
export const ErrorCode = generateErrorCodes(LtnsErrors);

// =====================================================
// Type Exports
// =====================================================

/**
 * Type for error code keys (readable names like USER_NOT_FOUND)
 */
export type ErrorCodeKey = keyof typeof ErrorCode;

/**
 * Type for all error code formatted strings
 */
export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Type for raw error codes (like LTNS_0100)
 */
export type RawErrorCode = (typeof LtnsErrors)[keyof typeof LtnsErrors]['code'];

// =====================================================
// Helper Functions
// =====================================================

/**
 * Get all error definitions (for i18n endpoint)
 *
 * @returns All error definitions from the registry
 */
export function getAllErrorDefinitions(): typeof LtnsErrors {
  return LtnsErrors;
}

// =====================================================
// Extension Support
// =====================================================

/**
 * Merge project-specific errors with core errors
 *
 * @param projectErrors - Project-specific error registry
 * @returns Merged error codes object
 *
 * @example
 * ```typescript
 * // In your project
 * const ProjectErrors = {
 *   ORDER_NOT_FOUND: {
 *     code: 'PROJ_0001',
 *     message: 'Order not found',
 *     translations: { de: 'Bestellung nicht gefunden.', en: 'Order not found.' }
 *   }
 * } as const satisfies IErrorRegistry;
 *
 * export const ErrorCode = mergeErrorCodes(ProjectErrors);
 * // Contains both LTNS_* and PROJ_* errors
 * ```
 */
export function mergeErrorCodes<T extends IErrorRegistry>(
  projectErrors: T,
): { [K in keyof T | keyof typeof LtnsErrors]: string } {
  return {
    ...ErrorCode,
    ...generateErrorCodes(projectErrors),
  } as { [K in keyof T | keyof typeof LtnsErrors]: string };
}
