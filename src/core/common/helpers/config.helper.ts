import * as dotenv from 'dotenv';
import _ from 'lodash';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as process from 'node:process';
import { join, resolve } from 'path';

/**
 * Helper class for configurations
 * @deprecated use functions directly
 */
export default class Config {
  /**
   * Special merge function (e.g. for configurations)
   *
   * It acts like the merge function of lodash:
   * - Source objects are merged into the destination object
   * - Source objects are applied from left to right
   * - Subsequent sources overwrite property assignments of previous sources
   *
   * except that arrays are not merged but overwrite arrays of previous sources.
   *
   * @param {any} obj destination object
   * @param {any[]} sources source objects
   * @returns {any}
   */
  public static merge(obj: Record<string, any>, ...sources: any[]): any {
    return merge(obj, sources);
  }
}

/**
 * The local configuration `loadLocalConfig` names, read SYNCHRONOUSLY — or `undefined` when there is none.
 *
 * - `true`: `config.json` in the working directory, then `src/config.json` (the project, never this package).
 * - a path: relative paths resolve against the working directory. `.json` is read as JSON, anything else is loaded
 *   as a module (`require`, which also loads ESM without top-level await) and its default export is used.
 *
 * Until 12.0.0 this used `import()`, relative to THIS helper's own directory: in npm mode that searched
 * `node_modules/@lenne.tech/nest-server/dist/…`, a JSON file needs an import attribute that was never passed (under
 * `module: nodenext` the `import()` stays native), and the merge landed after the configuration had been returned.
 *
 * @param loadLocalConfig the `loadLocalConfig` setting
 * @param cwd the directory relative paths and the `true` search start from (default: `process.cwd()`)
 */
export function loadLocalConfigFile(
  loadLocalConfig: boolean | string,
  cwd: string = process.cwd(),
): Record<string, any> | undefined {
  const candidates =
    typeof loadLocalConfig === 'string'
      ? [resolve(cwd, loadLocalConfig)]
      : loadLocalConfig
        ? [join(cwd, 'config.json'), join(cwd, 'src', 'config.json')]
        : [];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) {
    return undefined;
  }
  if (file.endsWith('.json')) {
    let invalid: unknown;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      invalid = withoutJsonContent(e);
    }
    // Thrown out here, without the original error: as `cause` it would print the quoted content after all
    throw new Error(`Local configuration ${file} could not be read: ${invalid}`);
  }
  const loaded = createRequire(join(cwd, 'package.json'))(file);
  return loaded?.default ?? loaded;
}

/**
 * What a failed `JSON.parse()` of a configuration may say: that it is invalid, and where. V8 quotes the text around the
 * error in the message and the stack (`Unexpected token 's', ..."{"secret":s3cr3t"... is not valid JSON`), and this text
 * is configuration, so the error itself must never be printed or rethrown. Any other error is returned as it is.
 */
function withoutJsonContent(error: unknown): unknown {
  if (!(error instanceof SyntaxError)) {
    return error;
  }
  const position = /at position \d+(?: \(line \d+ column \d+\))?/.exec(error.message)?.[0];
  return `invalid JSON${position ? ` ${position}` : ''}`;
}

/** Whether the test-runner fallback for `NODE_ENV=test` has been reported in this module instance */
let testRunnerFallbackReported = false;

/**
 * The block of `config` that `NODE_ENV` selects — or a refusal.
 *
 * Until 12.7.0 a `NODE_ENV` without a block (and an empty one, via `'' || 'local'`) got the `local` block, whose
 * `env` then claimed `local` on a deployed stage: public dummy secrets, the anonymous system setup, `GET /config`,
 * the SSRF guard's private targets and the development MCP OAuth secret, all opened by a typo or a missing block.
 * Now:
 *
 * - `NODE_ENV` unset → `defaultEnv` (`local`), as before.
 * - `NODE_ENV` empty or blank → refused. `NODE_ENV=${NODE_ENV}` in a compose file passes `''` when the host does not
 *   set the variable, and that must not read as "local".
 * - `NODE_ENV` without a block → refused, naming the blocks that exist.
 * - The one exception: `NODE_ENV=test` while a test runner is active (`VITEST` or `JEST_WORKER_ID`), because vitest
 *   sets that value and many repositories have no `test` block. It keeps the `local` block, with one warning.
 */
function selectEnvironmentBlock(
  config: Record<string, any>,
  defaultEnv: string,
  // `any`, not `Record<string, any>`: it is what getEnvironmentConfig() returns, and a project spreading that result
  // (`{ ...envConfig, auth }`) loses every other field under the narrower type — a type break in consumer code
): { env: string; envConfig: any } {
  const requested = process.env['NODE_ENV'];
  if (requested === undefined) {
    return { env: defaultEnv, envConfig: config[defaultEnv] || config.local || {} };
  }
  const known = Object.keys(config).join(', ') || 'none';
  if (requested.trim() === '') {
    throw new Error(
      `NODE_ENV is set but empty (known: ${known}). Set it to one of them, or unset it for local. ` +
        'A compose file with NODE_ENV=${NODE_ENV} passes an empty value when the host does not set the variable.',
    );
  }
  if (Object.hasOwn(config, requested) && config[requested]) {
    return { env: requested, envConfig: config[requested] };
  }
  if (requested === 'test' && (process.env['VITEST'] || process.env['JEST_WORKER_ID'])) {
    if (!testRunnerFallbackReported) {
      testRunnerFallbackReported = true;
      console.warn(
        "NODE_ENV='test' has no block in the configuration; a test runner is active, so the local block is used. " +
          'Add a test block to silence this.',
      );
    }
    return { env: requested, envConfig: config.local || {} };
  }
  throw new Error(
    `NODE_ENV='${requested}' has no block in the configuration (known: ${known}). Add a block for it, or set NODE_ENV ` +
      'to one of the known environments. Prefer the block: other libraries read NODE_ENV themselves.',
  );
}

/**
 * Get environment configuration (deeply merged into config object set via options)
 *
 * The configuration is extended via deep merge in the following order:
 * 1. config[env] (if set)
 * 2.
 *
 * `NODE_ENV` must name a block of `config` (12.7.0): an empty value or one without a block throws, except
 * `NODE_ENV=test` under a test runner — see `selectEnvironmentBlock()`.
 *
 * @param options options for processing
 * @param options.config config object with different environments as main keys (see config.env.ts) to merge environment configurations into (default: {})
 * @param options.defaultEnv default environment to use if no NODE_ENV is set (default: 'local')
 * @param options.envPath path to .env file (default: undefined => default of dotenv)
 */
export function getEnvironmentConfig(options: { config?: Record<string, any>; defaultEnv?: string; envPath?: string }) {
  const { config, defaultEnv, envPath } = {
    config: {},
    defaultEnv: 'local',
    ...options,
  };

  // `quiet: true` silences dotenv's startup banner ("◇ injected env (N) from .env // tip: …"),
  // which is purely cosmetic and carries promotional content. Warnings (`⚠`) for genuine
  // misconfiguration still surface.
  if (envPath) {
    dotenv.config({ path: envPath, quiet: true });
  } else {
    dotenv.config({ quiet: true });
  }

  const { env, envConfig } = selectEnvironmentBlock(config, defaultEnv);

  // Merge with localConfig (e.g. config.json)
  if (envConfig.loadLocalConfig) {
    const localConfig = loadLocalConfigFile(envConfig.loadLocalConfig);
    if (localConfig) {
      merge(envConfig, localConfig);
    } else if (typeof envConfig.loadLocalConfig === 'string') {
      console.warn(
        `Local configuration ${envConfig.loadLocalConfig} (loadLocalConfig) not found — continuing without it`,
      );
    } else {
      console.info('No local config.json (loadLocalConfig) — using the environment configuration only');
    }
  }

  // .env handling via dotenv
  if (process.env['NEST_SERVER_CONFIG']) {
    try {
      const dotEnvConfig = JSON.parse(process.env['NEST_SERVER_CONFIG']);
      if (dotEnvConfig && Object.keys(dotEnvConfig).length > 0) {
        merge(envConfig, dotEnvConfig);
        console.info('NEST_SERVER_CONFIG used from .env');
      }
    } catch (e) {
      console.error('Error parsing NEST_SERVER_CONFIG from .env: ', withoutJsonContent(e));
      console.error(
        'Maybe the JSON is invalid? Please check the value of NEST_SERVER_CONFIG in .env file (e.g. via https://jsonlint.com/)',
      );
    }
  }

  // Merge with environment variables
  const environmentObject = getEnvironmentObject();
  const environmentObjectKeyCount = Object.keys(environmentObject).length;
  if (environmentObjectKeyCount > 0) {
    merge(envConfig, environmentObject);
    console.info(
      `Environment object from the environment integrated into the configuration with ${environmentObjectKeyCount} keys`,
    );
  }

  console.info(`Configured for: ${envConfig.env}${env !== envConfig.env ? ` (requested: ${env})` : ''}`);
  return envConfig;
}

/**
 * Converts one `NSC__…` value (see {@link getEnvironmentObject}). `key` names the variable in the error, `segment` is
 * the last segment of its path.
 */
function prepareEnvironmentValue(
  key: string,
  segment: string,
  value: boolean | number | string,
): boolean | number | string {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'true') {
    return true;
  }
  if (lower === 'false') {
    return false;
  }
  if (segment === 'enabled') {
    if (trimmed === '1') {
      return true;
    }
    if (trimmed === '0') {
      return false;
    }
    throw new Error(
      `${key}="${value}" is not a switch value: write true or false (1 or 0 work too). ` +
        'Before 12.11.0 any other text counted as switched on.',
    );
  }
  if (!isNaN(Number(value))) {
    return Number(value);
  }
  return value;
}

/**
 * Get environment object from environment variables (`NSC__…`).
 *
 * Values, since 12.11.0:
 * - an empty value (or one of spaces only) counts as NOT SET — the entry is left out, and so are the objects of its
 *   path. Before, `NSC__X__ENABLED=` became `0`, which every `enabled !== false` check reads as on, and
 *   `NSC__REDIS__HOST=` would have created `redis: {}`, which switches Redis on;
 * - `true` / `false` in any case and with surrounding spaces become booleans (before: only exactly `true` / `false`;
 *   `FALSE` stayed text and switched a feature ON);
 * - a key named `enabled` takes only `true`, `false`, `1` or `0` and refuses anything else with an error, so a
 *   misspelled off switch (`off`, `no`) stops the start instead of leaving the feature on;
 * - anything `Number()` reads becomes a number, everything else stays text.
 */
export function getEnvironmentObject(options?: {
  prefix?: string;
  processEnv?: Record<string, boolean | number | string>;
}) {
  const config = {
    prefix: 'NSC__',
    processEnv: process.env,
    ...options,
  };
  const output = {};

  Object.entries(config.processEnv)
    .filter(([key]) => key.startsWith(config.prefix))
    .forEach(([key, value]) => {
      // An empty value counts as not set: no entry, and no objects along its path (12.11.0)
      if (typeof value === 'string' && value.trim() === '') {
        return;
      }

      // Remove prefix from key
      const adjustedKey = key.slice(config.prefix?.length || 0);

      // Convert key to path
      const path = adjustedKey.split('__').map((part) =>
        part
          .split('_')
          .map((s, i) => (i === 0 ? s.toLowerCase() : s[0].toUpperCase() + s.slice(1).toLowerCase()))
          .join(''),
      );

      // Set value in output object
      let current = output;
      for (let i = 0; i < path.length; i++) {
        const segment = path[i];
        if (i === path.length - 1) {
          // value preparation
          value = prepareEnvironmentValue(key, segment, value);

          current[segment] = value;
        } else {
          current = current[segment] = current[segment] || {};
        }
      }
    });

  return output;
}

/**
 * Special merge function (e.g. for configurations)
 *
 * It acts like the merge function of lodash:
 * - Source objects are merged into the destination object
 * - Source objects are applied from left to right
 * - Subsequent sources overwrite property assignments of previous sources
 *
 * except that arrays are not merged but overwrite arrays of previous sources.
 *
 * @param {any} obj destination object
 * @param {any[]} sources source objects
 * @returns {any}
 */
export function merge(obj: Record<string, any>, ...sources: any[]): any {
  return _.mergeWith(obj, ...sources, (objValue: any, srcValue: any) => {
    if (Array.isArray(srcValue)) {
      return srcValue;
    }
  });
}

/**
 * Resolve nodemailer's `smtp.secure` flag, deriving it from the port when it was not set.
 *
 * ── The defect this exists for ─────────────────────────────────────────────────
 * `secure` does not mean "use encryption". It means "start the TLS handshake IMMEDIATELY, before
 * any SMTP conversation" — implicit TLS, which only port **465** speaks. Port 587 is the
 * submission port: the session opens in plaintext and is upgraded via STARTTLS, which nodemailer
 * does on its own with `secure: false`.
 *
 * Pairing the common default port 587 with `secure: true` therefore cannot work. Nodemailer sends
 * a TLS ClientHello, the server answers with an SMTP greeting, and OpenSSL reports
 * `wrong version number`. This framework's `production` profile shipped exactly that pairing —
 * port 587 by default, `secure` true unless explicitly disabled — so a deployment that configured
 * nothing beyond host and credentials could not send ANY mail.
 *
 * It stayed invisible because authentication mail is deliberately fire-and-forget: the send is not
 * awaited (it would leak whether an address exists), so the failure never reached a response. The
 * API answered 200, the operator saw success, and every password-reset mail died in transport with
 * only a log line. Found in production, not by a test.
 *
 * ── Why ONLY the two canonical values override ─────────────────────────────────
 * `secure` is not an independent setting. It is a CONSEQUENCE of the port: 465 negotiates TLS
 * immediately, everything else upgrades through STARTTLS. Letting the two be configured
 * independently is precisely what allowed the broken pairing to exist.
 *
 * Both obvious string rules have a silent wrong side:
 *
 *   `value !== 'false'`  — an unset or unknown value yields TRUE, paired with 587. The reported
 *                          outage.
 *   `value === 'true'`   — `1` or `yes` yields FALSE. On port 465 that is a plaintext handshake
 *                          against a TLS-only port: the same outage, mirrored.
 *
 * So only `'true'` and `'false'` override. Anything else — `1`, `yes`, a typo — falls back to the
 * port, which is the fact rather than a guess. No input value can produce a pair that cannot
 * connect, which is a stronger property than either rule had.
 *
 * The one behaviour change for a value that IS set: a non-canonical value on a non-465 port now
 * resolves to `false` where it used to be `true`. Every such combination was broken, so this fixes
 * rather than regresses — and `SMTP_SECURE=1` on 465, the case worth protecting, still resolves to
 * `true` via the port.
 *
 * An explicit `'true'` on 587 (or `'false'` on 465) is still honoured and still impossible; that is
 * deliberate, and `warnOnImpossibleSmtpTlsCombination()` reports it rather than overruling it.
 *
 * @param value - the raw `SMTP_SECURE` environment value, if any
 * @param port  - the resolved SMTP port
 * @returns whether nodemailer should open the connection with implicit TLS
 */
export function resolveSmtpSecure(value: string | undefined, port: number): boolean {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : undefined;

  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }

  // Unset or non-canonical: 465 is the only port that speaks implicit TLS.
  return port === 465;
}

/**
 * Whether an SMTP port/TLS pair describes a connection that cannot succeed.
 *
 * `secure: true` off port 465 is the fatal one — a TLS handshake against a plaintext greeting.
 * `secure: false` ON 465 is its mirror and equally broken, just rarer.
 *
 * Reported rather than corrected: a deployment may legitimately run submission on a non-standard
 * port, and silently overriding an explicit setting is how the original defect became invisible in
 * the first place.
 */
export function isImpossibleSmtpTlsCombination(port: number, secure: boolean): boolean {
  if (!Number.isFinite(port)) {
    return false;
  }
  return secure ? port !== 465 : port === 465;
}
