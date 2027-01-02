# Package Management Rules

This document defines the rules for managing dependencies in package.json.

## Package Manager: pnpm

This project uses **pnpm** for development. The `packageManager` field in `package.json` pins the exact version and is the single source of truth — pnpm itself follows it (`managePackageManagerVersions`, on by default since pnpm 10), so no Corepack is involved. See [The pnpm pin contract](#the-pnpm-pin-contract-packagemanager-as-single-source-of-truth).

```bash
# Install dependencies
pnpm install

# Add a new package (fixed version)
pnpm add express@4.18.2

# Add a dev dependency
pnpm add -D typescript@5.3.3

# Remove a package
pnpm remove package-name
```

## Fixed Versions Only

**All package versions in package.json MUST be exact (fixed) versions.**

### Rules

| Allowed | Not Allowed |
|---------|-------------|
| `"express": "4.18.2"` | `"express": "^4.18.2"` |
| `"typescript": "5.3.3"` | `"typescript": "~5.3.3"` |
| `"lodash": "4.17.21"` | `"lodash": ">=4.0.0"` |
| | `"lodash": "4.x"` |
| | `"lodash": "*"` |

### Why Fixed Versions?

1. **Reproducibility**: Every installation produces identical `node_modules`
2. **Stability**: No surprise breaking changes from automatic minor/patch updates
3. **Security Control**: Updates are intentional and reviewed, not automatic
4. **Debugging**: Easier to identify which version introduced issues
5. **Framework Responsibility**: As a framework, we must ensure consuming projects get predictable behavior

### When Adding New Packages

```bash
# CORRECT: Install with exact version
pnpm add express@4.18.2

# Then verify package.json has exact version (no ^ or ~)
```

If pnpm adds `^` automatically, manually remove it from package.json.

### When Updating Packages

```bash
# Use pnpm update or manually update
pnpm update package-name

# Or manually edit package.json with exact version
```

Always:
1. Update to exact version
2. Run `pnpm install`
3. Run `pnpm test`
4. Verify no regressions

### Checking for Version Ranges

To find packages with version ranges:

```bash
# Find all dependencies with ^ or ~
grep -E '"\^|"~' package.json
```

### Common Mistakes

| Mistake | Fix |
|---------|-----|
| pnpm adds `^` by default | Remove `^` after install |
| Copying from other projects | Verify versions are fixed |
| Using `pnpm add package` without version | Specify exact version: `pnpm add package@1.2.3` |

## devDependencies

The same rules apply to devDependencies. All versions must be fixed.

## peerDependencies

peerDependencies may use ranges when necessary for compatibility with consuming projects, but this should be minimized.

## Lock File

The `pnpm-lock.yaml` file must always be committed. It provides additional reproducibility even if someone accidentally introduces a version range.

## Package Manager: pnpm 11

This repo is pinned to **pnpm 11** via the `packageManager` field — see [The pnpm pin contract](#the-pnpm-pin-contract-packagemanager-as-single-source-of-truth) for how CI and Docker consume it without corepack.

pnpm 11 **no longer reads the `pnpm` field in `package.json`**, and `.npmrc` is auth/registry only. All pnpm-specific settings live in **`pnpm-workspace.yaml`**:

- `overrides:` — the security overrides (see below)
- `allowBuilds:` — a **map** of `pkg: true|false` classifying every package that has an install script (canonical v11 form; replaces `onlyBuiltDependencies`). Native builds we need are `true` (`bcrypt`, `@swc/core`, …); telemetry like `@scarf/scarf` is `false`. **Every build-script package must be classified**, or `pnpm install` exits non-zero with `ERR_PNPM_IGNORED_BUILDS` and appends a broken stub.
- `nodeLinker`, `autoInstallPeers`, `strictPeerDependencies`, `peerDependencyRules` — moved here from `.npmrc` (camelCase).

`pnpm audit`: pnpm 10.x is broken (npm retired the legacy audit endpoint → HTTP 410); pnpm 11 uses the working bulk-advisory endpoint. `scripts/check.mjs` degrades the retired-endpoint failure to a non-blocking warning as a safety net, so `check` stays green + honest even if a future endpoint change lands.

## The pnpm pin contract: `packageManager` as single source of truth

**Rule: the pnpm version is pinned in exactly one place — `package.json#packageManager`. Nothing may hardcode it, and nothing may rely on corepack.**

```jsonc
{
  "packageManager": "pnpm@11.13.1+sha512.b2fc7683…",  // THE pin: exact, with integrity hash
  "engines": { "node": ">= 22", "pnpm": "^11.0.0" }   // soft major gate — NOT a pin
}
```

**Corepack is not part of this contract.** It used to be the thing that read `packageManager`, but **Node >= 25 no longer ships it** — a build stage running `corepack enable` on such an image dies with `corepack: not found`. Nothing here needs it: pnpm follows the field itself (`managePackageManagerVersions`, on by default since pnpm 10), and `pnpm/action-setup` reads it directly.

### How each consumer gets the pinned pnpm

| Consumer | Mechanism |
|----------|-----------|
| Local dev | pnpm self-switches to the pinned version (`managePackageManagerVersions`) |
| GitHub Actions | `pnpm/action-setup` (every external action runs at a commit, `tests/unit/workflow-actions-pinned.spec.ts`), pinned to a commit, with **no** `version:` input — it reads `packageManager` |
| Docker / other CI | the derive-line (below), once per pnpm-running stage |

### The derive-line

```dockerfile
# Provision the exact pnpm declared in package.json (single source of truth).
# No corepack: Node >= 25 no longer ships it. The +sha512 suffix is stripped;
# npm enforces registry integrity for the tarball itself.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
```

`.split('+')[0]` reduces `pnpm@11.13.1+sha512.…` to the plain spec `npm install -g` accepts. Dropping the hash does not weaken integrity — npm verifies the tarball against the registry's own metadata.

Two ordering rules, both enforced by the contract test:

1. It must run **after** the `COPY` that puts `package.json` in the WORKDIR — it reads that file.
2. It must be repeated in **every** stage that runs `pnpm`. A global install in `deps` does not survive into `builder`; stages inherit only what is explicitly `COPY --from=`'d.

### Rules

| Rule | Why |
|------|-----|
| `packageManager` is exact (`x.y.z+sha512.<hash>`), never a range | Same fixed-version rule as dependencies; corepack rejects ranges outright |
| `engines.pnpm` tracks the pin's major (`^<major>.0.0`) | A soft gate that warns pnpm 10 users. It is not a pin and cannot tell CI what to install. Note it is deliberately looser than what the check chains rely on: `pnpm peers check` is a pnpm 11 subcommand, and `^11.0.0` does not guarantee the minor that introduced it. The real guarantee is `packageManager`, which is exact — this range is not the place to encode a floor |
| Never declare `devEngines.packageManager` | npm/npx abort with `EBADDEVENGINES`; corepack rejects ranges inside it |
| Never pass `version:` to `pnpm/action-setup` | Two sources drift; the action hard-errors on a mismatch |
| Never `RUN corepack …` | Absent on Node >= 25 |
| Never `npm install -g pnpm@<literal>` | That is a second pin — derive it instead |
| Monorepo: pin at the **workspace root** | The derive-line reads `/app/package.json`, which in monorepo mode (`API_DIR=projects/api`) is the root manifest. Missing there → `TypeError: Cannot read properties of undefined (reading 'split')` |

### Enforcement

`tests/unit/pnpm-pin-contract.spec.ts` asserts every rule above structurally (unit suite, no network), so a re-introduced `with: version: 11` or a stray `corepack enable` fails the build rather than drifting silently. A twelfth test proves the chain functionally — derive the spec, `npm install -g` it into a throwaway prefix, assert the binary reports the pinned version. It needs network + ~10 MB and is gated to `CI` / `PIN_PROVISION_TEST=1`.

**When bumping pnpm:** run `pnpm self-update` (writes the field with a fresh hash), align `engines.pnpm` if the major moved, and commit `package.json` + `pnpm-lock.yaml` together. Nothing else needs touching — that is the point.

## Overrides

Package overrides live in the `overrides:` section of **`pnpm-workspace.yaml`** (they moved out of `package.json`'s `pnpm.overrides` in the pnpm 11 upgrade). They force transitive dependencies to a security-patched version.

**Keep the set minimal.** On the pnpm 11 upgrade the list was pruned from 36 to the 9 then still
load-bearing (it has since grown back to as many as 20, mostly as new advisories landed). On
2026-10-24 (nest-server 12.0.0) two fresh resolves showed that 16 of the remaining 18 changed nothing,
and they were removed, leaving `@graphql-tools/utils` and `multer`, both on an upstream EXACT pin with
an open advisory. Those two left on 2026-10-29 (nest-server 12.1.0), once `@nestjs/graphql` 14.1.0 and
`@nestjs/platform-express` 12.3.2 moved their pins past the fixes: the set was empty (`overrides: {}`,
written explicitly so `check:overrides` reads it as a decision) from 12.1.0 to 12.9.3. From 12.9.4 to 12.11.3 it held
`ws`: GHSA-37g9-w4hg-h9qr (high, pre-auth memory-exhaustion DoS, patched 8.23.0) covered the 8.22.1 that
`@nestjs/graphql` 14.2.1 exact-pinned, and the GraphQL WebSocket server ran on that copy. The advisory was published
by the ws maintainers on 2026-11-12 and was not yet in GitHub's global database when the entry was added, so
`pnpm audit` did not report it — read the advisories of a package's own repository when a release announces a
security fix. It left in 12.12.0, once `@nestjs/graphql` 14.2.2 pinned ws 8.23.0 itself (two fresh resolves with and
without the entry: identical package set, one `ws@8.23.0`). `check:overrides` could not report it as UNUSED: every
edge resolved to the override's target either way, so only the with/without resolve shows such an entry is inert. From 12.10.0 to 12.10.1 a second entry, `minimatch` 11 -> 11.0.9: `@nestjs/cli` 12.0.13 exact-pins 11.0.5, covered by three moderate advisories (dev tooling only; the target is the newest 11.x, because an older one held every other `^11` consumer back). It left in 12.11.0, once `@nestjs/cli` 12.0.15 pinned 11.0.9 itself. From 12.10.0 to 12.19.4 the set held `i18next` 26 -> 26.4.4 (its only entry in 12.12.x and 12.13.x): `@compodoc/compodoc` 2.0.0 exact-pins 26.3.3, covered by two advisories (dev tooling only); GHSA-6jcc is in GitHub's global database since 2026-11-23, GHSA-5jr9 was still repository-only at 12.12.0. From 12.12.2 the target was 26.7.2, the newest 26.x, as in nest-server-starter: the oldest-that-clears target held a generated project that hoists the starter's file and asks `^26` three minors back. Since 12.14.0 a second entry, `minimatch` 11 -> 11.0.10: GHSA-3924-r96c-gp9w (low, 11.0.6 to 11.0.9) reached GitHub's global database on 2026-12-04, and `@nestjs/cli` 12.0.15 as well as `@ts-morph/common` (production path via ts-morph) resolve 11.0.9; target 11.0.10, the newest 11.0.x, as in nest-server-starter. Since 12.15.4 the target was 11.0.11: GHSA-2mvf-44v5-7m6v (low, 11.0.6 to 11.0.10, a residual of GHSA-3924) covers 11.0.10, and GHSA-49wm-jrhm-7jr8 (low, 11.0.3 to 11.0.11) still covered 11.0.11 until 11.0.12 cleared `minimumReleaseAge`; from 12.15.5 the target was 11.0.12, which clears both. Both were repository advisories only when the target moved. Since 12.17.2 the target is 11.0.13, key with it, with no new advisory: the old key matched the `^11` ranges of `@ts-morph/common` and `glob` and held them one release back, the downgrade-lock shape. A fresh resolve without the entry still brings back the 11.0.9 that `@nestjs/cli` 12.0.15 exact-pins, together with GHSA-3924 (verified 2026-12-14). Since 12.20.0 the target is 11.0.21, key with it: GHSA-x3pc-7mcg-p4r2 (medium, 11.0.8 to 11.0.13, patched 11.0.14; a repository advisory only on 2026-12-23) covers 11.0.13, and 11.0.21 is the newest 11.0.x past `minimumReleaseAge`. Three fresh resolves on 2026-12-23: a single 11.0.21 with the entry, 11.0.13 next to 11.0.21 with the old one, 11.0.9 and GHSA-3924 back without any. Since 12.23.0 the target is 11.0.23, key with it: GHSA-69rp-mmxg-f33g (medium, <= 11.0.22) covers 11.0.22; 11.0.25, which also clears GHSA-p9q2-3w37-w9wr, was younger than `minimumReleaseAge`. Since 12.24.1 the target was 11.0.27, key with it, which clears that one too. Since 12.24.9 it was 11.0.28, key with it. In 12.25.0 it was 11.0.30. Since 12.25.1 it was 11.0.31, key with it, which clears GHSA-j45f-28x4-x885 (low, 11.0.0 to 11.0.30). Since 12.25.3 it is 11.0.33, key with it, which clears GHSA-58cg-cf7x-xrp8 (medium, 11.0.0 to 11.0.31). Six fresh resolves on 2026-12-30 (all entries, none, each one missing, the old minimatch key) confirmed all three entries: without its entry `ws@8.23.1`, `graphql-tag@2.12.7` or `minimatch@11.0.10` comes back, and `@nestjs/graphql` 14.3.2 pins the same two versions as 14.3.0. In 12.21.0 the target was 11.0.22, with no new advisory: three fresh resolves on 2026-12-24 gave a single 11.0.22 with the entry, 11.0.21 next to 11.0.22 with the old one, and the 11.0.10 that `@nestjs/cli` 12.1.0 exact-pins back without any; the same resolves brought `ws@8.23.1` and `graphql-tag@2.12.7` back, so all three entries stay. From 12.15.5 to 12.19.4 a third entry, `css-what` `<8.1.0` -> 8.1.0: three moderate advisories (GHSA-4x64, GHSA-2xp8, GHSA-9j36, in GitHub's global database since 2026-12-10) cover every css-what below 8.1.0, reached only through `@compodoc/compodoc` 2.0.0 > cheerio, which asks `^6.1.0`. No 6.x fix exists, so the target crosses a major — the one case the "stay within the major" rule below allows: the only consumer was verified with it (`compodoc -p tsconfig.json` builds the documentation; 8.1.0 is ESM-only, loaded from CommonJS by Node >= 20.19). A suppression (`unusableFixConsumers`) would have been untrue: the consumer CAN use the fix. Since 12.15.5 `ws` is back as a fourth entry, `'ws@>=8.0.0 <8.23.2': '8.23.2'`: GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr (high, pre-auth memory exhaustion and a process crash through crafted frames; repository advisories only on 2026-12-11) cover the 8.23.0 that `@nestjs/graphql` 14.2.2 exact-pins, and the GraphQL WebSocket server runs on that copy. Two fresh resolves without and with the entry: `ws@8.23.0` next to the declared 8.23.2, then a single `ws@8.23.2`. It leaves once `@nestjs/graphql` pins 8.23.2 or newer. Since 12.19.3 the entry is `'ws@>=8.0.0 <8.23.3': '8.23.3'`, key and target moved with the declared `ws` 8.23.3 (a bug-fix release, no new advisory): three fresh resolves on 2026-12-17 gave a single `ws@8.23.3` with it, `8.23.2` next to `8.23.3` with the old entry, and `8.23.0` next to `8.23.3` without any. Since 12.20.0 the entry is `'ws@>=8.0.0 <8.23.4': '8.23.4'`, with the declared `ws` 8.23.4: GHSA-25qv-j4h4-x525 and GHSA-8862-65x6-997w (high, a blocked event loop through crafted frames and decompression past the payload limit; repository advisories only on 2026-12-23) cover 8.23.3. `@nestjs/graphql` 14.3.0 (2026-12-22) exact-pins 8.23.1, so the entry outlives that bump. Three fresh resolves on 2026-12-23: a single `ws@8.23.4` with it, `8.23.3` next to `8.23.4` with the old entry, `8.23.0` next to `8.23.4` without any. Re-verified in 12.20.1 with `@nestjs/graphql` 14.3.0 and `@nestjs/cli` 12.1.0 declared: without its entry each vulnerable exact pin comes back (`ws@8.23.1`, `graphql-tag@2.12.7`, `minimatch@11.0.10`), so all three stay. Since 12.16.0 a fifth entry, `'graphql-tag@>=2.0.0 <2.13.0': '2.13.0'`: GHSA-j5fj-rhc3-x72w (medium, cache-key collisions in `gql`; a repository advisory only on 2026-12-11, so `pnpm audit` does not report it) covers the 2.12.7 that `@nestjs/graphql` 14.2.2 exact-pins, and 2.13.0 is the only fixed 2.x release. Two fresh resolves without and with the entry differ in graphql-tag alone (2.12.7, then 2.13.0). It leaves once `@nestjs/graphql` pins 2.13.0 or newer. `@compodoc/compodoc` left in 12.20.0 (owner decision 2026-12-23: only the local `pnpm run docs` used it, no CI ran it, its output was published nowhere; SpectaQL and Swagger stay), and the `i18next` and `css-what` entries left with it, together with `peerDependencyRules.ignoreMissing` for vis-network's peers. Six domutils advisories (two high, in GitHub's global database since 2026-12-22) and GHSA-wp8c-jm64-5g84 (parse5, high) had reached the same chain the day before; the 12.20.0 maintenance first lifted them with cross-major overrides for parse5, domutils and dom-serializer plus a one-line `patchedDependencies` patch for domutils (4.0.0 dropped the `isTag` re-export css-select 5 and cheerio-select 2 call), and that growing load was what decided it. All of it left before the release. A fresh resolve without compodoc (2026-12-23) contains none of these packages; `pnpm audit` and `pnpm peers check` are clean. A dev tool that needs a stack of cross-major overrides and patches for a script no pipeline runs goes, rather than being patched. An override is only necessary if removing it lets the package resolve
back INTO its vulnerable range (verify with a with/without lockfile diff; `pnpm audit` is the arbiter).
"Cheap insurance against a parent re-pinning downwards" is not a reason to keep one: `pnpm audit` and
`check:overrides` run on every `check` and report such a regression the day it happens. Each surviving entry carries its CVE rationale as a comment. Remove an entry once its parent dependency ships a fixed version.

**The one exception is a peer conflict nobody downstream can fix.** `'@nestjs/cli>webpack'`
(2026-10-20 until the move to @nestjs/cli 12 in nest-server 12.0.0, where webpack became an optional
peer) carried no advisory: @nestjs/cli 11 exact-pinned a webpack that a newer transitive
`schema-utils` refused as a peer, so every fresh resolve failed `pnpm peers check`. Such an entry
is parent-scoped (`parent>child`), so only the stale pin moves, and it states the release that
lets it go. For such an entry `pnpm peers check` is the arbiter, not `pnpm audit`.

### Rule: Override Targets MUST Be Fixed Versions

The **target** of an override (the value on the right-hand side) MUST be a fixed version — the **same exact-versioning rule that applies to direct dependencies applies here**. Never use range selectors (`>=`, `^`, `~`, `*`) as override targets.

| Allowed | Not Allowed | Reason |
|---------|-------------|--------|
| `"lodash": "4.17.23"` | `"lodash": ">=4.17.23"` | `>=` is unbounded — pnpm installs the latest, possibly crossing a major version |
| `"vite": "7.3.2"` | `"vite": ">=7.3.2"` | Would allow `vite@8.x.y` to be installed |
| `"@apollo/server": "5.5.0"` | `"@apollo/server": "^5.5.0"` | Defeats the purpose of an override |

### Key Selector Forms

The **key** (left-hand side) of an override entry selects which installed versions the override applies to. Both forms are valid:

```yaml
# pnpm-workspace.yaml
overrides:
  # Form 1: Replace ALL versions of a package with a fixed one
  'lodash': '4.17.23'
  # Form 2: Replace only vulnerable versions with a fixed patched one
  'minimatch@<3.1.4': '3.1.4'
  'path-to-regexp@>=8.0.0 <8.4.0': '8.4.2'
```

Form 2 is preferred for security-driven overrides because it leaves non-vulnerable versions untouched, which reduces the blast radius of the override.

### Never Use Unbounded Range Targets

**Incident (TurboOps, April 2026):** A security audit added the override `"vite@>=7.0.0 <=7.3.1": ">=7.3.2"` intending to force `vite` onto the 7.3.2 patched version. Because the target `">=7.3.2"` is unbounded on the upper end, pnpm resolved it to the latest matching version — `vite@8.0.8` — silently performing a major version upgrade. This cascaded into broken peer dependencies in `@nuxt/test-utils`, `better-auth` (drizzle-orm peer dropped), and vitest, and caused 13 e2e test regressions in the `server` module.

The fix was to change every override target to a fixed version:

```json
// WRONG — unbounded, allows major jumps
"vite@>=7.0.0 <=7.3.1": ">=7.3.2"
"drizzle-orm@<0.45.2": ">=0.45.2"
"@apollo/server@<5.5.0": ">=5.5.0"

// RIGHT — fixed target, no surprise upgrades
"vite": "7.3.2"
"drizzle-orm": "0.45.2"
"@apollo/server": "5.5.0"
```

### Overrides AGE, and a stale one is a lock rather than a no-op

**Rule: when a new advisory raises the patch line for a package you already override, RAISE the
existing entry. Never add a second one beside it.**

Both failure modes below were hit on the same day, in this repo and in `nest-server-starter`, and
neither is what the "unbounded target" warning above describes. An override is not a fact you record
once; it is a claim about a moving patch line.

**Mode 1 — the floor is overtaken.** The entry keeps doing exactly what it was written to do, and
that becomes the problem:

```yaml
# Written in August for two advisories patched >= 3.1.4
'fast-uri@>=3.0.0 <3.1.5': '3.1.5'
```

Four newer advisories then land, patched `>= 3.1.6`. The entry now **pins** every matching path at
3.1.5 — below the new line. Adding a second, higher entry does not help: the narrower key claims
its paths first, and the tree ends up carrying *both* versions while `audit` still reports the
vulnerability. It looks addressed in the file and is not.

**Mode 2 — the target itself becomes vulnerable.** Worse, because nothing about the entry looks
wrong:

```yaml
# Target was clean when written; a later advisory covers >=6.14.2 <=6.15.3
'qs@>=6.11.1 <=6.15.1': '6.15.3'
```

The override is now actively pinning the tree to a vulnerable version, and the narrow key hides it
from a casual read.

**How to spot both — and the check that does NOT work.** "The same package appears twice under
`overrides:`" is the obvious heuristic and it is wrong: several packages legitimately need one entry
per major, because different majors coexist in the tree. This repo carried three `brace-expansion`
entries (1.x, 2.x, 5.x) and two for `js-yaml` (4.x, 5.x) until 12.0.0, all correct. Flagging those
trains the reader to ignore the check.

The reliable tells are narrower:

1. **`pnpm audit` reports a package you already override.** That is never "transitive, pre-existing,
   not our problem" — it means the entry itself is the cause, in one of the two modes above.
2. **Two entries for the same package within ONE major**, one of them floored below the other's
   target. That is the stale-versus-new collision; the narrower key wins and the higher entry is
   decoration.
3. **The lockfile resolves two versions of the package inside one major.** Beware `@types/x`, which
   looks like a second resolution of `x` and is not.

**This is automated now — `pnpm run check:overrides`.** The guard (`scripts/check-overrides.mjs`)
cross-references every `overrides:` entry against a live `pnpm audit` report and reports four
classes: **TOO LOW** (the override resolves and still delivers a version the advisory covers — modes
1 and 2 above), **NOT MATCHING** (the selector no longer reaches the path it was written for), plus
**NO FIX** and **UNUSED** as warnings. UNUSED means the entry changes nothing in the resolved tree:
its package left the lockfile, the parent of a `parent>pkg` key did (since 12.3.1 — before, the
package alone was looked up, so `archiver-utils>glob@<14.0.2` outlived archiver-utils while glob
stayed through other parents), or no edge resolves to its fixed target any more, i.e. the selector
matches nothing. It runs inside `check`, `check:fix`, `check:naf` and
`check:raw`, and in CI on both `build.yml` and `publish.yml`. The three tells above are still how you
*read* a report by hand; the guard is what makes sure somebody does. `--audit-file` and
`--advisory-file` make a run reproducible offline, and CI passes `--audit-file` so the
cannot-obtain-a-report skip (correct on a laptop, a silent pass on a runner) is unreachable there.

**The fix in both cases is one entry, floored below the current patch line, targeting a version at
or above it:**

```yaml
'fast-uri@<3.1.6': '3.1.6'
'qs@<6.16.0': '6.16.0'
```

**Two constraints on the target, both learned the hard way:**

1. **Stay within the major.** A newer major usually exists; crossing one to fix a *transitive*
   advisory is the shape that broke a project in April 2026 (see the incident above).
2. **The newest patch may be refused.** This repo enforces a `minimumReleaseAge` supply-chain
   policy, and a version published inside that window fails the install with
   `ERR_PNPM_NO_MATURE_MATCHING_VERSION`. Take the oldest version that clears every advisory — which
   is the right instinct regardless of the policy.

### Suppressions age the same way, and worse

`auditConfig.ignoreGhsas` in `pnpm-workspace.yaml` suppresses an advisory outright. It is the other
half of the problem above, and the blinder half.

An override at least stays visible: `pnpm audit` keeps reporting its package, so a stale entry can be
caught by reading the report against the file. **A suppressed advisory is removed from
`pnpm audit --json` entirely** — `advisories` drops it and `muted` comes back empty. Once a GHSA is
listed there, no audit run ever mentions it again. If upstream ships a fix tomorrow, nothing says so.

That is not hypothetical either. `GHSA-mh99-v99m-4gvg` was suppressed on 2026-07-28 with a
justification that was correct in every detail: the newest 1.x was 1.1.16 and carried no length
guard, and the one remaining path could not be lifted. **1.1.17 — the backport the entry said did not
exist — was published on 2026-07-29, one day later.** The entry sat obsolete for five weeks, and
nothing in the repo could have said so.

**Rules for an entry here:**

1. **Name the advisory, the affected path, and why it cannot be fixed** — not just why it is
   tolerable.
2. **Record what you verified and when**, with a re-verification trigger ("re-check when @nestjs/cli
   drops fork-ts-checker-webpack-plugin"). A justification without a date cannot be audited later.
3. **Assume it will stop being true without telling you.** Ask, before adding it: *what will notice
   when this expires?* If the answer is "nothing", the entry is a liability regardless of how good
   today's reasoning is.
4. **Prefer an override.** A suppression is the last resort, for an advisory with no patched version
   anywhere. A drifted override is at least still visible.

`pnpm run check:overrides` re-checks every listed GHSA against the GitHub Advisory API and **fails**
on `FIX AVAILABLE` (a `first_patched_version` now exists) or on a withdrawn advisory that npm's audit
no longer lists (below). An unreachable API is reported as `UNVERIFIED` and tolerated locally — but
**fails under `CI`**, because a skip nobody reads is indistinguishable from a check that ran.

**A fix nobody named is still a fix.** GitHub leaves `first_patched_version` null on some advisories
after a release outside the vulnerable range shipped: GHSA-86w9-cpqp-85rv (node-forge) read
`<= 1.4.0` / null a day after 1.4.1 was published. Until 12.0.x the guard skipped such an advisory,
so its suppression passed every run. It now reads the package's packument from the registry pnpm
installs from and, per vulnerable copy in the lockfile, looks for a stable release above it that
lies outside **every** range the advisory lists. A deprecated release is held back, not ruled out: it
counts only when every such release is deprecated, because some packages deprecate all of them
(node-sass: 132 of 132 stable releases), and ruling them out reads a published fix as "no fix" for good.

| Finding | Verdict |
|---------|---------|
| every copy has such a release, past `minimumReleaseAge` | `FIX AVAILABLE`, naming it — `unusableFixConsumers` applies as for a named fix |
| one is published but younger than `minimumReleaseAge` | passes, printed as `pending` with the date the gate clears (pnpm would refuse it, so failing would order a `minimumReleaseAgeExclude` nobody decided on) |
| some copy has none | passes — the suppression is still justified |
| no version the lockfile resolves is in the range any more | `NOT IN TREE` — the entry hides nothing |
| registry or lockfile unreadable | `UNVERIFIED`, with the reason (fails under `CI`) |
| withdrawn advisory, npm's audit still lists it | passes, printed as `withdrawn … npm still lists it` — remove the entry once `pnpm audit` is clean without it |
| withdrawn advisory, npm's audit no longer lists it (or the lockfile resolves none of its packages) | `FIX AVAILABLE` (the advisory was WITHDRAWN) — remove the entry |
| withdrawn advisory, npm's audit endpoint unreachable | `UNVERIFIED`, with the reason (fails under `CI`) |

**A withdrawal reaches npm late (the last three rows).** GitHub withdrew GHSA-fc5q-39xc-vjpf
(picomatch `<= 4.0.7`) at 15:38:56 UTC on 2026-11-18, and npm's audit feed listed it until about
17:15 UTC. The guard failed a withdrawn advisory on sight, so for those 1.5 hours no pipeline could be
green: with the entry `check:overrides` failed, without it `pnpm audit` did. A withdrawn advisory now
counts as obsolete only once npm's audit no longer lists it for the versions the lockfile resolves.
The audit report cannot answer that, because a suppressed advisory is removed from it, so the guard
asks pnpm's own source: npm's bulk advisory endpoint on the registry pnpm installs from. Verified
2026-11-19:

```
POST <registry>/-/npm/v1/security/advisories/bulk
{ "picomatch": ["2.3.1", "4.0.7"] }
→ { "picomatch": [{ "id": 1115549, "url": "https://github.com/advisories/GHSA-3v7f-55p6-f55p", "vulnerable_versions": "<2.3.2", … }] }
```

npm filters by version itself and leaves out a package with no advisory. The guard matches the answer
by GHSA id (the `url` ends in it), never by package: in the example npm lists two OTHER picomatch
advisories, and "picomatch is listed" would keep a withdrawn one alive for good (mutation
`withdrawn-npm-listing-matches-package`; the other direction is `withdrawn-suppression-ignores-npm-listing`).

`--advisory-file` runs stay offline: they take packuments from `--packument-file` and never ask the
registry or npm's audit endpoint. A withdrawn entry there states the listing with `npmListed: true` /
`false`; an entry without it (or with a non-boolean) fails as obsolete, as before.

One consequence worth knowing before you reach for this mechanism: the guard fires when the advisory
has a patched version for **any** affected range. For most findings that is the honest outcome — a
fix exists, take it, and the case is an override problem rather than a suppression problem.

#### When the fix exists and the consumer cannot use it (`unusableFixConsumers`, since 11.42.5)

The exception is the case where "a fix exists" and "the fix is usable" come apart: a patched major
removed an export its consumer imports, or the consumer pins the vulnerable range itself. Then
`FIX AVAILABLE` is not advice but a dead end, and the only ways out used to be a permanently red
build or a guard switched off for that entry.

Measured case (a consuming Nuxt project, 2026-10-06): three `simple-git` advisories, one CRITICAL requiring `>=4.0.1`,
reachable only via `nuxt > @nuxt/devtools > simple-git`. simple-git 4 dropped the default export
devtools imports, so the override made `nuxt prepare` fail outright. The newest devtools in the 3.x
line still imports it that way, and devtools is a hard `dependencies` entry of `nuxt` — so it can be
neither raised nor dropped. No published 3.x carries the fix.

**Exhaust the ladder first** (raise the vulnerable package, raise the consumer, raise the framework,
patch the consumer — see the `running-check-script` skill for the full rungs and the conditions on
patching). Only then declare it, next to the `ignoreGhsas` entry:

```yaml
auditConfig:
  ignoreGhsas:
    - GHSA-x6jw-m9v5-85vh
  unusableFixConsumers:
    GHSA-x6jw-m9v5-85vh: '@nuxt/devtools@3.4.1 cannot use 4.0.1'
```

The value is the declaration's whole point: it records the consumer, the version it was assessed
against, **and** the patched versions that were rejected. Each of those can change without anybody
revisiting the entry, so `check:overrides` re-checks them on every run and fails with `RE-TEST` when
any has moved:

1. the declared consumer left the tree, or the assessed version is no longer in it;
2. the advisory now offers a patched version that was never assessed — the **backport** case, where
   a fix appears in a line the consumer *can* use while the rejected one stays unusable;
3. anything other than `consumer@assessedVersion` pulls an affected package, so "only this one
   consumer" no longer holds. The comparison is deliberately strict and includes the **version**: a
   second version of the same consumer is a path nobody assessed, and comparing by name alone let
   one ride along on the other's declaration, with the winner decided by lockfile order.

**"Pulls an affected package" means an affected VERSION (12.3.0).** Checks 3 and the idle check below
count an edge only when its resolved version lies in one of the advisory's `vulnerable_version_range`s.
A parent pulling the FIXED release is no consumer of the vulnerability. Until 12.3.0 every parent
counted, so lifting one subtree to the fixed major (glob 14.0.3 pulling minimatch 11.0.3 next to
consumers still on minimatch 10) failed a correct declaration for good. An edge whose version cannot be
read (`link:`, `file:`), or any edge of an advisory that lists no range, still counts: "I could not tell
which version it pulls" must not read as "it pulls the fixed one" (mutations
`unusable-fix-counts-fixed-edges`, `unusable-fix-skips-unreadable-edge`). An edge is matched by the package it
PULLS, not by its key: pnpm keys an npm alias by the alias (`mm-cjs: minimatch@5.1.9`, an importer's
`version: minimatch@5.1.9`), so a key match missed every consumer behind an alias and read an edge keyed
`minimatch` that pulls a fork as a minimatch edge (mutation `unusable-fix-matches-alias-by-key`).

**Several consumers (12.1.1+)** are joined with ` + `, each at its assessed version —
`'@nestjs/cli@12.0.11 + nodemon@3.1.14 cannot use 11.0.1'`. One vulnerable package often sits under
several dev tools at once, and before this a declaration could name only one, so such a finding had no
honest way in. Every listed consumer gets checks 1 and 3, and one more: a listed consumer that no
longer pulls an affected package fails too (mutation `unusable-fix-accepts-idle-consumer`), because a
list is where a path that is gone would otherwise keep covering.

The third check reads **both halves** of the lockfile. `importers:` holds what the repository itself
declares (`.`, `projects/api`, `projects/app`), `snapshots:` the edges between third-party packages
— and the first is the likelier production path, because a direct dependency can simply be raised.
Reading only `snapshots:` hid exactly that case: in this repository `importers:` starts at line 28
and `snapshots:` at 5264, so everything the project says about itself sat 5000 lines above the scan
window, with `ignoreGhsas` keeping `pnpm audit` quiet about it too.

What counts as an edge, stated precisely: `dependencies`, `devDependencies` and
`optionalDependencies` do, the `peerDependencies` and `transitivePeerDependencies` *blocks* do not.
That is **not** the same as "peer edges are ignored" — in a pnpm v9 snapshot a RESOLVED peer is
written into `dependencies:` like any other edge (verified on `@nestjs/core`, whose peers
`@nestjs/common`, `reflect-metadata` and `rxjs` all appear there), so it is counted. The check
therefore over-counts rather than under-counts, which is the safe direction: an extra `RE-TEST` asks
for a second look at a suppression, where a missed edge would hide a consumer nobody assessed.

When a section cannot be found at all, or the advisory names no affected package, the run fails
rather than passes. "I could not check whether a second consumer exists" must not read like "there
is none".

An accepted residual is also printed on every **green** run, because it is the one kind that can
stop being true without anything in this repository changing. A suppression with **no** declaration
still fails on sight — this is a narrow, self-expiring exception, not a wider gate.

Pinned by `tests/unit/check-overrides.guard.spec.ts` and six registered mutations
(`unusable-fix-*` in `tests/regression-mutations.json`), one per way the justification can expire —
plus one for the opposite failure, a guard that rejects a declaration which is still true. That one
matters just as much: a check that cries wolf on correct entries is a check that gets switched off,
which is how the hole this feature closes came about in the first place.

**Current entry (since 2026-10-31, owner decision, DEV-3899).** `GHSA-g3hv-75wg-m249` (minimatch
`< 11.0.1`, moderate), fixed only in a new major released 2026-10-27 that its remaining consumers cannot
take yet — since nest-server 12.25.0 only `@swc/cli` 0.8.2, dev tooling on its newest release (re-verified
2026-12-30; `@nestjs/cli` 12.0.12 and glob 14 moved to minimatch 11, `@ts-morph/common` 0.29.1 on 2026-11-16,
nodemon 3.1.15 on 2026-12-28). The justification is in the comment above `ignoreGhsas`, the declaration in
`unusableFixConsumers`. `tests/unit/audit-suppression-scope.spec.ts` keeps every vulnerable minimatch (< 11)
out of the production tree. Until nest-server 12.10.1 it allowed one production path, `@ts-morph/common`
0.29.0 (the Permissions module's scanner), in its `prodVia` form; a fresh resolve then picked 0.29.1 and
`check:overrides` reported the stale declaration as RE-TEST. `GHSA-3g3m-2fjr-6pw4` (glob `<= 14.0.1`) was a
second entry until 2026-11-09 (nest-server 12.8.4), when rimraf 6.1.4 moved to glob 14.0.4 and no affected
glob remained.

**Second entry since 2026-12-02 (owner decision 2026-11-15, "as GHSA-g3hv").** `GHSA-c859-jr93-m5j4` (minimatch
`>= 7.4.0 <= 11.0.7`, moderate: `minimatch.escape()` output matches more or less than the literal), fixed only in
11.0.8, held below it by the same dev tool, which does not call `minimatch.escape()`. It waited for GitHub's global
advisory database (listed 2026-12-01): a suppression of a GHSA the database does not know is `UNVERIFIED` and fails
under `CI`. Its guard in `audit-suppression-scope.spec.ts` keeps minimatch up to 11.0.7 out of the production tree.

**Before that, no entry from 2026-10-24.** `GHSA-vfj7-8cjw-p6xm` (braces, via nodemon / npm-watch) was
listed from 2026-10-11 to 2026-10-24: a dev-tooling-only path of an advisory with no patched release
at all. GitHub withdrew the advisory on 2026-10-23, and `check:overrides` reported the entry as
obsolete on the next run — the guard doing exactly its job, since a withdrawal changes nothing in
this repository and `pnpm audit` simply stops mentioning it. The entry and its scope guard in
`tests/unit/audit-suppression-scope.spec.ts` left together; the history is in git (the comment
block above `ignoreGhsas` in `pnpm-workspace.yaml` before 12.0.0). **Before adding an entry, and before copying one into
nest-server-starter:** since lt CLI 1.42.0 the starter's `auditConfig` is hoisted as a union into
every generated project, so an entry there hides the advisory in every customer workspace —
including production paths this repository does not have.

**An entry whose package has left the declared range goes, even when the new version is no fix.**
`GHSA-ch52-4w7c-c8xp` (http-cache-semantics `<= 4.2.0`) was listed from 2026-10-03 to 2026-10-11.
4.3.0 leaves its max-stale code untouched and only escapes the range, because that range was written
as "up to the newest release" and never followed. On 4.3.0 the suppression hid nothing and would
have swallowed a range extension unseen; without it, an extension turns `pnpm audit` red, and that
is the moment to re-argue the case. Do not record such a lift as the advisory being fixed. Write
down that the version is merely outside the range.

### Safe Override Workflow

When adding an override to fix a vulnerability:

1. Identify the exact patched version from the advisory (e.g. `vite >= 7.3.2`)
2. Check the latest fixed version **within the same major** (e.g. `7.x.y`) via `pnpm view <pkg> versions`
3. Use that specific version as the override target: `"pkg@<7.3.2": "7.3.2"` (or just `"pkg": "7.3.2"`)
4. Run `pnpm install && pnpm run build && pnpm test` — verify nothing regresses
5. Run `pnpm audit` — verify the vulnerability is gone
6. Commit both `package.json` and `pnpm-lock.yaml`

### Document Why Each Override Exists

Override entries without context become unmaintainable over time. Add a brief comment-style key or keep a parallel `OVERRIDES.md` documenting for each entry: which CVE/advisory, which package pulls in the vulnerable version, and when the override can be removed. Example:

```json
// brace-expansion@1 — RegExp DoS (GHSA-v6h2-p8h4-qcjw), pulled in by @nestjs/cli>fork-ts-checker-webpack-plugin>minimatch
"brace-expansion@<1.1.13": "1.1.13"
```
