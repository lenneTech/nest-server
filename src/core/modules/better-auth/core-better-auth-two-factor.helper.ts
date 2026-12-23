/**
 * The second factors of `betterAuth.twoFactor` (12.20.1): e-mail codes (`otp`, off unless configured) and codes from
 * an authenticator app (`totp`, on unless switched off). One resolver for the plugin registration, the sign-in
 * response, `GET /iam/features` and the code mail, so they cannot disagree.
 *
 * Import-free apart from types, so config, service, controller and mail service read it without importing each other.
 */

/** Digits of an e-mail code unless configured (Better-Auth's default) */
export const TWO_FACTOR_OTP_DEFAULT_DIGITS = 6;

/** Minutes an e-mail code is valid unless configured (Better-Auth's default) */
export const TWO_FACTOR_OTP_DEFAULT_PERIOD_MINUTES = 3;

/** Shortest and longest code accepted: fewer than six digits is a weaker second factor than the default */
const OTP_DIGITS_RANGE = { max: 10, min: 6 } as const;

/** Longest lifetime of a code, in minutes */
const OTP_PERIOD_MAX_MINUTES = 60;

/** Attempts per e-mail code unless configured (Better-Auth's default) */
export const TWO_FACTOR_OTP_DEFAULT_ALLOWED_ATTEMPTS = 5;

/** Attempts per e-mail code accepted */
const OTP_ATTEMPTS_RANGE = { max: 10, min: 1 } as const;

/** Better-Auth's account lockout unless configured */
export const TWO_FACTOR_DEFAULT_ACCOUNT_LOCKOUT = {
  durationSeconds: 900,
  enabled: true,
  maxFailedAttempts: 10,
} as const;

/** Account lockout values accepted */
const LOCKOUT_RANGES = { durationSeconds: { max: 86_400, min: 60 }, maxFailedAttempts: { max: 100, min: 1 } } as const;

/** Better-Auth's backup codes unless configured */
export const TWO_FACTOR_DEFAULT_BACKUP_CODES = { amount: 10, length: 10 } as const;

/** Backup code values accepted: never fewer or shorter than the defaults */
const BACKUP_CODE_RANGES = { amount: { max: 50, min: 10 }, length: { max: 32, min: 10 } } as const;

/** The second factor a user can be asked for at sign-in */
export type TwoFactorMethod = 'otp' | 'totp';

/** `betterAuth.twoFactor.otp`, resolved */
export interface ResolvedTwoFactorOtp {
  /** Attempts per code before the user needs a new one */
  allowedAttempts: number;
  /** Brevo transactional template of the code mail, undefined for the SMTP/EJS path */
  brevoTemplateId?: number;
  digits: number;
  /** Whether a user with a verified authenticator app is offered the e-mail code as well */
  offerToTotpUsers: boolean;
  periodMinutes: number;
}

/** `betterAuth.twoFactor`'s methods, resolved */
export interface ResolvedTwoFactorMethods {
  /** Better-Auth's account lockout after failed second factors */
  accountLockout: { durationSeconds: number; enabled: boolean; maxFailedAttempts: number };
  /** How many backup codes a user gets, and how long each is */
  backupCodes: { amount: number; length: number };
  /** E-mail codes, `null` while off */
  otp: null | ResolvedTwoFactorOtp;
  /** Values that could not be read, each taking its default: logged once at boot */
  problems: string[];
  /** Codes from an authenticator app */
  totp: boolean;
}

/**
 * Resolves `betterAuth.twoFactor`'s `otp` and `totp`. Never throws: an unreadable value takes its default and is
 * named in `problems`. `otp` is off unless an object or `true` switches it on (presence implies enabled), `totp` on
 * unless `false` or `{ enabled: false }` switches it off. An `enabled` that is not a boolean (the string `'false'` from
 * `NEST_SERVER_CONFIG`) reads as "not decided": e-mail codes stay off, the authenticator app stays on — neither a
 * typo nor a string may open a second factor or take one away from users who rely on it.
 */
export function resolveTwoFactorMethods(twoFactor: unknown): ResolvedTwoFactorMethods {
  const problems: string[] = [];
  const settings = isPlainObject(twoFactor) ? twoFactor : {};
  return {
    accountLockout: resolveAccountLockout(settings.accountLockout, problems),
    backupCodes: resolveBackupCodes(settings.backupCodes, problems),
    otp: resolveOtp(settings.otp, problems),
    problems,
    totp: resolveTotp(settings.totp, problems),
  };
}

/**
 * The methods the server offers at all (`GET /iam/features`): `otp` while e-mail codes are on, `totp` while the
 * authenticator app is on. Whether a given user is asked for one depends on their setup (see
 * {@link presentTwoFactorMethods}).
 */
export function offeredTwoFactorMethods(resolved: ResolvedTwoFactorMethods): TwoFactorMethod[] {
  const methods: TwoFactorMethod[] = [];
  if (resolved.otp) {
    methods.push('otp');
  }
  if (resolved.totp) {
    methods.push('totp');
  }
  return methods;
}

/**
 * The methods a sign-in response names for a user, from Better-Auth's `twoFactorMethods`. Better-Auth offers the
 * e-mail code to every user with 2FA as soon as it is configured; a user who set up an authenticator app is named
 * `totp` alone unless `offerToTotpUsers` (Better-Auth lists `totp` exactly for those users, and only while the app is
 * on). The code mail refuses them the same way ({@link isOtpWithheldFromTotpUser}), so the list and the mail agree.
 */
export function presentTwoFactorMethods(methods: unknown, resolved: ResolvedTwoFactorMethods): TwoFactorMethod[] {
  const named = Array.isArray(methods)
    ? methods.filter((method): method is TwoFactorMethod => method === 'otp' || method === 'totp')
    : [];
  if (resolved.otp && !resolved.otp.offerToTotpUsers && resolved.totp && named.includes('totp')) {
    return named.filter((method) => method !== 'otp');
  }
  return named;
}

/**
 * Whether the e-mail code is withheld from a user because they set up an authenticator app: e-mail codes on,
 * `offerToTotpUsers` off, the app on and a verified TOTP secret. While the app is switched off the code is never
 * withheld — it is then the only second factor those users have.
 */
export function isOtpWithheldFromTotpUser(resolved: ResolvedTwoFactorMethods, hasVerifiedTotp: boolean): boolean {
  return !!resolved.otp && !resolved.otp.offerToTotpUsers && resolved.totp && hasVerifiedTotp;
}

function resolveOtp(value: unknown, problems: string[]): null | ResolvedTwoFactorOtp {
  if (value === undefined || value === null || value === false) {
    return null;
  }
  if (value !== true && !isPlainObject(value)) {
    problems.push(
      `betterAuth.twoFactor.otp must be true, false or an object and is ignored (got ${describe(value)}); e-mail codes stay off`,
    );
    return null;
  }
  const settings = value === true ? {} : value;
  if (settings.enabled === false) {
    return null;
  }
  if (settings.enabled !== undefined && settings.enabled !== true) {
    problems.push(
      `betterAuth.twoFactor.otp.enabled must be true or false (got ${describe(settings.enabled)}); e-mail codes stay off`,
    );
    return null;
  }
  return {
    allowedAttempts: resolveWholeNumber(
      settings.allowedAttempts,
      'betterAuth.twoFactor.otp.allowedAttempts',
      OTP_ATTEMPTS_RANGE,
      TWO_FACTOR_OTP_DEFAULT_ALLOWED_ATTEMPTS,
      problems,
    ),
    brevoTemplateId: resolveBrevoTemplateId(settings.brevoTemplateId, problems),
    digits: resolveDigits(settings.digits, problems),
    offerToTotpUsers: resolveOfferToTotpUsers(settings.offerToTotpUsers, problems),
    periodMinutes: resolvePeriod(settings.period, problems),
  };
}

function resolveTotp(value: unknown, problems: string[]): boolean {
  if (value === undefined || value === null || value === true) {
    return true;
  }
  if (value === false) {
    return false;
  }
  if (!isPlainObject(value)) {
    problems.push(
      `betterAuth.twoFactor.totp must be true, false or an object (got ${describe(value)}); the authenticator app stays on`,
    );
    return true;
  }
  if (value.enabled === false) {
    return false;
  }
  if (value.enabled !== undefined && value.enabled !== true) {
    problems.push(
      `betterAuth.twoFactor.totp.enabled must be true or false (got ${describe(value.enabled)}); the authenticator app stays on`,
    );
  }
  return true;
}

function resolveAccountLockout(value: unknown, problems: string[]): ResolvedTwoFactorMethods['accountLockout'] {
  const defaults = { ...TWO_FACTOR_DEFAULT_ACCOUNT_LOCKOUT };
  if (value === undefined || value === null || value === true) {
    return defaults;
  }
  if (value === false) {
    return { ...defaults, enabled: false };
  }
  if (!isPlainObject(value)) {
    problems.push(
      `betterAuth.twoFactor.accountLockout must be true, false or an object (got ${describe(value)}); the lockout stays on with its defaults`,
    );
    return defaults;
  }
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    problems.push(
      `betterAuth.twoFactor.accountLockout.enabled must be true or false (got ${describe(value.enabled)}); the lockout stays on`,
    );
  }
  return {
    durationSeconds: resolveWholeNumber(
      value.durationSeconds,
      'betterAuth.twoFactor.accountLockout.durationSeconds',
      LOCKOUT_RANGES.durationSeconds,
      defaults.durationSeconds,
      problems,
    ),
    enabled: value.enabled !== false,
    maxFailedAttempts: resolveWholeNumber(
      value.maxFailedAttempts,
      'betterAuth.twoFactor.accountLockout.maxFailedAttempts',
      LOCKOUT_RANGES.maxFailedAttempts,
      defaults.maxFailedAttempts,
      problems,
    ),
  };
}

function resolveBackupCodes(value: unknown, problems: string[]): ResolvedTwoFactorMethods['backupCodes'] {
  const defaults = { ...TWO_FACTOR_DEFAULT_BACKUP_CODES };
  if (value === undefined || value === null) {
    return defaults;
  }
  if (!isPlainObject(value)) {
    problems.push(
      `betterAuth.twoFactor.backupCodes must be an object (got ${describe(value)}); ${defaults.amount} codes of ${defaults.length} characters`,
    );
    return defaults;
  }
  return {
    amount: resolveWholeNumber(
      value.amount,
      'betterAuth.twoFactor.backupCodes.amount',
      BACKUP_CODE_RANGES.amount,
      defaults.amount,
      problems,
    ),
    length: resolveWholeNumber(
      value.length,
      'betterAuth.twoFactor.backupCodes.length',
      BACKUP_CODE_RANGES.length,
      defaults.length,
      problems,
    ),
  };
}

/** A whole number within `range`, else `fallback` with a problem named (Family C: never "unlimited") */
function resolveWholeNumber(
  value: unknown,
  key: string,
  range: { max: number; min: number },
  fallback: number,
  problems: string[],
): number {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max) {
    return value;
  }
  problems.push(
    `${key} must be a whole number from ${range.min} to ${range.max} (got ${describe(value)}); ${fallback} applies`,
  );
  return fallback;
}

function resolveDigits(value: unknown, problems: string[]): number {
  if (value === undefined || value === null) {
    return TWO_FACTOR_OTP_DEFAULT_DIGITS;
  }
  if (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= OTP_DIGITS_RANGE.min &&
    value <= OTP_DIGITS_RANGE.max
  ) {
    return value;
  }
  problems.push(
    `betterAuth.twoFactor.otp.digits must be a whole number from ${OTP_DIGITS_RANGE.min} to ${OTP_DIGITS_RANGE.max} (got ${describe(value)}); codes have ${TWO_FACTOR_OTP_DEFAULT_DIGITS} digits`,
  );
  return TWO_FACTOR_OTP_DEFAULT_DIGITS;
}

function resolvePeriod(value: unknown, problems: string[]): number {
  if (value === undefined || value === null) {
    return TWO_FACTOR_OTP_DEFAULT_PERIOD_MINUTES;
  }
  // `Number.isFinite`, not `> 0` alone: `NaN > 0` is false, but `Infinity` passes it
  if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= OTP_PERIOD_MAX_MINUTES) {
    return value;
  }
  problems.push(
    `betterAuth.twoFactor.otp.period must be a number of minutes above 0 and at most ${OTP_PERIOD_MAX_MINUTES} (got ${describe(value)}); codes are valid for ${TWO_FACTOR_OTP_DEFAULT_PERIOD_MINUTES} minutes`,
  );
  return TWO_FACTOR_OTP_DEFAULT_PERIOD_MINUTES;
}

function resolveOfferToTotpUsers(value: unknown, problems: string[]): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (value === true) {
    return true;
  }
  problems.push(
    `betterAuth.twoFactor.otp.offerToTotpUsers must be true or false (got ${describe(value)}); users with an authenticator app are not offered e-mail codes`,
  );
  return false;
}

function resolveBrevoTemplateId(value: unknown, problems: string[]): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  problems.push(
    `betterAuth.twoFactor.otp.brevoTemplateId must be a positive whole number and is ignored (got ${describe(value)}); the code mail goes through SMTP`,
  );
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * An unreadable value for a log line: numbers and booleans as they are, everything else by its type only — a string
 * could be a secret pasted into the wrong key
 */
function describe(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return typeof value === 'string' ? 'a string' : typeof value;
}
