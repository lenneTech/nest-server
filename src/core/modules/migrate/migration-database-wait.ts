import { classifyDatabaseOutage, markDatabaseError } from '../../common/helpers/database-outage.helper.js';
import type { MigrationStateStore } from './migration-state-store.interface.js';

/** How long `migrate up` waits for a database that is not reachable yet */
export const DEFAULT_MIGRATION_CONNECT_TIMEOUT_SECONDS = 90;

/** Longest pause between two attempts; the first pause is one second and doubles */
const MAX_PAUSE_MS = 5000;

/**
 * Parse `NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS`: a positive number of seconds, `0` = do not wait. Anything else takes
 * the default with a warning, so a typo neither switches the wait off nor makes it endless.
 */
export function parseConnectTimeoutEnv(
  value: string | undefined = process.env.NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS,
): number {
  // `Number('')` is 0, which would read an empty variable as "do not wait"
  if (value === undefined || value.trim() === '') {
    return DEFAULT_MIGRATION_CONNECT_TIMEOUT_SECONDS;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds;
  }
  console.warn(
    `[migrate] Unrecognized NSC__MIGRATE__CONNECT_TIMEOUT_SECONDS value "${value}" — using ` +
      `${DEFAULT_MIGRATION_CONNECT_TIMEOUT_SECONDS} seconds.`,
  );
  return DEFAULT_MIGRATION_CONNECT_TIMEOUT_SECONDS;
}

/**
 * Waits until the store's database answers. `migrate up` calls it before it takes the run lock, because a container
 * often starts together with its database (or while that one restarts or fails over), and a failed `migrate up` refuses
 * the start of the server.
 *
 * Only here is repeating safe: no migration has run yet. An error inside a migration is never repeated. Repeated is
 * only what `classifyDatabaseOutage()` recognises as an unreachable database; a refused login, a missing database or a
 * missing driver fails at once. The last error is thrown unchanged once the time is up. The time bounds when an attempt
 * may START: the last one still runs into the driver's own timeout (30 s for the MongoDB driver by default).
 *
 * A store without `ping()` (a project's own) is not waited for.
 */
export async function waitForMigrationDatabase(
  stateStore: MigrationStateStore,
  timeoutSeconds: number = parseConnectTimeoutEnv(),
): Promise<void> {
  if (typeof stateStore.ping !== 'function' || !(timeoutSeconds > 0)) {
    return;
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      await stateStore.ping();
      if (attempt > 1) {
        console.info(`[migrate] Database reachable after ${attempt} attempts.`);
      }
      return;
    } catch (error) {
      // The ping does nothing but talk to the database, so a plain socket or DNS error is the database's as well
      const outage = classifyDatabaseOutage(markDatabaseError(error));
      const pause = Math.min(1000 * 2 ** (attempt - 1), MAX_PAUSE_MS);
      const remaining = deadline - Date.now() - pause;
      if (!outage || remaining <= 0) {
        throw error;
      }
      // The cause only, never the message: a driver's message names the host
      console.warn(
        `[migrate] Database not reachable (${outage.cause}), attempt ${attempt}; trying again in ${pause / 1000} s, ` +
          `for up to ${Math.ceil((deadline - Date.now()) / 1000)} s more.`,
      );
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
}
