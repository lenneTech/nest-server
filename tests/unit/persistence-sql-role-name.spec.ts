import { describe, expect, it } from 'vitest';

import {
  grantStatement,
  syncTableStatements,
} from '../../src/core/common/persistence/sql/postgres/postgres-schema.compiler.js';
import { planPostgresSchema } from '../../src/core/common/persistence/sql/postgres/postgres-schema.migrator.js';
import { quoteIdentifier, quoteRoleName } from '../../src/core/common/persistence/sql/sql-naming.js';

/**
 * The application role a GRANT names comes from the user of `NSC__DATABASE__URL`, not from a model. Platforms name
 * roles with hyphens (`<project>-<stage>-<service>-app`), which PostgreSQL accepts once the name is quoted.
 */
describe('SQL role names', () => {
  /**
   * @regression   12.12.1 — the schema migrator quoted the application role with quoteIdentifier(), which accepts only
   *   `[A-Za-z_]\w*`. A role named `acme-prod-api-app` stopped the boot at the first GRANT ("is not a valid SQL
   *   identifier"), so no project with such a role could run nest-server on PostgreSQL.
   * @seen-failing Quote the role in grantStatement() in src/core/common/persistence/sql/postgres/postgres-schema.compiler.ts
   *   with quoteIdentifier() again — registered as mutation `sql-grant-role-name-as-identifier` in
   *   tests/regression-mutations.json.
   */
  it('grants to a role whose name contains hyphens', () => {
    expect(grantStatement('users', 'acme-prod-api-app')).toBe(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON "users" TO "acme-prod-api-app"',
    );
    expect(syncTableStatements('notes', { sequence: 'notes_sync_seq' } as never, 'shop-dev-api-app')[1]).toBe(
      'GRANT USAGE ON SEQUENCE "notes_sync_seq" TO "shop-dev-api-app"',
    );
  });

  /**
   * @regression   12.12.1 — the same quoteIdentifier() refusal in the migrator's `GRANT USAGE ON SCHEMA`, planned when
   *   the application role may not use the current schema (a dedicated schema, or `public` after
   *   `REVOKE … FROM PUBLIC`). No other suite reaches that branch: every test database lets `nest_app` use `public`.
   * @seen-failing Quote the role in the schema GRANT of planPostgresSchema() in
   *   src/core/common/persistence/sql/postgres/postgres-schema.migrator.ts with quoteIdentifier() again — registered as
   *   mutation `sql-schema-grant-role-name-as-identifier` in tests/regression-mutations.json.
   */
  it('lets a role whose name contains hyphens use the schema', async () => {
    const run = async (statement: { text: string }) =>
      statement.text.includes('current_schema() AS schema')
        ? { rowCount: 1, rows: [{ schema: 'app', usage: false }] }
        : { rowCount: 0, rows: [] };
    const changes = await planPostgresSchema(run as never, [], {
      appRole: 'acme-prod-api-app',
      isTenantIsolated: () => false,
    } as never);
    expect(changes.flatMap((change) => change.statements)).toContain(
      'GRANT USAGE ON SCHEMA "app" TO "acme-prod-api-app"',
    );
  });

  it('keeps the plain role names it always accepted', () => {
    expect(quoteRoleName('nest_app')).toBe('"nest_app"');
    expect(quoteRoleName('app$role')).toBe('"app$role"');
  });

  it('refuses anything that could leave the quotes or is no role name', () => {
    for (const name of ['', 'a"b', 'a\\b', 'a b', 'a;b', '-app', '1app', 'a\nb', 'x'.repeat(64)]) {
      expect(() => quoteRoleName(name), JSON.stringify(name)).toThrow(/not a valid role name/);
    }
  });

  it('leaves the identifier rule for tables and columns as strict as before', () => {
    expect(() => quoteIdentifier('acme-prod-api-app')).toThrow(/not a valid SQL identifier/);
  });
});
