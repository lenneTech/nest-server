import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  splitPositionalPlaceholders,
  toDrizzleSql,
} from '../../src/core/common/persistence/sql/positional-placeholders.js';
import { quoteRoleName } from '../../src/core/common/persistence/sql/sql-naming.js';

/** What the Drizzle executor sends to the server: the rendered text and the bound values. */
function render(text: string, params: readonly unknown[] = []): { params: unknown[]; sql: string } {
  return new PgDialect().sqlToQuery(toDrizzleSql(sql, text, params) as never);
}

/**
 * The Drizzle engine turns the framework's positional statements back into bound parameters. pg, TypeORM and Kysely
 * pass the text on unchanged, so the server's parser decides there; these cases hold Drizzle to the same reading.
 */
describe('positional placeholders on the Drizzle engine', () => {
  /**
   * @regression   12.12.2 — quoteRoleName() accepts `$` since 12.12.2, and the Drizzle executor split every
   *   `$<digits>`, also inside the quoted role name: `GRANT … TO "app$7"` went out as `TO "app$1"` with one bound
   *   value, so the server refused the statement and the boot stopped on the Drizzle engine only.
   * @seen-failing Make QUOTED_OR_PLACEHOLDER in src/core/common/persistence/sql/positional-placeholders.ts match
   *   every `$<digits>` again — registered as mutation `drizzle-placeholder-split-ignores-quotes` in
   *   tests/regression-mutations.json.
   */
  it('leaves a $<digits> inside a quoted role name alone', () => {
    const text = `GRANT SELECT, INSERT, UPDATE, DELETE ON "users" TO ${quoteRoleName('app$7')}`;
    expect(render(text)).toEqual({ params: [], sql: text });
  });

  it('leaves literals and dollar-quoted bodies alone and binds the placeholders around them', () => {
    const text = `UPDATE "t" SET "label" = E'Price $5 \\' $1', "note" = 'a''$2' WHERE "id" = $1 AND "v" = $2`;
    expect(render(text, ['id-1', 7])).toEqual({ params: ['id-1', 7], sql: text });

    const body = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $lt$ BEGIN PERFORM $1; END $lt$`;
    expect(render(body)).toEqual({ params: [], sql: body });
  });

  /**
   * @regression   12.12.2 (found in the review of the Drizzle fix, never released) — the first version of the tokenizer
   *   read the apostrophe in a `-- don't` comment of a hand-written `runSqlMigration({ engine: 'drizzle' })` statement
   *   as the start of a literal and kept every placeholder up to the next quote as text. Drizzle numbers only the
   *   bound ones, so `WHERE c = $2` silently received the value of `$1` and the migration changed the wrong rows.
   * @seen-failing Drop the two comment branches from QUOTED_OR_PLACEHOLDER in
   *   src/core/common/persistence/sql/positional-placeholders.ts — registered as mutation
   *   `drizzle-placeholder-comment-opens-literal` in tests/regression-mutations.json.
   */
  it('reads a comment as a comment, so an apostrophe in it hides no placeholder', () => {
    const text = `UPDATE t SET a = $2, b = $1 -- don't change $1 here\nWHERE c = $2 /* it's $2 */ AND d = 'x'`;
    expect(render(text, ['P1', 'P2'])).toEqual({
      params: ['P2', 'P1', 'P2'],
      sql: `UPDATE t SET a = $1, b = $2 -- don't change $1 here\nWHERE c = $3 /* it's $2 */ AND d = 'x'`,
    });
  });

  it('binds an array as one parameter and a repeated placeholder each time', () => {
    expect(render('SELECT $1::text[] AS tags, $2 AS a, $2 AS b', [['x', 'y'], 3])).toEqual({
      params: [['x', 'y'], 3, 3],
      sql: 'SELECT $1::text[] AS tags, $2 AS a, $3 AS b',
    });
  });

  it('splits into raw text and 1-based parameter numbers', () => {
    expect(splitPositionalPlaceholders('A "x$1" $1 B $12')).toEqual(['A "x$1" ', 1, ' B ', 12, '']);
  });
});
