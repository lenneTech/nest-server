import { columnName } from '../persistence/sql/sql-naming.js';

/**
 * The keys a secret field can arrive under: its own name and its SQL column (12.3.1). A row read through
 * `store.native()` / `store.raw()` carries snake_case columns (`password_reset_token`), and a route returning it
 * unchanged handed every secret but `password` — the one spelled alike — to the client. `id` / `_id` keep their own
 * spelling only (their column is `id`), and a name that is no identifier has no column.
 */
export function secretFieldKeys(fields: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const field of fields) {
    keys.add(field);
    if (field === 'id' || field === '_id') {
      continue;
    }
    try {
      keys.add(columnName(field));
    } catch {
      // Not an identifier, so no column carries it
    }
  }
  return keys;
}
