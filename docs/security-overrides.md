---
title: "Security Overrides — and why yours are not inherited"
description: "Why the pnpm overrides of nest-server do not reach your project, and how to keep the dependency tree of your project free of known vulnerabilities."
---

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
| `ws` | [GHSA-96hv-2xvq-fx4p](https://github.com/advisories/GHSA-96hv-2xvq-fx4p) — high: memory-exhaustion DoS + uninitialized memory disclosure. Patched `>=8.21.0` | Older `@nestjs/graphql` releases declare `"ws": "8.20.1"` — an **exact pin**, not a caret. 13.4.5 pins `8.21.3`; 14.0.3, the version this framework declares since 12.0.0, pins `8.22.0` |
| `js-yaml` | [GHSA-pm4m-ph32-ghv5](https://github.com/advisories/GHSA-pm4m-ph32-ghv5) — high: exponential parsing time in flow collections (DoS), patched `>=5.2.2`; [GHSA-r3ph-w7gj-g6xm](https://github.com/advisories/GHSA-r3ph-w7gj-g6xm) — moderate: `maxTotalMergeKeys` does not bound CPU use for empty merge sources, covers `<=5.4.0`, patched `>=5.4.1` (published 2026-09-29) | `@nestjs/swagger` declares js-yaml as an **exact pin**, the same shape as the `ws` case: older releases `5.2.1`, 11.4.7 — the newest 11.x — `5.3.0`, which no 11.x update moves, so the entry is **load-bearing on @nestjs/swagger 11**. 12.0.3, the version this framework declares since 12.0.0, pins `5.5.0`, which clears both advisories: on @nestjs/swagger 12 the entry is inert |
| `@graphql-tools/utils` | [GHSA-7mx3-vvmw-hjmv](https://github.com/advisories/GHSA-7mx3-vvmw-hjmv) — high: prototype pollution in `mergeDeep`, which runs while the GraphQL schema is assembled. Covers `<=12.0.0`, patched `>=12.0.1` (added 2026-10-06); [GHSA-c4qx-w738-7hr3](https://github.com/advisories/GHSA-c4qx-w738-7hr3) — high: prototype pollution in `mergeIncrementalResult` via non-primitive path segments. Covers `>=10.10.1 <=12.0.1`, patched `>=12.0.2` (published 2026-10-22) | `@nestjs/graphql` declares utils as an **exact pin**: 13.4.5 — the newest 13.x — `12.0.0`, and 14.0.3, the version this framework declares since 12.0.0, `12.0.1`. 12.0.1 clears the first advisory and is covered by the second, so **this entry is load-bearing on 13.x and on 14.0.x**. 14.1.0, the version this framework declares since 12.1.0, pins `12.1.0`, which clears both: there the entry is inert. `@apollo/server` reaches utils too, through `@graphql-tools/schema` / `merge` — and in a lockfile that still holds schema 10.0.x (resolved before 2026-08-12), as **utils 11.x**: vulnerable too, with no 11.x fix, and outside the override key. Lift it with `pnpm update --depth Infinity @graphql-tools/schema @graphql-tools/merge`; the current releases request utils `^12.1.0`, which needs Node >=22.15 — the framework's own floor since 11.42.10 |
| `multer` | [GHSA-wc9g-mqfw-jrwm](https://github.com/advisories/GHSA-wc9g-mqfw-jrwm), [GHSA-535w-7cp7-47q4](https://github.com/advisories/GHSA-535w-7cp7-47q4), [GHSA-qfvm-cv95-jqjf](https://github.com/advisories/GHSA-qfvm-cv95-jqjf) — high: DoS via crafted multipart input; [GHSA-qvfw-j98x-7q72](https://github.com/advisories/GHSA-qvfw-j98x-7q72) — low: file size limit bypass. Patched `>=2.3.0`; [GHSA-q7qp-rjg7-q26m](https://github.com/advisories/GHSA-q7qp-rjg7-q26m) — high: DoS via a pending asynchronous `fileFilter` after request teardown. Covers `>=2.0.0 <2.5.0`, patched `>=2.5.0` (published 2026-10-22) | `@nestjs/platform-express` declares multer as an **exact pin**: up to 11.2.5 `2.2.0`, 11.2.6 / 11.2.7 `2.4.0`, and so does 12.2.0, the version this framework declared in 12.0.x. 2.4.0 is covered by GHSA-q7qp-rjg7-q26m, so **this entry is load-bearing up to @nestjs/platform-express 12.2.0**. 12.3.2, the version this framework declares since 12.1.0, pins `2.5.0`: there the entry is inert. A direct `multer` dependency does not move the pin: you get both copies, and FileInterceptor uses the vulnerable one |

**Status since 12.25.1** (verified 2026-12-31): raise the `minimatch` entry to `'minimatch@>=11.0.0 <11.0.31': '11.0.31'`,
key and target. 11.0.31 clears GHSA-j45f-28x4-x885 (low, `>=11.0.0 <=11.0.30`: a crafted pattern blocks the process).
The other two entries are unchanged.

**Status since 12.25.0** (verified 2026-12-30): unchanged with `@nestjs/graphql` 14.3.2, which exact-pins the same two
versions. Raise the `minimatch` entry to `'minimatch@>=11.0.0 <11.0.30': '11.0.30'`, key and target.

**Status since 12.20.1** (verified 2026-12-23): **both entries stay as they are.** nest-server declares `@nestjs/graphql`
14.3.0 since 12.20.1, which exact-pins `ws` `8.23.1` and `graphql-tag` `2.12.7`, both still covered. Fresh resolves of
nest-server's tree: without the `ws` entry `ws@8.23.1` appears next to the declared `8.23.4`, without the `graphql-tag`
entry `graphql-tag@2.12.7` replaces `2.13.0`. Projects with `@nestjs/cli` keep the `minimatch` entry too: 12.1.0
exact-pins `minimatch` 11.0.10, which GHSA-x3pc-7mcg-p4r2 covers.

**Status since 12.20.0** (verified 2026-12-23): **raise the `ws` entry to 8.23.4**, key and target. Two more
advisories published by the ws maintainers on 2026-12-18, both high and reachable before any authentication through the
GraphQL WebSocket upgrade: [GHSA-25qv-j4h4-x525](https://github.com/websockets/ws/security/advisories/GHSA-25qv-j4h4-x525)
(crafted frames block the event loop) and
[GHSA-8862-65x6-997w](https://github.com/websockets/ws/security/advisories/GHSA-8862-65x6-997w) (decompression goes on
after the payload limit was exceeded; only with `perMessageDeflate`, which is off by default). Both cover
`>=8.0.0 <8.23.4` (and `>=7.0.0 <7.5.16`), patched in `ws` 8.23.4, the version nest-server declares since 12.20.0.
`@nestjs/graphql` 14.2.2 exact-pins `8.23.0`, and 14.3.0 (published 2026-12-22) `8.23.1`; both are covered, so the entry
stays after a move to 14.3.0 too. Replace your entry with the one from "The fix" below. Verified with three fresh
resolves of nest-server's tree: a single `ws@8.23.4` with the new entry, `8.23.3` next to `8.23.4` with the old one,
`8.23.0` next to `8.23.4` without any. Until GitHub's global advisory database lists the two advisories, `pnpm audit`
reports nothing for the vulnerable versions. The `graphql-tag` entry stays unchanged: 14.3.0 still pins `2.12.7`.

**Status since 12.16.0** (verified 2026-12-11): **`graphql-tag` needs an entry**, next to the `ws` entry of 12.15.5.
[GHSA-j5fj-rhc3-x72w](https://github.com/apollographql/graphql-tag/security/advisories/GHSA-j5fj-rhc3-x72w) (medium,
published by the graphql-tag maintainers on 2026-12-10): `gql` builds its cache key by collapsing whitespace, commas
and newlines, inside string literals and comments too, so the document parsed first stands in for a similar one that
differs only there. Patched in `graphql-tag` 2.13.0, the only fixed 2.x release. `@nestjs/graphql` 14.2.2, the newest
release and the version this framework declares, exact-pins `2.12.7`, so every project with the framework's GraphQL
stack resolves the covered copy. `@nestjs/graphql` runs `gql` only on the schema's type definitions, which the
developer writes, so no request reaches it through the framework; a project that calls `gql` itself on input it does
not control is affected directly. Add the entry from "The fix" below and remove it once `@nestjs/graphql` pins
`graphql-tag` >= 2.13.0. Until GitHub's global advisory database lists the advisory, `pnpm audit` reports nothing for
the vulnerable version.

**Status since 12.15.5** (verified 2026-12-11): **`ws` needs an entry again.** Two advisories published by the ws
maintainers on 2026-12-09, both high and reachable before any authentication through the GraphQL WebSocket upgrade:
[GHSA-rx28-c24h-x234](https://github.com/websockets/ws/security/advisories/GHSA-rx28-c24h-x234) (memory exhaustion
through retained backing buffers of fragmented messages) and
[GHSA-w7p6-25gg-jppr](https://github.com/websockets/ws/security/advisories/GHSA-w7p6-25gg-jppr) (an uncaught
`TypeError` while parsing frames ends the process). Both cover `>=8.0.0 <8.23.2` (and `>=7.0.0 <7.5.15`), patched in
`ws` 8.23.2. `@nestjs/graphql` 14.2.2, the newest release and the version this framework declares, exact-pins `8.23.0`,
and the GraphQL WebSocket server runs on that copy, so the `ws` dependency nest-server declares (`8.23.2` since
12.15.5) does not lift it. Add the entry from "The fix" below and remove it once `@nestjs/graphql` pins `ws` >= 8.23.2.
Until GitHub's global advisory database lists the two advisories, `pnpm audit` reports nothing for the vulnerable
version; do not read a green audit as "not affected".

**Since 12.19.3** nest-server declares `ws` 8.23.3 (a bug-fix release; no advisory covers 8.23.2), and the entry moves
with it, key and target: `'ws@>=8.0.0 <8.23.3': '8.23.3'`. An entry left at `8.23.2` holds `@nestjs/graphql`'s copy at
8.23.2 next to the declared 8.23.3. Verified 2026-12-17 with three fresh resolves of nest-server's tree: a single
`ws@8.23.3` with the new entry, `8.23.2` and `8.23.3` with the old one, `8.23.0` and `8.23.3` without any.

**Status 12.12.0 to 12.15.4** (verified 2026-11-30): **the `ws` entry can go.** `@nestjs/graphql` 14.2.2, the version this
framework declares since 12.12.0, exact-pins `ws` 8.23.0, which clears GHSA-37g9-w4hg-h9qr; a fresh resolve of
nest-server's tree with and without the entry yields the same packages, a single `ws@8.23.0`, and the same audit. Raise
your project's `@nestjs/*` pins to the framework's (`pnpm run update` does it: `@nestjs/graphql` / `@nestjs/apollo`
14.2.2), remove the `ws` entry, run `pnpm install` and check that `pnpm why ws` lists one `ws@8.23.0`. Keep the entry
only while your project still pins `@nestjs/graphql` below 14.2.2. Do **not** pin `@apollo/server` 5.5.2 yourself: it
caps `@graphql-tools/utils` at `<12.0.2` (for Node 20 installs) and brings back 12.0.1, which GHSA-c4qx-w738-7hr3
(high) covers; the framework stays on 5.5.1 until that cap is lifted.

**Status 12.9.4 to 12.11.x** (verified 2026-11-14): **`ws` needs an entry again.**
[GHSA-37g9-w4hg-h9qr](https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr) — high: a client
floods ping frames without reading the replies, the server buffers the automatic pongs, and the process runs out of
memory. No authentication is needed, so every application with GraphQL subscriptions over WebSocket is reachable.
Patched in `ws` 8.23.0 (published 2026-11-12). `@nestjs/graphql` 14.2.1, the newest release and the version this
framework declares since 12.9.4, exact-pins `8.22.1`, and the GraphQL WebSocket server runs on that copy, so the `ws`
dependency nest-server declares (`8.23.0` since 12.9.4) does not lift it. Add the `ws` entry from "The fix" below,
keep it in lockstep with the declared version, and remove it once `@nestjs/graphql` pins `ws` >= 8.23.0. Until GitHub's
global advisory database lists the advisory, `pnpm audit` reports nothing for the vulnerable version; do not read a
green audit as "not affected".

**Status since 12.1.0** (verified 2026-10-29): with the `@nestjs/*` versions this framework declares, **no
entry is needed**. `@nestjs/platform-express` 12.3.2 pins `multer` 2.5.0 and `@nestjs/graphql` 14.1.0 pins
`@graphql-tools/utils` 12.1.0, both past their advisories, and nest-server's own `overrides:` block is empty:
a fresh resolve of its tree with and without the two entries below yields the same packages and the same
audit. Raise your project's `@nestjs/*` pins to the framework's (`pnpm run update` does it), then remove both
entries — an inert entry is not insurance, `pnpm audit` reports a regression the day it happens. Keep them
only while your project still pins `@nestjs/platform-express` below 12.3.2 or `@nestjs/graphql` below 14.1.0.

**Status since 12.0.0** (`@nestjs/*` 12, verified 2026-10-24): `multer` is load-bearing again
(GHSA-q7qp-rjg7-q26m covers the `2.4.0` that `@nestjs/platform-express` 12.2.0 pins) and so is
`@graphql-tools/utils` (GHSA-c4qx-w738-7hr3 covers the `12.0.1` that `@nestjs/graphql` 14.0.3 pins);
`js-yaml` is inert, because `@nestjs/swagger` 12.0.4 pins the patched `5.5.0`. Three further
advisories from the same weeks need **no override**, because every requester's range already reaches
the fix — but an existing lockfile keeps the old version until it is refreshed:
`body-parser` 2.4.0 (GHSA-27r3-jxmh-p828, high), `fast-uri` 3.1.9 (four advisories, up to moderate)
and `zod` 4.6.6+ (GHSA-mrhx-c7xc-m3w5, high):
`pnpm update --depth Infinity body-parser fast-uri zod`. If your own `pnpm-workspace.yaml` carries an
entry for one of them, raise its key and target instead — an entry whose target sits below the fix
pins the vulnerable version in place.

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
`pnpm.overrides` in `package.json`).

**Since nest-server 12.16.0** these two entries are needed (see "Status since 12.20.1", "Status since 12.20.0",
"Status since 12.16.0" and "Status since 12.15.5"); on 12.15.5 only the `ws` entry:

```yaml
overrides:
  # GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr (high, patched 8.23.2) and GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w (high,
  # patched 8.23.4): memory exhaustion, a process crash and a blocked event loop through crafted frames, before any
  # authentication. @nestjs/graphql exact-pins ws (8.23.0 in 14.2.2, 8.23.1 in 14.3.0 to 14.3.2), and the GraphQL WebSocket
  # server runs on that copy. Keep key and target in LOCKSTEP with the ws version @lenne.tech/nest-server declares
  # (8.23.4 since 12.20.0, 8.23.3 since 12.19.3, 8.23.2 since 12.15.5). Remove once @nestjs/graphql pins ws >= 8.23.4.
  'ws@>=8.0.0 <8.23.4': '8.23.4'
  # GHSA-j5fj-rhc3-x72w (medium): cache-key collisions in `gql`. Patched in 2.13.0, the only fixed 2.x release.
  # @nestjs/graphql exact-pins graphql-tag 2.12.7 (14.2.2 to 14.3.2). Remove once @nestjs/graphql pins graphql-tag >= 2.13.0.
  'graphql-tag@>=2.0.0 <2.13.0': '2.13.0'
```

On nest-server 12.15.5 to 12.19.2 the `ws` entry is `'ws@>=8.0.0 <8.23.2': '8.23.2'`, on 12.19.3 to 12.19.4
`'ws@>=8.0.0 <8.23.3': '8.23.3'`, the version those releases declare; both leave GHSA-25qv-j4h4-x525 and
GHSA-8862-65x6-997w open. On nest-server 12.9.4 to 12.11.x the same entry with `8.23.0` was needed for GHSA-37g9-w4hg-h9qr (see "Status
12.9.4 to 12.11.x"); the entry above covers that advisory too.

On nest-server **12.0.x** the two entries below are all it takes — a fresh resolve of nest-server 12.0.0's own tree
with and without every other former entry audits identically. On **12.1.x** neither is needed once your `@nestjs/*`
pins match the framework's (see "Status since 12.1.0"):

```yaml
overrides:
  # @nestjs/platform-express exact-pins multer: 2.2.0 up to 11.2.5 (GHSA-wc9g-mqfw-jrwm and three more,
  # patched >=2.3.0), 2.4.0 in 11.2.6 / 11.2.7 / 12.2.0 — GHSA-q7qp-rjg7-q26m (high, patched >=2.5.0).
  # LOAD-BEARING again since nest-server 12.0.0: the key must reach the exact 2.4.0 pin.
  # Keep the target in LOCKSTEP with the multer version @lenne.tech/nest-server declares (2.5.0 since 12.0.0).
  # Remove once @nestjs/platform-express pins >=2.5.0 itself — 12.3.2 does (nest-server 12.1.0).
  'multer@>=2.0.0 <2.5.0': '2.5.0'

  # @nestjs/graphql exact-pins @graphql-tools/utils — 13.4.5: 12.0.0 (GHSA-7mx3-vvmw-hjmv, high, patched
  # >=12.0.1); 14.0.3 (nest-server 12.0.0): 12.0.1 (GHSA-c4qx-w738-7hr3, high, patched >=12.0.2).
  # The key below reaches both pins.
  # Target the newest 12.x, so the caret requesters (@graphql-tools/schema / merge) are not held back —
  # @graphql-tools/schema 10.1.5 requests ^12.1.0, so a lower target leaves a second copy in the tree.
  # 12.0.2+ requires Node >=22.15 via @whatwg-node/promise-helpers@2 — the floor this framework declares
  # since 11.42.10. There is no older way out: 12.0.1 is covered by GHSA-c4qx-w738-7hr3, so a Node
  # below 22.15 has no patched utils at all — raise Node.
  # Does NOT reach a utils 11.x pulled in by an older @graphql-tools/schema 10.0.x — refresh that one instead:
  #   pnpm update --depth Infinity @graphql-tools/schema @graphql-tools/merge
  # Remove once @nestjs/graphql pins >=12.0.2 in the major you use — 14.1.0 does (nest-server 12.1.0).
  '@graphql-tools/utils@>=12.0.0 <12.1.0': '12.1.0'
```

### Advisories no override can fix yet: `minimatch` and `glob` (2026-10-31)

[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) (minimatch `< 11.0.1`, moderate, DoS
through globparts amplification) and [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)
(glob `<= 14.0.1` when this was written, moderate) are fixed only in new majors. GitHub narrowed the glob advisory on
2026-11-30 to `>=9 <13.0.7` and `14.0.0`–`14.0.1`, so glob 13.0.7 is a fix as well. Since 2026-11-09 the glob fix is
reachable: rimraf 6.1.4 pulls glob 14 — raise it and the glob advisory leaves your tree. `@nestjs/cli` 12.0.12 moved to minimatch 11.
minimatch stays: `@swc/cli` 0.8.2, the newest release, needs the 9.x line. `@ts-morph/common` 0.29.1 (ts-morph 28) and
nodemon 3.1.15 moved to minimatch 11, so raise them first. An override across the major is no way out
(minimatch 11 removed `makeRe()` and `Minimatch#regexp`). nest-server suppresses minimatch in its own repository with
`auditConfig.unusableFixConsumers`, which `check:overrides` re-tests on every run (glob until 12.8.4). What it found for its own tree
(2026-12-30): `@swc/cli` is the only path left, dev tooling; no production path. Your project's tree
may have other paths, so check `pnpm why minimatch --prod` and `pnpm why glob --prod` before you suppress the same
way, and remove the entries once your consumers move to minimatch 11 / glob 14.

### Dev tooling: `minimatch` 11.0.x behind `@nestjs/cli` (since 12.14.0)

`@nestjs/cli` exact-pins minimatch: 12.0.15 `11.0.9`, which
[GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) (low, in GitHub's global database) covers, and
12.1.0, the newest release, `11.0.10`, which GHSA-x3pc-7mcg-p4r2 (below) covers.
nest-server carries `'minimatch@>=11.0.0 <11.0.31': '11.0.31'` for that copy (target 11.0.10 in 12.14.0, 11.0.11 in
12.15.4, 11.0.12 in 12.15.5, 11.0.13 in 12.17.2, 11.0.21 in 12.20.0, 11.0.22 in 12.21.0, raised with every release since; no advisory covers 11.0.21,
the raise keeps the entry from holding other requesters back). Since 12.20.0 the target also clears
[GHSA-x3pc-7mcg-p4r2](https://github.com/isaacs/minimatch/security/advisories/GHSA-x3pc-7mcg-p4r2) (medium, `>=11.0.8
<11.0.14`, a repository advisory only on 2026-12-23: the cache weight ignores the row expansion of
`optimizationLevel: 2`), which covers the 11.0.13 of the previous entry. Every other requester (`@ts-morph/common`,
`glob`) asks `^11` and resolves the newest 11.0.x on its own. A project with `@nestjs/cli` as a devDependency
(nest-server-starter carries the same entry) needs it too. If you copied it from an earlier migration guide, raise key
and target together: a key below the newest 11.0.x matches those `^11` ranges and holds them back. Remove the entry once
`@nestjs/cli` pins minimatch 11.0.14 or newer, the first release no advisory covers.

### Dev tooling: compodoc (removed in 12.20.0)

Projects generated from nest-server-starter carry `i18next` and `css-what` entries that exist only for
`@compodoc/compodoc`'s tree. nest-server dropped compodoc in 12.20.0, and the starter drops it too: since 2026-12-22 its
cheerio chain also pulls six `domutils` advisories and a `parse5` advisory with no fix in the versions cheerio accepts.
If your project never runs `pnpm run docs` with compodoc, remove `@compodoc/compodoc` and the entries that exist only
for it (`i18next`, `css-what`, the `peerDependencyRules.ignoreMissing` list for vis-network's peers). Keep an entry that
`pnpm why` still shows another consumer for.

### Only on nest-server 11.x: `ws` and `js-yaml`

`@nestjs/graphql` 13 and `@nestjs/swagger` 11 exact-pin vulnerable versions of these two; their 12.x
successors pin patched ones (`ws` 8.22.0, `js-yaml` 5.5.0). On nest-server 12 remove both entries — an
inert `ws` entry is not harmless there: pnpm rewrites `graphql-ws`'s `ws` peer range to the override
target, so a target below 8.22.0 makes `pnpm peers check` report `unmet peer ws`. From 12.9.4 to 12.11.x nest-server 12
needed its own `ws` entry again, for GHSA-37g9-w4hg-h9qr; from 12.12.0 to 12.15.4 none was needed with the
framework's `@nestjs/graphql` 14.2.2. Since 12.15.5 nest-server 12 needs one again: replace the 11.x entry with the one
from "The fix".

```yaml
  # nest-server 11.x only (@nestjs/graphql 13 exact-pins ws; GHSA-96hv-2xvq-fx4p, patched >=8.21.0)
  'ws@>=8.0.0 <8.21.0': '8.21.3'
  # nest-server 11.x only (@nestjs/swagger 11.4.7 exact-pins js-yaml 5.3.0; GHSA-r3ph-w7gj-g6xm, patched >=5.4.1)
  'js-yaml@>=5.0.0 <5.4.2': '5.4.2'
```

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

This applies while a project carries a `ws` entry at all: on nest-server 11.x, on 12.9.4 to 12.11.x, and since
12.15.5. `8.23.4` (since 12.20.0; `8.23.3` since 12.19.3, `8.23.2` since 12.15.5, `8.23.0` since 12.9.4, `8.22.0`
since 12.0.0, `8.21.3` before) is not an arbitrary
"latest patch" — it is the version
`@lenne.tech/nest-server` declares as an ordinary **dependency**, so it is already in your tree whether
or not you list `ws` yourself. The override target has to equal it.

Under `nodeLinker: hoisted` (what this framework and the starters use), a lower target does not
merely leave you one patch behind: it puts a **second, older `ws` copy** in the tree next to the
declared one. The transitive consumers resolve to the override target, the declared dependency stays
where its `package.json` pins it, and you now carry two `ws` versions — of which only one is visible
when you read a manifest. The target was raised `8.21.1` → `8.21.3` on 2026-08-10 for exactly this
reason, and to `8.22.0` with nest-server 12.0.0.

**Rule:** whenever the `ws` version declared by `@lenne.tech/nest-server` (or by your own
`package.json`, if you list it) moves, move this override's target **and the upper bound of its key** with it in the
same commit. The same applies to any other override whose package also appears as a declared dependency.

The key matters as much as the target. pnpm matches a key against the REQUESTED range, and `@nestjs/graphql` requests
an exact version. A starter-derived project carries `'ws@>=8.0.0 <8.22.1': 8.22.1` (since 12.8.4): raising only its
target to `8.23.0` leaves `@nestjs/graphql`'s request for exactly `8.22.1` outside the key, the tree keeps `ws@8.22.1`
next to `8.23.0`, and the GraphQL WebSocket server stays on the vulnerable copy — while `pnpm audit` is green, because
GHSA-37g9-w4hg-h9qr is not in GitHub's global database yet. Replace that entry with
`'ws@>=8.0.0 <8.23.0': '8.23.0'` and check that `pnpm why ws` lists a single `ws@8.23.0`.

Then:

```bash
pnpm install
pnpm audit          # must report no known vulnerabilities
pnpm test           # nothing should regress
```

Commit `package.json`/`pnpm-workspace.yaml` **and** `pnpm-lock.yaml` together.

> Projects generated from `nest-server-starter` or `lt-monorepo` carry the starter's overrides as they were when the
> project was created. From 12.9.4 to 12.11.x that was not enough for `ws`: their entry `'ws@>=8.0.0 <8.22.1': 8.22.1`
> misses the exact `8.22.1` that `@nestjs/graphql` 14.2.1 requests and must be **replaced** by the entry from "The fix"
> (see the rule above). On 12.12.0, with `@nestjs/graphql` raised to 14.2.2, remove the `ws` entry instead. Since
> 12.15.5 add the entry from "The fix" again; a project that kept an older 8.x entry raises its key and target together.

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

- [`.claude/rules/package-management.md`](https://github.com/lenneTech/nest-server/blob/main/.claude/rules/package-management.md) — fixed-version
  policy, the pnpm pin contract, and the incident behind rule 1
- `pnpm-workspace.yaml` in this package — the framework's own annotated override block
