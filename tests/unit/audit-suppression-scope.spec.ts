import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guards the assumption that makes an audit suppression defensible.
 *
 * `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` takes a bare GHSA id — pnpm
 * offers no path, package or dev/prod scoping. So an entry added for a dev-only
 * finding silently keeps suppressing that advisory if it later appears on a
 * PRODUCTION path, and `pnpm audit` (a blocking gate in `.github/workflows/build.yml`)
 * would stay green. The written justification is the only thing holding it, and a
 * comment cannot fail a build.
 *
 * This spec turns that justification into an assertion: the moment a suppressed
 * advisory's package reaches the production tree, the build fails and the entry
 * has to be re-argued or removed.
 *
 * Reads the lockfile via `pnpm why` — no network, no install.
 */

const ROOT = join(__dirname, '../..');

/**
 * Packages whose advisories are currently suppressed, and the production reach each justification allows.
 *
 * GHSA-gcqx-w48m-w2h4 (deepmerge) had an entry here from 11.43.4 until 11.46.6: GitHub withdrew the advisory on
 * 2026-11-16, npm's audit stopped listing it, and entry and guard left together.
 *
 * Since 11.43.5 two entries, both with a fix only in a new major that no consumer can take yet
 * (`unusableFixConsumers` in `pnpm-workspace.yaml`, re-tested by `check:overrides`) — the same entries as 12.x:
 *
 * - GHSA-3g3m-2fjr-6pw4 (glob, via @nestjs/cli; rimraf until 11.46.7): dev tooling only — any glob in the
 *   production tree voids it.
 * - GHSA-qxr8-q827-836c (glob, via @nestjs/cli), since 11.46.8: the same consumer and the same argument as
 *   GHSA-3g3m-2fjr-6pw4, fixed only in glob 14.0.6.
 * - GHSA-c6wh-w8c3-cv3g (glob, via @nestjs/cli) had an entry here from 11.46.11 until 11.49.0: GitHub narrowed its
 *   range on 2026-12-21 to glob 14 below 14.0.6, which leaves the CLI's 13.0.6 out, so entry and guard left together.
 * - GHSA-g3hv-75wg-m249 (minimatch): reaches production through exactly ONE path, ts-morph's `@ts-morph/common`,
 *   which the Permissions module's scanner uses with globs the developer writes. The argument is "no request input
 *   reaches the matcher", and it holds only for that path, so any other production parent voids it (`prodVia`).
 *
 * GHSA-ch52-4w7c-c8xp (http-cache-semantics) had an entry here from 2026-10-03 until
 * 2026-10-11. It left with its suppression, when the lockfile moved to 4.3.0 — outside
 * the advisory's declared range, though NOT a fix (see `pnpm-workspace.yaml`). If that
 * range is ever extended and the suppression returns, its guard returns here with it.
 *
 * The entry that was here before (empty from 2026-09-03 until then) is worth keeping
 * in view — it shows what this spec does NOT cover.
 *
 * GHSA-mh99-v99m-4gvg (brace-expansion, unbounded expansion → OOM) was suppressed
 * on 2026-07-28 with a justification that was accurate in every detail: the newest
 * 1.x was 1.1.16 and carried no length guard, and the one remaining path
 * (@nestjs/cli > fork-ts-checker-webpack-plugin > minimatch@3 > brace-expansion@1)
 * could not be lifted, because minimatch@10 has no callable default export.
 *
 * 1.1.17 — the backport the entry said did not exist — was published on 2026-07-29.
 * ONE DAY later. The `brace-expansion@<1.1.18 -> 1.1.18` override has been resolving
 * that path to a patched version ever since, and `pnpm audit` is green with the
 * suppression removed. It sat here obsolete for five weeks.
 *
 * THE GAP THIS SPEC LEAVES: it asks "is the justification still in scope?" — is the
 * package still dev-only — and answers that well. It cannot ask "is the
 * justification still TRUE?", because upstream publishing a backport changes
 * nothing in this repo. Nothing here moves, so nothing here fails. A suppressed
 * advisory is also removed from `pnpm audit --json` entirely (`advisories` drops
 * it, `muted` comes back empty), so the audit cannot notice either.
 *
 * Closing that gap needs a check against the advisory upstream — a GHSA that gains
 * a `first_patched_version` or is withdrawn makes its suppression obsolete. That
 * belongs in a guard with network access, not in a unit test.
 *
 * THAT GUARD NOW EXISTS: `scripts/check-overrides.mjs` (`pnpm run check:overrides`)
 * re-checks every listed GHSA against the GitHub Advisory API and fails on FIX
 * AVAILABLE or a withdrawal. It runs inside `check` and in CI. So the two halves are
 * split on purpose and neither should grow the other's job: this spec answers "is the
 * justification still in SCOPE?" offline, the guard answers "is it still TRUE?" online.
 * An entry added below should still carry a date to re-verify by — the guard tells you
 * when upstream moves, not when your own reasoning stopped applying.
 */
const DEV_ONLY_SUPPRESSIONS: { ghsa: string; pkg: string; prodVia?: string; vulnerableInProd: RegExp }[] = [
  { ghsa: 'GHSA-3g3m-2fjr-6pw4', pkg: 'glob', vulnerableInProd: /glob@/ },
  { ghsa: 'GHSA-qxr8-q827-836c', pkg: 'glob', vulnerableInProd: /glob@/ },
  // Since 11.53.1, the same consumer and argument as GHSA-qxr8: only the glob 13.0.6 that @nestjs/cli 11.0.24 pins.
  { ghsa: 'GHSA-ph72-6qx5-m2gq', pkg: 'glob', vulnerableInProd: /glob@/ },
  { ghsa: 'GHSA-w4g8-mp59-hhc3', pkg: 'glob', vulnerableInProd: /glob@/ },
  { ghsa: 'GHSA-g3hv-75wg-m249', pkg: 'minimatch', prodVia: '@ts-morph/common', vulnerableInProd: /minimatch@/ },
  // GHSA-c859 (minimatch <= 11.0.7, since 2026-12-02): the same production path as GHSA-g3hv, nothing else.
  { ghsa: 'GHSA-c859-jr93-m5j4', pkg: 'minimatch', prodVia: '@ts-morph/common', vulnerableInProd: /minimatch@/ },
];

describe('audit suppressions stay within their justification', () => {
  const workspace = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');

  it('suppresses only the advisories this spec knows about', () => {
    // A new entry must come with a matching guard here, or it is unguarded by
    // definition — which is the failure mode this file exists to prevent.
    const listed = Array.from(workspace.matchAll(/^\s*-\s*(GHSA-[\w-]+)\s*$/gm)).map((m) => m[1]);
    expect(listed.sort()).toEqual(DEV_ONLY_SUPPRESSIONS.map((s) => s.ghsa).sort());
  });

  for (const { ghsa, pkg, prodVia, vulnerableInProd } of DEV_ONLY_SUPPRESSIONS) {
    it(`keeps ${pkg} (${ghsa}) ${prodVia ? `in production only under ${prodVia}` : 'out of the production dependency tree'}`, () => {
      // `--prod` walks `dependencies` only. If the vulnerable major shows up
      // here, the "dev tooling only, no consumer and no runtime reaches it"
      // argument behind the suppression no longer holds.
      // One command STRING with `shell: true`: on Windows pnpm is a .cmd shim, which Node refuses to
      // spawn directly since 20.12 (spawnSync pnpm ENOENT) — the same pattern as
      // scripts/check-overrides.mjs. `pkg` is a literal from the list above, so nothing to escape.
      const out = execFileSync(`pnpm why ${pkg} --prod`, {
        cwd: ROOT,
        encoding: 'utf8',
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      if (!prodVia) {
        expect(out).not.toMatch(vulnerableInProd);
        return;
      }
      // The direct parents are the first-level children under each `<pkg>@<version>` header.
      const parents = Array.from(out.matchAll(/^[└├]─[┬─] (\S+)/gm)).map((m) => m[1]);
      expect(parents.length, `expected a production path, got:\n${out}`).toBeGreaterThan(0);
      expect(
        parents.filter((parent) => !parent.startsWith(`${prodVia}@`)),
        `a production parent other than ${prodVia} voids the suppression:\n${out}`,
      ).toEqual([]);
    }, 60_000);
  }
});
