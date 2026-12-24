import type { JWK } from 'jose';

/** The grace period Better-Auth uses for its own `/jwks` endpoint when none is configured: 30 days, in seconds. */
export const DEFAULT_JWKS_GRACE_PERIOD = 30 * 24 * 60 * 60;

/**
 * How long before its expiry the current signing key gets a successor (12.22.0), in seconds. Longer than the 15 minutes
 * between two runs of the upkeep, so a failed run has further attempts. An interval below two hours takes half of it.
 */
export const JWKS_RENEW_BEFORE = 60 * 60;

/**
 * Stored signing keys from which on the upkeep deletes the superseded ones (12.22.0). Below the 100
 * Better-Auth reads, and above what a rotation keeps at once, except with an interval of a few hours and a grace period
 * near the limit of {@link assertJwksRotation}.
 */
export const JWKS_PILE = 75;

/** A superseded key stays at least this long, whatever the interval, in seconds: 1 day. The grace period may be shorter. */
export const JWKS_SUPERSEDED_MIN_AGE = 24 * 60 * 60;

/** Algorithm of a key saved before Better-Auth stored `alg` next to it, as its JWT plugin reads it. */
const ALGORITHM_BY_CURVE: Record<string, string> = { Ed25519: 'EdDSA', 'P-256': 'ES256', 'P-521': 'ES512' };

/** The columns of a stored signing key (`jwks`) the verification reads. SQL drivers may return the date as text. */
export interface StoredJwk {
  alg?: null | string;
  expiresAt?: Date | null | number | string;
}

/**
 * The algorithm a stored signing key signs with (12.20.0), from the key alone: its `alg`, the `alg` of the public key,
 * or the curve. An RSA key without `alg` fits RS256 and PS256 alike and takes the algorithm the plugin signs with
 * (`keyPairConfig.alg`), as Better-Auth does; `undefined` when there is none.
 */
export function jwkAlgorithm(record: StoredJwk, publicKey: JWK, configured?: string): string | undefined {
  return record.alg || publicKey.alg || ALGORITHM_BY_CURVE[publicKey.crv ?? ''] || configured;
}

/**
 * Whether a signing key was rotated out and its grace period is over (12.20.0). The same rule Better-Auth applies when
 * it publishes the keys: a key without an expiry never retires.
 */
export function isRetiredJwk(record: StoredJwk, gracePeriod: number = DEFAULT_JWKS_GRACE_PERIOD): boolean {
  return !!record.expiresAt && new Date(record.expiresAt).getTime() + gracePeriod * 1000 <= Date.now();
}

/** Keys that may exist at once. Better-Auth reads at most 100; the rest is room for keys minted in parallel. */
const MAX_JWKS = 50;

/**
 * Stops the boot on rotation settings that cannot work (12.20.0): values that are no positive seconds, and a grace
 * period so long against the interval that more keys pile up than Better-Auth reads — it would then find no live key
 * and mint one for every JWT.
 */
export function assertJwksRotation(jwks?: { gracePeriod?: number; rotationInterval?: number }): void {
  const { gracePeriod = DEFAULT_JWKS_GRACE_PERIOD, rotationInterval } = jwks ?? {};
  if (rotationInterval === undefined) {
    return;
  }
  if (!(rotationInterval > 0) || !(gracePeriod >= 0)) {
    throw new Error('betterAuth.jwt.jwks: rotationInterval and gracePeriod must be numbers of seconds above 0.');
  }
  if (gracePeriod / rotationInterval > MAX_JWKS) {
    throw new Error(
      `betterAuth.jwt.jwks: a gracePeriod of ${gracePeriod} s with a rotationInterval of ${rotationInterval} s keeps ` +
        `more than ${MAX_JWKS} signing keys at once. Shorten the gracePeriod or lengthen the rotationInterval.`,
    );
  }
}
