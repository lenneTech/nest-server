import { isLocalEnv } from '../../../helpers/cookies.helper.js';
import { ConfigService } from '../../../services/config.service.js';
import { redactUrl } from '../../data-source.config.js';
import type { MysqlVariant } from './mysql-session.js';

/**
 * How the password travels on a MySQL connection without TLS (12.6.20).
 *
 * MySQL 8.4 signs accounts in with `caching_sha2_password`. While the server holds the account in its cache, a scrambled
 * proof suffices; the first login after a restart (or `FLUSH PRIVILEGES`, a password change) needs the password itself.
 * Without TLS the client encrypts it with the server's RSA public key — and mysql2 up to 3.25 fetched that key from
 * whoever answered, so a host in the network path could hand out its own key and read the password
 * (GHSA-cc6q-ch5m-cffx). mysql2 3.26 refuses the fetch unless TLS, a socket path, a pinned key (`serverPublicKey`) or
 * `allowPublicKeyRetrieval: true` allows it, and the login fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. While the
 * cache is warm everything works, so the failure surfaces only after the next MySQL restart.
 *
 * The framework therefore decides once, for every connection it opens:
 *
 * | The URL says … | `local` / `ci` / `e2e` | every other environment |
 * |---|---|---|
 * | `ssl`, `socketPath`, `serverPublicKey` or `allowPublicKeyRetrieval` | the URL decides | the URL decides |
 * | nothing | key retrieval allowed (no one sits in the path of a developer's or a runner's own network) | **refused at once** on MySQL, naming the ways out; MariaDB (`mysql_native_password` by default) is left alone |
 *
 * `?allowPublicKeyRetrieval=false` is the explicit answer for an account that needs no RSA key
 * (`mysql_native_password`): it silences the refusal and allows nothing.
 */

/** URL parameters with which a project states how the password travels on a connection without TLS */
export const MYSQL_TRANSPORT_PARAMETERS = ['allowPublicKeyRetrieval', 'serverPublicKey', 'socketPath', 'ssl'] as const;

/** A deployed MySQL source whose URL does not say how the password travels (12.6.20) */
export class MysqlTransportUndecidedError extends Error {
  override readonly name = 'MysqlTransportUndecidedError';
}

/**
 * The environment the running configuration names, else `NODE_ENV` (the migrate CLI runs without a configuration); an
 * unset `NODE_ENV` means `local`, as in `getEnvironmentConfig()`
 */
export function currentMysqlEnvironment(): string {
  return ConfigService.configFastButReadOnly?.env || process.env.NODE_ENV || 'local';
}

/**
 * The option the framework adds to a connection's options: `allowPublicKeyRetrieval: true` in `local` / `ci` / `e2e`
 * when the URL states nothing, otherwise none — the URL's own parameters reach mysql2 unchanged and decide. Throws
 * `MysqlTransportUndecidedError` for a MySQL URL that states nothing on any other environment.
 *
 * @param url - the source's URL (`mysql://` or `mariadb://`)
 * @param variant - the server the URL reaches
 * @param env - the configured environment; defaults to the running one
 */
export function mysqlKeyRetrievalOption(
  url: string,
  variant: MysqlVariant,
  env: string | undefined = currentMysqlEnvironment(),
): { allowPublicKeyRetrieval?: true } {
  const stated = statedTransportParameters(url);
  if (stated === null || stated.length > 0) {
    // The URL decides (an unparsable URL fails in the driver with its own message)
    return {};
  }
  if (isLocalEnv(env)) {
    return { allowPublicKeyRetrieval: true };
  }
  if (variant === 'mysql') {
    throw new MysqlTransportUndecidedError(
      `The MySQL source ${redactUrl(url)} does not say how the password travels, and the environment ` +
        `"${env ?? ''}" is not local. mysql2 fetches the server's RSA key over a connection without TLS only when ` +
        'allowed, so the first login after the next MySQL restart would fail with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED. ' +
        'Add one parameter to the URL: ?ssl={"rejectUnauthorized":true,"verifyIdentity":true} (TLS, recommended: verifyIdentity makes mysql2 ' +
        'check that the certificate names the URL host, which must be a DNS name; with your CA add "ca":"<PEM>"), ' +
        "?serverPublicKey=<PEM of the server's RSA public key>, " +
        '?allowPublicKeyRetrieval=true (accepts that a host in the network path can read the password), or ' +
        '?allowPublicKeyRetrieval=false when the account does not use caching_sha2_password. ' +
        'See migration-guides/12.6.19-to-12.6.20.md.',
    );
  }
  return {};
}

/** The transport parameters the URL carries, or `null` when it cannot be parsed */
function statedTransportParameters(url: string): null | string[] {
  let parameters: URLSearchParams;
  try {
    parameters = new URL(url).searchParams;
  } catch {
    return null;
  }
  return MYSQL_TRANSPORT_PARAMETERS.filter((name) => parameters.has(name));
}
