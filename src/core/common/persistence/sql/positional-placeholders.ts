/**
 * Positional placeholders (`$1`, `$2`, …) of a PostgreSQL statement, found the way the server finds them: never inside
 * a quoted identifier (`"app$7"`), a string literal (`'…'`, `E'…'`), a dollar-quoted body (`$lt$ … $lt$`) or a
 * comment (`-- …`, `/* … *\/`; a nested block comment ends at its first `*\/` here).
 *
 * pg, TypeORM and Kysely hand a statement to the server as it is, so the server's parser decides. Drizzle needs each
 * placeholder turned back into a bound parameter, and a split on every `$<digits>` also cut a role name such as
 * `app$7` (allowed since 12.12.2) or a column default such as `'Price $5'` in two, with a parameter in between.
 * Comments count because the statements of `runSqlMigration({ engine: 'drizzle' })` are hand-written: the apostrophe
 * in `-- don't` must not open a literal that swallows the placeholders behind it.
 */
const QUOTED_OR_PLACEHOLDER =
  /("(?:[^"]|"")*"|[Ee]'(?:[^'\\]|\\[\s\S]|'')*'|'(?:[^']|'')*'|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\2\$|--[^\n]*|\/\*[\s\S]*?\*\/)|\$(\d+)/g;

/** The statement as raw text and 1-based parameter numbers, in order; quoted text stays inside the raw parts. */
export function splitPositionalPlaceholders(text: string): Array<number | string> {
  const parts: Array<number | string> = [];
  let rawStart = 0;
  for (const match of text.matchAll(QUOTED_OR_PLACEHOLDER)) {
    if (match[3] === undefined) {
      continue;
    }
    parts.push(text.slice(rawStart, match.index), Number(match[3]));
    rawStart = match.index + match[0].length;
  }
  parts.push(text.slice(rawStart));
  return parts;
}

/** The subset of drizzle-orm's `sql` tag this module uses; the package is an optional peer and loaded lazily. */
export interface DrizzleSqlTag {
  join(chunks: unknown[], separator: unknown): unknown;
  param(value: unknown): unknown;
  raw(text: string): unknown;
}

/**
 * A positional statement as Drizzle SQL with the values bound as parameters again. `sql.param()`, not
 * `sql\`${value}\``: the template expands an array into a list of parameters, which turns a `text[]` into a row.
 */
export function toDrizzleSql(sql: DrizzleSqlTag, text: string, params: readonly unknown[]): unknown {
  return sql.join(
    splitPositionalPlaceholders(text).map((part) =>
      typeof part === 'number' ? sql.param(params[part - 1]) : sql.raw(part),
    ),
    sql.raw(''),
  );
}
