#!/bin/sh
# Docker entrypoint for the API container.
#
# Runs pending database migrations before starting the NestJS server.
#
# Migrations are compiled to JavaScript by `pnpm run build` (tsconfig.build.json includes
# migrations/ + migrations-utils/), so the production image runs them without a TypeScript
# transpiler — the TypeScript loader's @swc/core is a devDependency and gets pruned.
#
# The migrate CLI is looked up in these layouts; the first one found runs:
#   npm mode     /app/node_modules/.bin/migrate  (bin of @lenne.tech/nest-server)
#   vendor mode  $DIST/bin/migrate.js            (shim copied into dist by copy:bin)
#   vendor mode  $DIST/src/core/modules/migrate/cli/migrate-cli.js (dist/core/… for a build flattened to
#                rootDir src): the framework's own CLI, compiled with the project. It covers a vendored
#                build without copy:bin and is loaded the way bin/migrate.js loads it (run_core_cli below).
#
# No migrations bundled is not a failure: there is nothing to do. A fresh database gets schema and
# indexes from Mongoose at boot, and first-run is handled by the SystemSetup module.
#
# Migrations bundled but NO CLI in any layout is a broken image and is treated like a failed
# migration (below): the start is refused by default, MIGRATIONS_ALLOW_FAILURE=true starts anyway for
# one deploy. Starting regardless would serve a schema that misses those migrations behind a green
# health check. Up to 12.13.0 this script skipped the migrations here and started.
#
# A migration that RUNS AND FAILS *is* a failure, and this entrypoint aborts on it — as does
# nest-server-starter's since DEV-2728. Rationale: serving against a half-applied schema is how
# silent data corruption happens, and the container runtime restarts and retries regardless.
# Opt out per deploy with MIGRATIONS_ALLOW_FAILURE=true (or the long form
# MIGRATE_FAILURE_POLICY=warn, which wins when both are set).
#
# A recorded migration whose FILE IS GONE is not a failure: migrations that ran everywhere are
# often pruned, and the migrate CLI only warns about them (unless NSC__MIGRATE__STRICT=true).
# That is why no --strict is passed below.
#
# Test seams (default to the real values in the container):
#   APP_DIST                compiled output (/app/projects/api/dist in a monorepo, /app/dist standalone)
#   MIGRATE_BIN             path to the npm-mode migrate CLI (overridden in unit tests)
#   SERVER_CMD              command used to start the server (overridden in unit tests)
#   MIGRATE_FAILURE_POLICY  `abort` (default) or `warn`; anything else behaves like `abort`
#   MIGRATIONS_ALLOW_FAILURE  `true` = short form of MIGRATE_FAILURE_POLICY=warn
set -e

DIST="${APP_DIST:-/app/dist}"
MIGRATE_BIN="${MIGRATE_BIN:-/app/node_modules/.bin/migrate}"
VENDOR_MIGRATE="$DIST/bin/migrate.js"
if [ -z "$MIGRATE_FAILURE_POLICY" ]; then
  case "$MIGRATIONS_ALLOW_FAILURE" in
    true) MIGRATE_FAILURE_POLICY=warn ;;
    '' | false) MIGRATE_FAILURE_POLICY=abort ;;
    *)
      echo "[entrypoint] WARNING: unknown MIGRATIONS_ALLOW_FAILURE '$MIGRATIONS_ALLOW_FAILURE' (expected 'true') — using 'abort'."
      MIGRATE_FAILURE_POLICY=abort
      ;;
  esac
fi

run_migrations() {
  if "$@" up --store "$DIST/migrations-utils/migrate.js" --migrations-dir "$DIST/migrations"; then
    echo "[entrypoint] Migrations applied."
  elif [ "$MIGRATE_FAILURE_POLICY" = "warn" ]; then
    echo "[entrypoint] WARNING: migration step failed — continuing to start server (failures allowed for this deploy)."
  else
    echo "[entrypoint] ERROR: migration step failed — refusing to start against a possibly half-applied schema."
    echo "[entrypoint] Fix the migration, or set MIGRATIONS_ALLOW_FAILURE=true for this deploy to start anyway."
    exit 1
  fi
}

# The framework's own CLI, loaded the way bin/migrate.js loads it — never as `node <file>`: the CLI
# starts itself only behind a CommonJS `require.main === module` guard, so a compiled ES module would
# exit 0 without migrating and the start would report "Migrations applied.". `node -e` puts the file
# at argv[1], so the CLI's argv.slice(2) sees exactly `up --store … --migrations-dir …`.
run_core_cli() {
  node -e 'const cli = require(process.argv[1]); Promise.resolve((cli.runCli || cli.main)()).catch((error) => { console.error("Fatal error:", error); process.exitCode = 1; });' "$@"
}

CORE_MIGRATE=""
for candidate in "$DIST/src/core/modules/migrate/cli/migrate-cli.js" "$DIST/core/modules/migrate/cli/migrate-cli.js"; do
  if [ -f "$candidate" ]; then
    CORE_MIGRATE="$candidate"
    break
  fi
done

echo "[entrypoint] Database migrations..."
if [ ! -d "$DIST/migrations" ] || [ -z "$(ls -A "$DIST/migrations" 2>/dev/null)" ]; then
  echo "[entrypoint] no migrations bundled — skipping migrations."
elif [ -x "$MIGRATE_BIN" ]; then
  run_migrations "$MIGRATE_BIN"
elif [ -f "$VENDOR_MIGRATE" ]; then
  run_migrations node "$VENDOR_MIGRATE"
elif [ -n "$CORE_MIGRATE" ]; then
  run_migrations run_core_cli "$CORE_MIGRATE"
elif [ "$MIGRATE_FAILURE_POLICY" = "warn" ]; then
  echo "[entrypoint] WARNING: migrations are bundled, but the image holds no migrate CLI — starting WITHOUT them (failures allowed for this deploy)."
  echo "[entrypoint] Unset MIGRATIONS_ALLOW_FAILURE / MIGRATE_FAILURE_POLICY once the image is fixed."
else
  echo "[entrypoint] ERROR: migrations are bundled in $DIST/migrations, but the image holds no migrate CLI."
  echo "[entrypoint] Looked for $MIGRATE_BIN (npm mode), $VENDOR_MIGRATE and $DIST/src/core/modules/migrate/cli/migrate-cli.js (vendor mode)."
  echo "[entrypoint] Refusing to start without them: rebuild the image (npm mode: @lenne.tech/nest-server in dependencies; vendor mode: copy:bin)."
  echo "[entrypoint] Or set MIGRATIONS_ALLOW_FAILURE=true for this deploy to start anyway."
  exit 1
fi

# The entry point differs by build layout, and guessing wrong yields a bare MODULE_NOT_FOUND plus a
# healthcheck timeout — an expensive way to learn about a path. This repo's own build emits
# dist/main.js; the starter (whose tsconfig rootDir spans migrations/ too) emits dist/src/main.js.
if [ -z "$SERVER_CMD" ]; then
  if [ -f "$DIST/src/main.js" ]; then
    SERVER_CMD="node $DIST/src/main.js"
  elif [ -f "$DIST/main.js" ]; then
    SERVER_CMD="node $DIST/main.js"
  else
    echo "[entrypoint] ERROR: no server entry point found ($DIST/src/main.js or $DIST/main.js)."
    exit 1
  fi
fi

# NOTE: no NODE_OPTIONS=--max-old-space-size here, and that is DELIBERATE.
# Node sizes its default heap from the cgroup memory limit (uv_get_constrained_memory) — but only
# while the flag is UNSET. Pinning a literal disables that auto-sizing, so on a memory-limited
# container the cgroup OOM-killer (SIGKILL, exit 137, no stacktrace) fires before V8's own graceful
# "JavaScript heap out of memory" FATAL. That undiagnosable death is exactly what the process
# diagnostics exist to eliminate. If you ever genuinely need a ceiling, DERIVE it from the container
# limit (~75%), never hardcode one. See docs/REQUEST-LIFECYCLE.md -> Process Diagnostics.

echo "[entrypoint] Starting server..."
exec $SERVER_CMD
