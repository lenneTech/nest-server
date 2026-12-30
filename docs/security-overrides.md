# Security Overrides — and why yours are not inherited

## The problem in one sentence

**pnpm `overrides:` apply only to the ROOT project of an install.** The overrides declared in
`@lenne.tech/nest-server`'s own `pnpm-workspace.yaml` therefore do **not** travel with the published
package. Your project resolves its own dependency tree with *your* overrides — which, by default,
are none.

A green `pnpm audit` inside the framework repo says nothing about your tree.

## What this concretely means for you

The framework pulls in four transitive packages that its `@nestjs/*` dependencies exact-pin, or
used to **exact-pin**, to a vulnerable version:

| Package | Advisory | Why it cannot resolve forward on its own |
|---------|----------|------------------------------------------|
| `ws` | [GHSA-96hv-2xvq-fx4p](https://github.com/advisories/GHSA-96hv-2xvq-fx4p) — high: memory-exhaustion DoS + uninitialized memory disclosure. Patched `>=8.21.0` | Older `@nestjs/graphql` releases declare `"ws": "8.20.1"` — an **exact pin**, not a caret. 13.4.5, the version this framework declares, pins `8.21.3` |
| `js-yaml` | [GHSA-pm4m-ph32-ghv5](https://github.com/advisories/GHSA-pm4m-ph32-ghv5) — high: exponential parsing time in flow collections (DoS), patched `>=5.2.2`; [GHSA-r3ph-w7gj-g6xm](https://github.com/advisories/GHSA-r3ph-w7gj-g6xm) — moderate: `maxTotalMergeKeys` does not bound CPU use for empty merge sources, covers `<=5.4.0`, patched `>=5.4.1` (published 2026-09-29) | `@nestjs/swagger` declares js-yaml as an **exact pin**, the same shape as the `ws` case: older releases `5.2.1`, 11.4.7 — the version this framework declares, and the newest 11.x — `5.3.0`. No swagger update reaches the fix, so **this entry is load-bearing again** |
| `@graphql-tools/utils` | [GHSA-7mx3-vvmw-hjmv](https://github.com/advisories/GHSA-7mx3-vvmw-hjmv) — high: prototype pollution in `mergeDeep`, which runs while the GraphQL schema is assembled. Covers `<=12.0.0`, patched `>=12.0.1` (added 2026-10-06) | `@nestjs/graphql` 13.4.5 — the version this framework declares, and the newest 13.x — declares `"@graphql-tools/utils": "12.0.0"`, an **exact pin**. Only `@nestjs/graphql` 14.x moves it, so **this entry is load-bearing**. `@apollo/server` reaches it too, through `@graphql-tools/schema` / `merge` — and in a lockfile that still holds schema 10.0.x (resolved before 2026-08-12), as **utils 11.x**: vulnerable too, with no 11.x fix, and outside the override key. Lift it with `pnpm update --depth Infinity @graphql-tools/schema @graphql-tools/merge`; the current releases request utils `^12.0.3`, which needs Node >=22.15 — the framework's own floor since 11.42.10, which is why the snippet below targets 12.0.3 |
| `multer` | [GHSA-wc9g-mqfw-jrwm](https://github.com/advisories/GHSA-wc9g-mqfw-jrwm), [GHSA-535w-7cp7-47q4](https://github.com/advisories/GHSA-535w-7cp7-47q4), [GHSA-qfvm-cv95-jqjf](https://github.com/advisories/GHSA-qfvm-cv95-jqjf) — high: DoS via crafted multipart input; [GHSA-qvfw-j98x-7q72](https://github.com/advisories/GHSA-qvfw-j98x-7q72) — low: file size limit bypass. Patched `>=2.3.0`. [GHSA-q7qp-rjg7-q26m](https://github.com/advisories/GHSA-q7qp-rjg7-q26m) — high: DoS via a pending asynchronous `fileFilter` after request teardown, covers 2.4.0, patched `>=2.5.0` (published 2026-10-23) | `@nestjs/platform-express` up to 11.2.5 declares `"multer": "2.2.0"` — an **exact pin**. A direct `multer` dependency does not move it: you get both copies, and FileInterceptor uses the vulnerable one. 11.2.6 to 11.2.8, the newest 11.x, pin `2.4.0`, which GHSA-q7qp-rjg7-q26m covers. No 11.x update reaches the fix, so **this entry is load-bearing again since 11.43.4** |

**Status since 11.49.0** (verified 2026-12-23): **raise both `ws` entries again, key and target together.**
[GHSA-25qv-j4h4-x525](https://github.com/websockets/ws/security/advisories/GHSA-25qv-j4h4-x525) — high: crafted frames
block the event loop — and
[GHSA-8862-65x6-997w](https://github.com/websockets/ws/security/advisories/GHSA-8862-65x6-997w) — high: decompression
goes on after the payload limit was exceeded — cover `>=8.0.0 <8.23.4` and `>=7.0.0 <7.5.16`, patched in 8.23.4 and
7.5.16 (published 2026-12-18). Both are reachable before authentication through the WebSocket upgrade, and both are ws's
repository advisories, so `pnpm audit` does not report them. `@nestjs/graphql` 13.4.5 still exact-pins `8.21.3`;
nest-server declares `ws` 8.23.4 since 11.49.0. Use the two entries from "The fix"; `pnpm why ws` must then show exactly
one `ws@8.23.4` and one `ws@7.5.16`. `hono` and `@hono/node-server` (via `@modelcontextprotocol/sdk`) need no entry:
the SDK's ranges reach the fixed 4.13.28 and 2.1.13, so `pnpm update hono @hono/node-server --depth Infinity` lifts an
existing lockfile. A `hono` entry copied from nest-server must move to `'hono@>=4.0.0 <4.13.28': '4.13.28'`.

**Status since 11.47.0** (verified 2026-12-11): **`graphql-tag` needs an entry**, next to the two `ws` entries.
[GHSA-j5fj-rhc3-x72w](https://github.com/apollographql/graphql-tag/security/advisories/GHSA-j5fj-rhc3-x72w) (medium,
published by the graphql-tag maintainers on 2026-12-10): `gql` builds its cache key by collapsing whitespace, commas
and newlines, inside string literals and comments too, so the document parsed first stands in for a similar one that
differs only there. Patched in `graphql-tag` 2.13.0, the only fixed 2.x release. `@nestjs/graphql` 13.4.5, the newest
13.x and the version this framework declares, exact-pins `2.12.6`, so every project with the framework's GraphQL stack
resolves the covered copy. `@nestjs/graphql` runs `gql` only on the schema's type definitions, which the developer
writes, so no request reaches it through the framework; a project that calls `gql` itself on input it does not control
is affected directly. Add the entry from "The fix" below and remove it once `@nestjs/graphql` pins `graphql-tag` >=
2.13.0. Until GitHub's global advisory database lists the advisory, `pnpm audit` reports nothing for the vulnerable
version.

**Status since 11.46.15** (verified 2026-12-11): **raise both `ws` entries, key and target together.**
[GHSA-rx28-c24h-x234](https://github.com/websockets/ws/security/advisories/GHSA-rx28-c24h-x234) — high: memory
exhaustion through retained backing buffers — and
[GHSA-w7p6-25gg-jppr](https://github.com/websockets/ws/security/advisories/GHSA-w7p6-25gg-jppr) — high: an uncaught
`TypeError` while parsing a frame ends the process — cover `>=8.0.0 <8.23.2` and `>=7.0.0 <7.5.15`, patched in 8.23.2
and 7.5.15 (published 2026-12-09). `@nestjs/graphql` 13.4.5 still exact-pins `8.21.3`, so the entries from 11.46.5
below now pin the tree to vulnerable versions: use the two entries from "The fix". nest-server declares `ws` 8.23.2
since 11.46.15. Both are ws's repository advisories; until GitHub's global advisory database lists them, `pnpm audit`
does not report them. `pnpm why ws` must then show exactly one `ws@8.23.2` and one `ws@7.5.15`.

**Status since 11.46.5** (verified 2026-11-14): **`ws` needs a new entry.**
[GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr) — high: a client
floods ping frames without reading the replies, the server buffers the automatic pongs, and the process runs out of
memory, before any authentication. Patched in `ws` 8.23.0 (and 7.5.14). `@nestjs/graphql` 13.4.5 (newest 13.x) exact-pins `8.21.3`, and the GraphQL WebSocket server
runs on that copy, so the `ws` dependency nest-server declares (`8.23.0` since 11.46.5) does not lift it. Use the
`ws` entry from "The fix" — and **replace** an existing `ws` 8.x entry rather than raising only its target: pnpm
matches the key against the requested exact version, so a key whose upper bound stays below it leaves the vulnerable
copy in the tree. Until GitHub's global advisory database lists the advisory, `pnpm audit` does not report it.
`@nestjs/common` and `@nestjs/platform-express` 11.2.10 (declared since 11.46.5) also close GHSA-jgpx-8x6j-fcpf and
GHSA-c8fr-c7pf-58pf (high, process crashes): raise your own `@nestjs/*` pins to them.

**Status since 11.42.4:** `@graphql-tools/utils` joins `js-yaml` as load-bearing — no `@nestjs/graphql`
13.x resolves past the exact pin. The 11.42.4 release also covers `proxy-addr` (GHSA-jqcg-44mw-7w3h,
critical: IP spoofing through an IPv4-mapped IPv6 address in a trusted subnet — it is what
`trustProxy` hands to Express). That one needs **no override**: `express` requests `^2.0.7` and the
fix `2.0.8` is in range, but an existing lockfile keeps `2.0.7` until you refresh it:
`pnpm update --depth Infinity proxy-addr`.

**Status since 11.41.5:** `ws` and `multer` resolve to a patched version on their own with the
`@nestjs/*` versions this framework declares; their entries below are insurance for a project whose
own `package.json` pins an older `@nestjs/graphql` or `@nestjs/platform-express`. **`js-yaml` does
not**: GHSA-r3ph-w7gj-g6xm covers the `5.3.0` that `@nestjs/swagger` 11.4.7 pins, so without the
entry your `pnpm audit` reports it. Its key and target were raised in 11.41.5 — an entry copied
before that (`<5.2.2`) no longer reaches swagger's pin.

`@nestjs/graphql` is a plain `dependencies` entry, so `ws` is installed even when you run with
`graphQl: false`. `@nestjs/swagger` and `@nestjs/platform-express` are likewise plain `dependencies`
entries. None of them is optional in practice.

## The fix

Add this to your project's `pnpm-workspace.yaml` (pnpm 11+; in pnpm 10 and earlier it lives under
`pnpm.overrides` in `package.json`):

```yaml
overrides:
  # @nestjs/graphql 13 exact-pins ws (13.4.5: 8.21.3) — GHSA-25qv-j4h4-x525 and GHSA-8862-65x6-997w (high,
  # patched 8.23.4 / 7.5.16; before them GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr, patched 8.23.2 / 7.5.15, and
  # GHSA-37g9-w4hg-h9qr, patched 8.23.0 / 7.5.14).
  # An exact pin cannot resolve forward — the override is the only fix.
  # Keep the target in LOCKSTEP with the ws version @lenne.tech/nest-server declares (8.23.4 since 11.49.0);
  # key and target move together (see the note below). Remove once @nestjs/graphql stops pinning it.
  'ws@>=8.0.0 <8.23.4': '8.23.4'
  # The 7.x copy comes from @nestjs/graphql 13 > subscriptions-transport-ws.
  'ws@>=7.0.0 <7.5.16': '7.5.16'

  # GHSA-j5fj-rhc3-x72w (medium): cache-key collisions in `gql`. Patched in 2.13.0, the only fixed 2.x release.
  # @nestjs/graphql 13.4.5 exact-pins graphql-tag 2.12.6. Remove once @nestjs/graphql pins graphql-tag >= 2.13.0.
  'graphql-tag@>=2.0.0 <2.13.0': '2.13.0'

  # @nestjs/swagger exact-pins js-yaml (11.4.7: 5.3.0) — GHSA-r3ph-w7gj-g6xm (moderate, patched >=5.4.1)
  # and, for older swagger releases, GHSA-pm4m-ph32-ghv5 (high, patched >=5.2.2).
  # Same shape as the ws entry: an exact pin cannot resolve forward. LOAD-BEARING since 11.41.5.
  # Remove once @nestjs/swagger pins >=5.4.1 itself.
  'js-yaml@>=5.0.0 <5.4.2': '5.4.2'

  # @nestjs/platform-express 11.x exact-pins multer (<=11.2.5: 2.2.0, 11.2.6 to 11.2.8: 2.4.0).
  # GHSA-q7qp-rjg7-q26m (high, DoS) covers 2.4.0, patched >=2.5.0. LOAD-BEARING again since 11.43.4.
  # Keep the target in LOCKSTEP with the multer version @lenne.tech/nest-server declares (2.5.0 since 11.43.4).
  'multer@>=2.0.0 <2.5.0': '2.5.0'

  # @nestjs/graphql 13.4.5 exact-pins @graphql-tools/utils@12.0.0 — GHSA-7mx3-vvmw-hjmv (high, patched >=12.0.1).
  # Target the newest 12.x, so the caret requesters (@graphql-tools/schema / merge) are not held back —
  # @graphql-tools/schema 10.1.5 requests ^12.1.0, so a lower target leaves a second copy in the tree.
  # 12.0.2+ requires Node >=22.15 via @whatwg-node/promise-helpers@2 — the floor this framework declares
  # since 11.42.10. On an older Node, take 12.0.1 instead.
  # Does NOT reach a utils 11.x pulled in by an older @graphql-tools/schema 10.0.x — refresh that one instead:
  #   pnpm update --depth Infinity @graphql-tools/schema @graphql-tools/merge
  # Remove once @nestjs/graphql pins >=12.0.1 in the major you use.
  '@graphql-tools/utils@>=12.0.0 <12.1.0': '12.1.0'
```

### Advisories no override can fix yet: `minimatch` and `glob` (11.43.5)

[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) (minimatch `< 11.0.1`, moderate, DoS
through globparts amplification) and [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)
(glob `<= 14.0.1`, moderate) are fixed only in new majors that no consumer can take yet: `@nestjs/cli` 11.0.24, the
newest 11.x, pins glob 13.0.6 and fork-ts-checker-webpack-plugin 9.1.0 (minimatch ^3) exactly, ts-morph 28
(`@ts-morph/common` 0.29), nodemon, `@swc/cli` and glob 13 need the 9.x / 10.x lines, rimraf 6.1.3 needs glob 13 — all
on their newest release. An override across the major is no way out (minimatch 11 removed `makeRe()` and
`Minimatch#regexp`). nest-server suppresses both in its own repository with `auditConfig.unusableFixConsumers`, which
`check:overrides` re-tests on every run. What it found for its own tree: the only production path is
`@lenne.tech/nest-server > ts-morph > @ts-morph/common > minimatch`, used by the Permissions module's scanner with
globs the developer writes; every other path is dev tooling. Your project's tree may have other paths, so check
`pnpm why minimatch --prod` and `pnpm why glob --prod` before you suppress the same way, and remove the entries once
your consumers move to minimatch 11 / glob 14.

### The `minimatch` 11.0.x entry from earlier guides (since 11.46.11)

The migration guides from 11.46.11 to 11.46.15 recommended an entry for the minimatch 11.x copy that
`@lenne.tech/nest-server > ts-morph > @ts-morph/common` brings into your production tree (GHSA-3924-r96c-gp9w,
GHSA-2mvf-44v5-7m6v, GHSA-49wm-jrhm-7jr8, all low), last as `'minimatch@>=11.0.0 <11.0.12': '11.0.12'`. Since 11.48.2
nest-server carries `'minimatch@>=11.0.0 <11.0.13': '11.0.13'`, with no new advisory: `@ts-morph/common` asks
`^11.0.1`, which the old key matches, so the entry held it one release behind the 11.0.13 a fresh resolve takes. If you
carry the entry, raise key and target together. A project without it needs nothing as long as its lockfile resolves
11.0.12 or newer (`pnpm update minimatch --depth Infinity`), because every requester asks a caret range.

Since 11.53.0 the entry is `'minimatch@>=11.0.0 <11.0.30': '11.0.30'` (GHSA-p9q2-3w37-w9wr, medium, covers everything below
11.0.25; GHSA-j45f-28x4-x885, low, still covers 11.0.30 and is patched in 11.0.31). From 11.50.0 it was
`'minimatch@>=11.0.0 <11.0.23': '11.0.23'` (GHSA-69rp-mmxg-f33g covers 11.0.22 and older); from
11.49.0 it was `'minimatch@>=11.0.0 <11.0.21': '11.0.21'`:
[GHSA-x3pc-7mcg-p4r2](https://github.com/isaacs/minimatch/security/advisories/GHSA-x3pc-7mcg-p4r2) (medium, a repository
advisory) covers 11.0.8 to 11.0.13, patched 11.0.14; it needs matcher options an attacker controls. Raise a copied entry
the same way; without the entry, a lockfile that resolves 11.0.14 or newer is enough.

### Dev tooling: compodoc (removed in 11.49.0)

Projects generated from nest-server-starter carry `i18next` and `css-what` entries that exist only for
`@compodoc/compodoc`'s tree. nest-server dropped compodoc in 11.49.0 (as in 12.20.0), and the starter drops it too: since
2026-12-22 its cheerio chain also pulls six `domutils` advisories (two high) and GHSA-wp8c-jm64-5g84 (`parse5`, high),
with no fix in the versions cheerio accepts, so `pnpm audit` fails in every project that still installs it. If your
project never runs `pnpm run docs` with compodoc, remove `@compodoc/compodoc`, the compodoc part of your `docs` scripts,
and the entries that exist only for it (`i18next`, `css-what`, the `peerDependencyRules.ignoreMissing` list for
vis-network's peers, an `allowBuilds` entry for compodoc). nest-server's own `undici` entry left with it: it was written
for the compodoc > cheerio path, and without compodoc undici is only nest-server's direct dependency (7.30.5). Keep an
entry that `pnpm why` still shows another consumer for.

### Retired: `@hono/node-server` (removed 2026-08-22, nest-server 11.36.1)

This list used to carry a third entry. `@modelcontextprotocol/sdk` declared `@hono/node-server@^1.19.9`
with no 1.x fix line, so reaching the patched version needed a deliberate cross-major override.

SDK `1.30.0` declares `"^1.19.9 || ^2.0.5"`, so a fresh resolve now picks the newest 2.x (2.1.1 at the
time of writing) on its own — above the `>=2.0.10` that fixes GHSA-frvp-7c67-39w9 and
GHSA-9mqv-5hh9-4cgg. The override became a **downgrade lock**: an override key is matched against the
REQUESTED RANGE, not the resolved version, so the entry replaced the SDK's whole spec and pinned the
tree to `2.0.11` even though nothing needed help any more.

**Do not re-add it** unless the SDK narrows its range again. If you still carry it in your own
`pnpm-workspace.yaml`, remove it and re-run `pnpm audit`.

### The `ws` target must stay in lockstep with the declared `ws` version

`8.23.4` (since 11.49.0; `8.23.2` since 11.46.15, `8.23.0` since 11.46.5, `8.21.3` before) is not an arbitrary "latest patch" — it is the version `@lenne.tech/nest-server` declares as
an ordinary **dependency**, so it is already in your tree whether or not you list `ws` yourself.
The override target has to equal it.

Under `nodeLinker: hoisted` (what this framework and the starters use), a lower target does not
merely leave you one patch behind: it puts a **second, older `ws` copy** in the tree next to the
declared one. The transitive consumers resolve to the override target, the declared dependency stays
where its `package.json` pins it, and you now carry two `ws` versions — of which only one is visible
when you read a manifest. The target was raised `8.21.1` → `8.21.3` on 2026-08-10 for exactly this
reason.

**Rule:** whenever the `ws` version declared by `@lenne.tech/nest-server` (or by your own
`package.json`, if you list it) moves, move this override's target **and the upper bound of its key** with it in the
same commit — pnpm matches the key against the requested range, so a key that stays below an exact pin no longer
reaches it. The
same applies to any other override whose package also appears as a declared dependency.

Then:

```bash
pnpm install
pnpm audit          # must report no known vulnerabilities
pnpm test           # nothing should regress
```

Commit `package.json`/`pnpm-workspace.yaml` **and** `pnpm-lock.yaml` together.

> Projects generated from `nest-server-starter` or `lt-monorepo` already carry all three entries.
> This page is for projects that predate that, or that were assembled by hand.

## Rules for writing your own overrides

These are the same rules the framework applies to itself
(`.claude/rules/package-management.md`):

1. **The target must be a fixed version.** Never `>=x`, `^x`, `~x`, `*`. An unbounded target lets
   pnpm install the newest match, which can silently cross a major version. This is not
   hypothetical — an override written as `'vite@>=7.0.0 <=7.3.1': '>=7.3.2'` resolved to `vite@8.0.8`
   and broke peer dependencies across three packages.

2. **Prefer a bounded key.** `'pkg@>=2.0.0 <2.1.2': '2.1.2'` leaves non-vulnerable versions alone
   and limits the blast radius. `'pkg': '2.1.2'` replaces *every* version in the tree.

3. **Floor the key inside the major you mean.** A key like `'brace-expansion@>=3.0.0 <5.0.7'` also
   matches a future 3.x or 4.x dependency and would force it across two majors. Write `>=5.0.0`.

4. **An override is a hard pin, not a floor.** pnpm replaces the whole matched spec with your
   target. `'hono@>=4.0.0 <4.12.27': '4.12.27'` does not mean "at least 4.12.27" — it pins to
   exactly that, holding the package back from later patches. Remove an override as soon as the
   package resolves patched on its own; otherwise today's fix is tomorrow's downgrade-lock.

5. **Document each entry**: the advisory, which package pulls the vulnerable version in, and the
   condition under which the entry can be deleted.

6. **Verify it is load-bearing.** Resolve a lockfile with the entry removed. If the package still
   lands on a patched version, the override is inert — keep it only deliberately, and re-check it
   every maintenance run.

## Related

- [`.claude/rules/package-management.md`](../.claude/rules/package-management.md) — fixed-version
  policy, the pnpm pin contract, and the incident behind rule 1
- `pnpm-workspace.yaml` in this package — the framework's own annotated override block
