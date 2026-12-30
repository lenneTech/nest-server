import type { IServerOptions } from '../interfaces/server-options.interface';
import { isDeployedEnv, isLocalEnv } from './cookies.helper';

/** Shortest secret a deployment may sign or encrypt with — Better-Auth's own minimum */
export const MIN_SECRET_LENGTH = 32;

/** Fewest different characters a secret must have; a random 32-digit value has more, `aaaa…` or `12341234…` has not */
const MIN_DIFFERENT_CHARACTERS = 6;

/**
 * Values that are written down in public: the fallbacks of this package's and the starter's `config.env.ts`, the
 * development defaults of the core modules, and the placeholders of documentation and `.env` templates.
 */
const PUBLIC_SECRET_PATTERNS: readonly RegExp[] = [
  /^SECRET_OR_PRIVATE_KEY/i,
  /^BETTER_AUTH_SECRET/i,
  /dev-only-insecure-default/i,
  /^<?YOUR[-_ ]/i,
  // No `\b` behind it: `_` counts as a word character, and CHANGE_ME_generate_… is what .env.example says
  /change[-_ ]?(me|this|it)(?![a-z])/i,
  /^(my[-_ ]?)?(super[-_ ]?)?secret([-_ ]?key)?$/i,
  // The example the Better-Auth README printed until 11.53.0
  /^K7xR2mN9pQ4wE6tY8uI0oP3aS5dF7gH9/,
];

/** One secret of the configuration that cannot protect a deployment */
export interface DeploymentSecretFinding {
  /** Configuration path or environment variable, never the value */
  key: string;
  problem: string;
}

/** Whether the value is a default everybody can read, or made of next to no different characters */
export function isPublicSecret(value: string): boolean {
  const trimmed = value.trim();
  return (
    PUBLIC_SECRET_PATTERNS.some((pattern) => pattern.test(trimmed)) || new Set(trimmed).size < MIN_DIFFERENT_CHARACTERS
  );
}

/**
 * The secrets the framework signs or encrypts with that cannot protect a deployment (11.53.0): a public default, one
 * shorter than {@link MIN_SECRET_LENGTH}, or one that equals another configured secret.
 *
 * Only secrets that are set are looked at; a missing one is the business of the module that needs it. A secret one
 * module takes over from another setting by design (Better-Auth without `betterAuth.secret`, `SECRETS_ENCRYPTION_KEY`
 * for API tokens, AI and sync) is one secret and not an equal pair.
 *
 * @param betterAuthSecret - The secret Better-Auth signs with as configured: the first entry of a rotation, else
 *   `betterAuth.secret`. The older entries only read data written before and may be weak — that is why they rotate.
 * @param legacyAuth - Whether the legacy Auth module is registered. Without it `jwt.*` signs nothing, except that
 *   Better-Auth falls back to it while it has no secret of its own.
 */
export function findDeploymentSecretProblems(
  config: Partial<IServerOptions>,
  betterAuthSecret?: string,
  env: NodeJS.ProcessEnv = process.env,
  legacyAuth = true,
): DeploymentSecretFinding[] {
  const ai = asObject(config.ai);
  const apiTokens = asObject(config.apiTokens);
  const mcp = asObject(ai?.mcp);
  const usesSharedKey = [config.ai, config.apiTokens].some(isSwitchedOn);

  // As CoreModule decides it: without the legacy auth Better-Auth is on unless it is switched off, so an absent
  // `betterAuth` counts as on; beside the legacy auth it has to be configured
  const usesBetterAuth = isSwitchedOn(legacyAuth ? config.betterAuth : (config.betterAuth ?? true));
  const jwt = legacyAuth || (usesBetterAuth && !betterAuthSecret) ? config.jwt : undefined;

  const signing: [string, unknown][] = [
    ['jwt.secret', jwt?.secret || jwt?.secretOrPrivateKey],
    ['jwt.refresh.secret', jwt?.refresh?.secret || jwt?.refresh?.secretOrPrivateKey],
    ['betterAuth.secret', usesBetterAuth ? betterAuthSecret : undefined],
  ];
  const encryption: [string, unknown][] = [
    ['ai.encryptionSecret', isSwitchedOn(config.ai) ? ai?.encryptionSecret : undefined],
    ['ai.mcp.oauthSecret', isSwitchedOn(config.ai) && isSwitchedOn(ai?.mcp) ? mcp?.oauthSecret : undefined],
    ['apiTokens.encryptionKey', isSwitchedOn(config.apiTokens) ? apiTokens?.encryptionKey : undefined],
    ['SECRETS_ENCRYPTION_KEY', usesSharedKey ? env.SECRETS_ENCRYPTION_KEY : undefined],
  ];

  const findings: DeploymentSecretFinding[] = [];
  // Which setting used a value first. The encryption settings share one key by design, so they form one group
  const usedBy = new Map<string, string>();
  const inspect = (key: string, raw: unknown, group: string): void => {
    // An all-digit NSC__* value arrives as a number
    const value = typeof raw === 'number' ? String(raw) : raw;
    if (typeof value !== 'string' || !value) {
      return;
    }
    const other = usedBy.get(value);
    if (isPublicSecret(value)) {
      findings.push({ key, problem: 'is a publicly known default or trivially guessable' });
    } else if (value.length < MIN_SECRET_LENGTH) {
      findings.push({ key, problem: `is shorter than ${MIN_SECRET_LENGTH} characters` });
    } else if (other !== undefined && other !== group) {
      findings.push({ key, problem: `is the same value as ${other}` });
    }
    if (other === undefined) {
      usedBy.set(value, group);
    }
  };
  signing.forEach(([key, value]) => inspect(key, value, key));
  encryption.forEach(([key, value]) => inspect(key, value, 'the encryption secrets'));
  return findings;
}

/**
 * Refuses to start a deployment whose secrets protect nothing (11.53.0, `security.secretCheck`). `local`, `ci` and
 * `e2e` are not checked. Names the settings, never a value.
 *
 * @returns the text of a `SECURITY WARNING` when findings were accepted by configuration, else `undefined`
 */
export function assertDeploymentSecrets(
  config: Partial<IServerOptions>,
  betterAuthSecret?: string,
  env: NodeJS.ProcessEnv = process.env,
  legacyAuth = true,
): string | undefined {
  if (!isDeployedEnv(config.env, env)) {
    return undefined;
  }
  const findings = findDeploymentSecretProblems(config, betterAuthSecret, env, legacyAuth);
  const setting = config.security?.secretCheck;
  const accepted = setting === false ? findings : findings.filter(({ key }) => allowedKeys(setting).includes(key));
  const refused = findings.filter((finding) => !accepted.includes(finding));
  if (refused.length) {
    // A local `env` in a deployment comes from the fallback to the `local` block (see isDeployedEnv())
    const stage = isLocalEnv(config.env)
      ? `"${env.NODE_ENV ?? ''}", a NODE_ENV without a block in config.env.ts that runs on the "${config.env}" block`
      : `"${config.env ?? env.NODE_ENV}"`;
    throw new Error(
      `Refusing to start in ${stage}: ${describe(refused)}. Whoever knows such a secret can sign ` +
        'tokens or read encrypted data. Set a random value of its own for each, e.g. `openssl rand -base64 48`. ' +
        'Changing jwt.* signs users of the legacy auth out. Change a betterAuth.secret in use through ' +
        '`betterAuth.secrets` (old one kept). Without a betterAuth.secret, Better-Auth uses the first jwt.* secret with ' +
        `at least ${MIN_SECRET_LENGTH} characters: keep that value as betterAuth.secret before changing it. ` +
        'A changed encryption secret makes what it encrypted unreadable: until ' +
        "that data is entered again, accept the setting with `security.secretCheck: { allow: ['<setting>'] }`.",
    );
  }
  return accepted.length
    ? `SECURITY WARNING: security.secretCheck accepts secrets that do not protect this deployment: ${describe(accepted)}. ` +
        'Set a random value of its own for each (`openssl rand -base64 48`), then remove the setting.'
    : undefined;
}

function allowedKeys(setting: unknown): string[] {
  const allow = asObject(setting)?.allow;
  const list = typeof allow === 'string' ? allow.split(',') : Array.isArray(allow) ? allow : [];
  return list.filter((key): key is string => typeof key === 'string').map((key) => key.trim());
}

function asObject(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

function describe(findings: DeploymentSecretFinding[]): string {
  return findings.map(({ key, problem }) => `${key} ${problem}`).join('; ');
}

/** Absent, `false` and `{ enabled: false }` are off */
function isSwitchedOn(value: unknown): boolean {
  return !!value && asObject(value)?.enabled !== false;
}
