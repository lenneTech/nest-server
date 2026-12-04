/**
 * Unit test for docker-entrypoint.sh — the failure policy for migrations that run before the server.
 *
 * A migration that RAN AND FAILED refuses the start by default: a failed schema migration is
 * otherwise indistinguishable from a good deploy. MIGRATIONS_ALLOW_FAILURE=true (or the long form
 * MIGRATE_FAILURE_POLICY=warn, which wins when both are set) opts out per deploy (DEV-2728, in
 * lockstep with nest-server-starter's entrypoint). A recorded migration whose file was pruned stays a
 * warning: that is the migrate CLI's own tolerance, which the entrypoint keeps by never passing
 * --strict.
 *
 * Migrations bundled but no migrate CLI in any layout (npm bin, the vendored dist/bin shim, the
 * compiled core CLI) is a broken image and refuses the start by default, like a failed migration
 * (12.13.1, in lockstep with nest-server-starter). The core CLI is loaded the way bin/migrate.js loads
 * it, because a compiled ES module started as `node <file>` exits 0 without migrating — asserted below
 * with an ESM stub that carries the real CLI's guard.
 *
 * Skipped on win32: the script runs in Linux containers only, and there is no `sh` to run it with.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ENTRYPOINT = join(process.cwd(), 'docker-entrypoint.sh');
const SERVER_MARKER = '__SERVER_STARTED__';

/** Runs the entrypoint; throws (via execFileSync) on a non-zero exit. */
function runEntrypoint(env: Record<string, string>): string {
  return execFileSync('sh', [ENTRYPOINT], {
    encoding: 'utf-8',
    // Both policy variables are PINNED empty, so a value in the invoking shell can never turn a
    // "default" case into a test of something else.
    env: {
      ...process.env,
      MIGRATE_FAILURE_POLICY: '',
      MIGRATIONS_ALLOW_FAILURE: '',
      SERVER_CMD: `echo ${SERVER_MARKER}`,
      ...env,
    },
  });
}

/** Runs the entrypoint where it must exit non-zero; returns status and what it printed. */
function runEntrypointExpectingFailure(env: Record<string, string>): { status?: number; stdout: string } {
  try {
    runEntrypoint(env);
  } catch (e) {
    const error = e as { status?: number; stdout?: string };
    return { status: error.status, stdout: error.stdout ?? '' };
  }
  throw new Error('expected the entrypoint to exit non-zero, but it succeeded');
}

describe.skipIf(process.platform === 'win32')(
  'docker-entrypoint.sh — migration failure policy (skipped on win32: a Linux-container script)',
  () => {
    let dir: string;
    let dist: string;
    let failingCli: string;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'entrypoint-'));
      dist = join(dir, 'dist');
      mkdirSync(join(dist, 'migrations'), { recursive: true });
      writeFileSync(join(dist, 'migrations', '1750000000000-noop.js'), 'exports.up = async () => {};\n');
      failingCli = join(dir, 'migrate-fails');
      writeFileSync(failingCli, '#!/bin/sh\nexit 1\n');
      chmodSync(failingCli, 0o755);
    });

    afterEach(() => {
      rmSync(dir, { force: true, recursive: true });
    });

    it('refuses to start by default when a migration ran and failed', () => {
      const error = runEntrypointExpectingFailure({ APP_DIST: dist, MIGRATE_BIN: failingCli });
      expect(error.status).toBe(1);
      expect(error.stdout).toContain('refusing to start against a possibly half-applied schema');
      expect(error.stdout).toContain('MIGRATIONS_ALLOW_FAILURE=true');
      expect(error.stdout).not.toContain(SERVER_MARKER);
    });

    it('starts anyway when MIGRATIONS_ALLOW_FAILURE=true', () => {
      const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: failingCli, MIGRATIONS_ALLOW_FAILURE: 'true' });
      expect(stdout).toContain('WARNING: migration step failed');
      expect(stdout).toContain(SERVER_MARKER);
    });

    it('lets the long form MIGRATE_FAILURE_POLICY win over MIGRATIONS_ALLOW_FAILURE', () => {
      const error = runEntrypointExpectingFailure({
        APP_DIST: dist,
        MIGRATE_BIN: failingCli,
        MIGRATE_FAILURE_POLICY: 'abort',
        MIGRATIONS_ALLOW_FAILURE: 'true',
      });
      expect(error.status).toBe(1);
      expect(error.stdout).not.toContain(SERVER_MARKER);
    });

    it('treats an unknown MIGRATIONS_ALLOW_FAILURE value as abort, and says so', () => {
      const error = runEntrypointExpectingFailure({
        APP_DIST: dist,
        MIGRATE_BIN: failingCli,
        MIGRATIONS_ALLOW_FAILURE: 'yes',
      });
      expect(error.stdout).toContain("unknown MIGRATIONS_ALLOW_FAILURE 'yes' (expected 'true') — using 'abort'");
      expect(error.stdout).not.toContain(SERVER_MARKER);
    });

    it('runs `migrate up` WITHOUT --strict, so a pruned migration file stays a warning', () => {
      const echoingCli = join(dir, 'migrate-echo');
      writeFileSync(echoingCli, '#!/bin/sh\necho "__MIGRATE_RAN__ $*"\nexit 0\n');
      chmodSync(echoingCli, 0o755);

      const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: echoingCli });
      expect(stdout).toContain('__MIGRATE_RAN__ up');
      expect(stdout).not.toContain('--strict');
      expect(stdout).toContain('[entrypoint] Migrations applied.');
      expect(stdout).toContain(SERVER_MARKER);
    });

    it('skips migrations when none are bundled', () => {
      rmSync(join(dist, 'migrations'), { force: true, recursive: true });
      const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
      expect(stdout).toContain('no migrations bundled — skipping migrations.');
      expect(stdout).toContain(SERVER_MARKER);
    });

    /**
     * @regression   12.13.1 — an image with bundled migrations but no migrate CLI skipped them and
     *   started, serving a schema without them behind a green health check.
     * @seen-failing Let the no-CLI branch start regardless in docker-entrypoint.sh — registered as
     *   mutation `entrypoint-missing-cli-starts` in tests/regression-mutations.json.
     */
    it('refuses to start by default when migrations are bundled but no migrate CLI is in the image', () => {
      const error = runEntrypointExpectingFailure({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
      expect(error.status).toBe(1);
      expect(error.stdout).toContain('migrations are bundled');
      expect(error.stdout).toContain('the image holds no migrate CLI');
      expect(error.stdout).toContain('MIGRATIONS_ALLOW_FAILURE=true');
      expect(error.stdout).not.toContain(SERVER_MARKER);
    });

    it('starts without the bundled migrations when no CLI is in the image and MIGRATIONS_ALLOW_FAILURE=true', () => {
      const stdout = runEntrypoint({
        APP_DIST: dist,
        MIGRATE_BIN: '/nonexistent/migrate',
        MIGRATIONS_ALLOW_FAILURE: 'true',
      });
      expect(stdout).toContain('WARNING: migrations are bundled, but the image holds no migrate CLI');
      expect(stdout).toContain(SERVER_MARKER);
    });

    it('falls back to the vendored dist/bin/migrate.js when no npm CLI exists', () => {
      mkdirSync(join(dist, 'bin'), { recursive: true });
      writeFileSync(
        join(dist, 'bin', 'migrate.js'),
        'console.log("__VENDOR_MIGRATE_RAN__", process.argv.slice(2).join(" "));\n',
      );

      const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
      expect(stdout).toContain('__VENDOR_MIGRATE_RAN__ up');
      expect(stdout).toContain('[entrypoint] Migrations applied.');
      expect(stdout).toContain(SERVER_MARKER);
    });

    describe('compiled core CLI (vendor mode without the dist/bin shim)', () => {
      const coreCli = (root: string, ...prefix: string[]) =>
        join(root, ...prefix, 'core', 'modules', 'migrate', 'cli');

      /**
       * @regression   12.13.1 — the core CLI starts itself only behind a CommonJS `require.main ===
       *   module` guard, so a compiled ES module run as `node <file>` exits 0 without migrating and the
       *   entrypoint would report "Migrations applied.".
       * @seen-failing Run the core CLI as `node "$CORE_MIGRATE"` in docker-entrypoint.sh — registered as
       *   mutation `entrypoint-core-cli-run-directly` in tests/regression-mutations.json.
       */
      it('runs an ES-module core CLI that would NOT start itself as `node <file>`', () => {
        writeFileSync(join(dist, 'package.json'), '{ "type": "module" }\n');
        mkdirSync(coreCli(dist, 'src'), { recursive: true });
        const cliFile = join(coreCli(dist, 'src'), 'migrate-cli.js');
        writeFileSync(
          cliFile,
          [
            'const runCli = async () => { console.log("__CORE_MIGRATE_RAN__", process.argv.slice(2).join(" ")); };',
            "if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) { void runCli(); }",
            'export { runCli };',
            '',
          ].join('\n'),
        );
        // The trap this guards against: started directly, the stub runs nothing.
        expect(execFileSync('node', [cliFile, 'up'], { encoding: 'utf-8' })).not.toContain('__CORE_MIGRATE_RAN__');

        const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
        expect(stdout).toContain('__CORE_MIGRATE_RAN__ up');
        expect(stdout).toContain(`--store ${join(dist, 'migrations-utils', 'migrate.js')}`);
        expect(stdout).toContain(`--migrations-dir ${join(dist, 'migrations')}`);
        expect(stdout).toContain('[entrypoint] Migrations applied.');
        expect(stdout).toContain(SERVER_MARKER);
      });

      it('runs a CommonJS core CLI of a flattened build (dist/core/…) once, through main() when it has no runCli', () => {
        mkdirSync(coreCli(dist), { recursive: true });
        writeFileSync(
          join(coreCli(dist), 'migrate-cli.js'),
          [
            'const main = async () => { console.log("__CORE_MIGRATE_RAN__", process.argv.slice(2).join(" ")); };',
            'if (require.main === module) { void main(); }',
            'module.exports = { main };',
            '',
          ].join('\n'),
        );

        const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
        expect(stdout.split('__CORE_MIGRATE_RAN__ up').length - 1).toBe(1);
        expect(stdout).toContain('[entrypoint] Migrations applied.');
        expect(stdout).toContain(SERVER_MARKER);
      });

      it('refuses to start when the core CLI fails, so its exit status is not lost', () => {
        mkdirSync(coreCli(dist, 'src'), { recursive: true });
        writeFileSync(
          join(coreCli(dist, 'src'), 'migrate-cli.js'),
          'module.exports = { runCli: async () => { throw new Error("__CORE_MIGRATE_FAILED__"); } };\n',
        );

        const error = runEntrypointExpectingFailure({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
        expect(error.status).toBe(1);
        expect(error.stdout).toContain('refusing to start against a possibly half-applied schema');
        expect(error.stdout).not.toContain(SERVER_MARKER);
      });

      it('prefers the dist/bin shim over the core CLI when both are present', () => {
        mkdirSync(join(dist, 'bin'), { recursive: true });
        writeFileSync(join(dist, 'bin', 'migrate.js'), 'console.log("__VENDOR_MIGRATE_RAN__");\n');
        mkdirSync(coreCli(dist, 'src'), { recursive: true });
        writeFileSync(
          join(coreCli(dist, 'src'), 'migrate-cli.js'),
          'module.exports = { runCli: async () => { console.log("__CORE_MIGRATE_RAN__"); } };\n',
        );

        const stdout = runEntrypoint({ APP_DIST: dist, MIGRATE_BIN: '/nonexistent/migrate' });
        expect(stdout).toContain('__VENDOR_MIGRATE_RAN__');
        expect(stdout).not.toContain('__CORE_MIGRATE_RAN__');
      });
    });
  },
);
