/**
 * E2E: the reference server while its database is unreachable (12.16.0): MongoDB in the `e2e` project, PostgreSQL in
 * the `postgres` project (the database tests/postgres-file.setup.ts created for this file, behind the proxy).
 *
 * A TCP proxy stands between the application and the database (`tests/helpers/database-outage-proxy.ts`); taking it
 * down resets every open connection and refuses new ones, which is what the application sees while a database server
 * restarts. Every request a client makes then answers 503, with `Retry-After` where repeating is safe — never 401,
 * which a frontend reads as "signed out", and never "invalid credentials", which a user reads as a wrong password.
 * After the database is back, the same session works again without a restart. Real outages (container stop and
 * start, pause, replica-set step-down, PostgreSQL fast shutdown and `pg_terminate_backend`) were measured against the
 * same routes; the error shapes they produce are asserted in tests/unit/database-unavailable.spec.ts.
 *
 * The reference `ServerModule` (legacy and IAM authentication, as most projects run it), one database per file: the
 * configuration is read from the environment when `ServerModule` is first imported. The suite itself is
 * tests/helpers/database-outage-suite.ts.
 *
 * @regression   12.16.0 — during a database outage every signed-in request answered 401 (the failed session lookup
 *   read as "no session", so a frontend signed the user out), sign-in answered "invalid credentials", and everything
 *   else 500.
 * @seen-failing Leave DatabaseUnavailableFilter out of CoreModule (src/core.module.ts) — registered as mutation
 *   `database-unavailable-filter-not-registered` in tests/regression-mutations.json; answer Better-Auth's own routes as
 *   they come in CoreBetterAuthService.sendBetterAuthResponse() — mutation `better-auth-route-outage-as-500`; read a
 *   failed SQL session lookup as "no session" in CoreBetterAuthService.liveSession() — mutation
 *   `sql-session-lookup-swallows-outage` (the session token as bearer, red in the postgres project). The middleware's
 *   and the legacy guard's own rethrows are pinned in tests/unit/database-unavailable.spec.ts: here a second lookup
 *   answers 503 as well and hides them.
 *
 * @regression   12.16.0 — the authentication path answered the sign-out with 503 during an outage: the httpOnly session
 *   cookie stayed in the browser, and the next person at a shared device was signed in as its owner once the database
 *   was back.
 * @seen-failing Rethrow the outage on the sign-out too, in CoreBetterAuthMiddleware.rethrowOutage() — mutation
 *   `sign-out-outage-keeps-cookie-middleware` — or in RolesGuard.tryIdentifyOptionalUser() — mutation
 *   `sign-out-outage-keeps-cookie-guard`, both in tests/regression-mutations.json.
 */
import { describeDatabaseOutage } from './helpers/database-outage-suite';

describeDatabaseOutage(process.env.NSC__DATABASE__OWNER_URL ? 'postgres' : 'mongodb');
