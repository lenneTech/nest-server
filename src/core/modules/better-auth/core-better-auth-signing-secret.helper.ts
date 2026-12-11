import type { IBetterAuth } from '../../common/interfaces/server-options.interface.js';

/**
 * `betterAuth.secrets` as Better-Auth's `options.secrets` (12.15.5): a list of `{ version, value }`, or Better-Auth's
 * string form `"<version>:<secret>,…"` (what `NSC__BETTER_AUTH__SECRETS` delivers), newest first. `undefined` (or an
 * empty value) means no rotation. Anything that cannot be read throws, naming the position but never a value: a
 * deployment must not start with a secret configuration it does not have.
 */
export function normalizeBetterAuthSecrets(value: unknown): undefined | { value: string; version: number }[] {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
    return undefined;
  }
  let entries: unknown[];
  if (typeof value === 'string') {
    entries = value.split(',').map((entry) => {
      const trimmed = entry.trim();
      const colon = trimmed.indexOf(':');
      return colon === -1 ? {} : { value: trimmed.slice(colon + 1).trim(), version: Number(trimmed.slice(0, colon)) };
    });
  } else if (Array.isArray(value)) {
    entries = value;
  } else {
    throw new Error('betterAuth.secrets must be a list of { version, value } or "<version>:<secret>,…"');
  }
  if (!entries.length) {
    return undefined;
  }
  const seen = new Set<number>();
  return entries.map((entry, index) => {
    const { value: secret, version } = (entry ?? {}) as { value?: unknown; version?: unknown };
    const position = `betterAuth.secrets entry ${index + 1}`;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
      throw new Error(`${position}: the version must be a non-negative integer ("<version>:<secret>")`);
    }
    if (typeof secret !== 'string' || !secret.trim()) {
      throw new Error(`${position}: the secret is empty`);
    }
    if (seen.has(version)) {
      throw new Error(`${position}: version ${version} is listed twice`);
    }
    seen.add(version);
    return { value: secret.trim(), version };
  });
}

/**
 * The current secret of Better-Auth's secret rotation, or `undefined` without rotation (12.15.5).
 *
 * Better-Auth takes its secrets from `options.secrets` (`betterAuth.options.secrets`), else from the environment
 * variable `BETTER_AUTH_SECRETS` (`"<version>:<secret>,…"`), and signs cookies and tokens with the FIRST entry: from
 * `options.secrets` verbatim, from the environment variable trimmed. The
 * plain `secret` (`betterAuth.secret`) then only decrypts data written before the rotation. Mirrors `parseSecretsEnv()`
 * of better-auth 1.7 (`context/secret-utils`), which is not exported; `tests/unit/better-auth-signing-secret.spec.ts`
 * compares the result with the secret a real instance signs with.
 */
export function betterAuthRotationSecret(secrets: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (secrets !== undefined && secrets !== null) {
    const value = Array.isArray(secrets) ? (secrets[0] as undefined | { value?: unknown })?.value : undefined;
    // Verbatim, as Better-Auth signs with it (`secretsArray[0].value`); only the environment variable is trimmed
    return typeof value === 'string' && value ? value : undefined;
  }
  const first = env.BETTER_AUTH_SECRETS?.split(',')[0]?.trim() ?? '';
  const colon = first.indexOf(':');
  const value = colon === -1 ? '' : first.slice(colon + 1).trim();
  return value || undefined;
}

/**
 * The secret Better-Auth actually signs with, for the NestJS layer (controller cookie helper, API middleware,
 * CoreBetterAuthService) to sign its cookies with the same value.
 *
 * With secret rotation that is the current secret of `options.secrets` / `BETTER_AUTH_SECRETS` (12.15.5); before,
 * nest-server signed with `betterAuth.secret`, which rotation keeps as the OLD secret, so Better-Auth's own routes
 * (`get-session`, `/token`, two-factor, passkey) refused every cookie nest-server set. Without rotation:
 * `betterAuth.secret` → first fallback of at least 32 characters → auto-generated (only the instance knows that one;
 * without it the cookie went out unsigned and every native Better-Auth endpoint rejected the session with 401).
 */
export function resolveBetterAuthSigningSecret(
  authInstance: unknown,
  config: IBetterAuth,
  fallbackSecrets?: (string | undefined)[],
): string | undefined {
  const options = (authInstance as null | undefined | { options?: { secret?: string; secrets?: unknown } })?.options;
  return (
    (authInstance ? betterAuthRotationSecret(options?.secrets) : undefined) ||
    options?.secret ||
    config.secret ||
    fallbackSecrets?.find((s) => s && s.length >= 32)
  );
}
