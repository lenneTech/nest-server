import { describe, expect, it } from 'vitest';

import {
  mysqlKeyRetrievalOption,
  MysqlTransportUndecidedError,
} from '../../src/core/common/persistence/sql/mysql/mysql-transport';

/**
 * How the password travels on a MySQL connection without TLS (12.6.20). mysql2 3.26 no longer fetches the server's RSA
 * key over a plain connection (GHSA-cc6q-ch5m-cffx), so the first login after a MySQL restart fails with
 * PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED unless something allows it. The framework allows it where no one sits in the network
 * path and refuses an undecided MySQL URL everywhere else, before anything connects.
 */
describe('MySQL transport: key retrieval without TLS', () => {
  const plain = 'mysql://app:secret@db.internal:3306/project';

  it('allows key retrieval in local, ci and e2e when the URL says nothing', () => {
    for (const env of ['local', 'ci', 'e2e']) {
      expect(mysqlKeyRetrievalOption(plain, 'mysql', env)).toEqual({ allowPublicKeyRetrieval: true });
    }
  });

  /**
   * @regression   12.6.20 — with mysql2 3.26 a deployed MySQL source without TLS booted while the server's cache was
   *   warm and failed with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED on the first login after the next MySQL restart.
   * @seen-failing Return no option instead of refusing for an undecided MySQL URL in mysqlKeyRetrievalOption()
   *   (src/core/common/persistence/sql/mysql/mysql-transport.ts) — registered as mutation
   *   `mysql-transport-undecided-deployed-accepted` in tests/regression-mutations.json.
   */
  it('refuses an undecided MySQL URL on a deployed environment and names the ways out', () => {
    for (const env of ['production', 'develop', 'test', 'staging']) {
      expect(() => mysqlKeyRetrievalOption(plain, 'mysql', env)).toThrow(MysqlTransportUndecidedError);
    }
    let message = '';
    try {
      mysqlKeyRetrievalOption(plain, 'mysql', 'production');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('mysql://db.internal:3306');
    expect(message).toContain('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED');
    expect(message).toContain('?ssl=');
    // TLS without verifyIdentity accepts any certificate a trusted CA issued for any domain
    expect(message).toContain('"verifyIdentity":true');
    expect(message).toContain('?serverPublicKey=');
    expect(message).toContain('?allowPublicKeyRetrieval=true');
    expect(message).toContain('?allowPublicKeyRetrieval=false');
    // Never the credentials
    expect(message).not.toContain('secret');
    expect(message).not.toContain('app:');
  });

  /**
   * @regression   12.6.20 — the URL is the project's explicit decision: the framework must not add its own
   *   allowPublicKeyRetrieval next to it, because mysql2 keeps an option set in the object over the URL's value, so a
   *   `?allowPublicKeyRetrieval=false` would silently become `true`.
   * @seen-failing Ignore the URL's parameters in mysqlKeyRetrievalOption()
   *   (src/core/common/persistence/sql/mysql/mysql-transport.ts) — registered as mutation
   *   `mysql-transport-url-overridden` in tests/regression-mutations.json.
   */
  it('lets the URL decide in every environment', () => {
    const decided = [
      `${plain}?allowPublicKeyRetrieval=false`,
      `${plain}?allowPublicKeyRetrieval=true`,
      `${plain}?ssl=${encodeURIComponent('{"rejectUnauthorized":true}')}`,
      `${plain}?ssl={"rejectUnauthorized":true}`,
      `${plain}?serverPublicKey=${encodeURIComponent('-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----')}`,
      `${plain}?socketPath=${encodeURIComponent('/var/run/mysqld/mysqld.sock')}`,
    ];
    for (const url of decided) {
      for (const env of ['local', 'production']) {
        expect(mysqlKeyRetrievalOption(url, 'mysql', env)).toEqual({});
      }
    }
  });

  it('leaves a deployed MariaDB source alone (mysql_native_password needs no RSA key)', () => {
    expect(mysqlKeyRetrievalOption('mariadb://app:secret@db.internal:3306/project', 'mariadb', 'production')).toEqual(
      {},
    );
  });

  it('reads the running configuration when no environment is passed', () => {
    const before = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'e2e';
      // The unit runner has no configuration of its own, so the environment comes from NODE_ENV
      expect(mysqlKeyRetrievalOption(plain, 'mysql')).toEqual({ allowPublicKeyRetrieval: true });
    } finally {
      process.env.NODE_ENV = before;
    }
  });
});
