# Phase 8 S2d — Split per-environment state Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split flags are judged by the stale rule (P8-3/P8-2) from their per-environment state, instead of always being "could not be judged".

**Architecture:** `split-sync.ts` already reads every environment's split DEFINITIONS (capped at `SPLIT_MAX_ENVIRONMENTS` = 10) for change times. The same objects carry `killed`, `rules`, `defaultRule` and `trafficAllocation`. The sync now also records, per split and environment, a reduced state (`{ killed, single: <treatment> | null }`) next to the change time, and `mapSplitToItem` writes it as `metadata.env_rollout` plus `metadata.env_rollout_complete`. `stale-flags.ts` gains `judgeSplit`. No new request, schema, IPC method, invariant or HITL type.

**Tech Stack:** Bun/TS strict, bun:sqlite.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S2 (Split: "confirm the read side is complete") and § 3 P8-2/P8-3 (stale only where the data exists; unknown ≠ old). Origin: the S2b ruling that recorded Split's per-environment state as slice S2d.

## Global Constraints

- Read-only. No new HTTP request: the state comes from the definition pages the sync already reads.
- Unknown is never old (P8-3): a split whose state is missing for any read environment, or whose workspace had more environments than the cap, is `cannot_judge`, never stale and never fresh.
- New files under 500 lines; baselined files never grow (`audit:file-size`).
- The lane census (`audit:lane-census`) must see every new metadata key read: literal keys with `// lane-census: scope=feature_flag service=split`.
- Stacked on `dev/asaf/phase8-s6` (shares `stale-flags.ts` with S2b/S6).

## The Split rule (design decision this plan makes; reviewed round 1)

Split has treatments, not on/off. Split evaluates a definition in this order: `killed`, `prerequisites`, per-treatment whitelists (`treatments[].keys` / `treatments[].segments`), `trafficAllocation`, `rules`, then `defaultRule`. The P8-3 analogue of "on everywhere, unchanged", from one environment's definition (`splitEnvState`):

- `killed === true` -> `{ killed: true, single: null }` (everyone gets `defaultTreatment`; `defaultRule` is ignored, so it need not be present).
- `killed` not a boolean -> `null` (unknown).
- `prerequisites`, `treatments` and `rules` must each be absent or an array (anything else -> `null`). Any non-empty `prerequisites`, any treatment with a non-empty `keys` or `segments`, or any non-empty `rules` -> `{ killed: false, single: null }` (targeted).
- `trafficAllocation` present and not exactly `100` -> `{ killed: false, single: null }` (absent = 100, Split's default; a non-number -> `null`).
- `defaultRule` must be an array of `{ treatment: non-empty string, size: finite number >= 0 }` summing to 100 (else `null`). Exactly one bucket of size 100 (zero-size buckets allowed, as Split leaves them after a ramp) -> `{ killed: false, single: T }`; otherwise `{ killed: false, single: null }`.

**Verdicts** (`judgeSplit`), with change time = the existing `updated_at` (latest `lastUpdateTime` across environments):
1. `env_rollout_complete !== true`, or `env_rollout` not a plain non-empty object, or any value not `{ killed: boolean, single: string | null }` -> `cannot_judge` (`no_environment_state`).
2. `updated_at` null -> `unverifiable`.
3. Changed within `stale_after_days` -> `fresh`.
4. Every environment `{ killed: false, single: T }` with the SAME `T` -> `stale`, rule `split-single-treatment` (stated in the docs: unlike LaunchDarkly/Flagsmith, where an all-off switch stays fresh, a split serving one treatment to everyone, including `off`, everywhere and unchanged is stale: its code path has one branch).
5. Every environment `{ killed: true }` -> `stale`, rule `split-killed-everywhere`.
6. Otherwise -> `fresh` (targeted or ramping somewhere, or different treatments per environment).

**Completeness.** `env_rollout_complete` is true for a split only when ALL hold:
- the environment list read returned `ok`, was a bare array or `{ objects: [...] }`, skipped no id-less entry, and had at most `SPLIT_MAX_ENVIRONMENTS` entries (raw length, and `totalCount` when present, not over the cap);
- every environment's definition walk ended on a short page or `seen >= totalCount` (not on a failing page, a body without an `objects` array, or the page cap);
- the split has a non-null `splitEnvState` in EVERY environment of that list (a split never added to an environment is incomplete: Split serves `control` there, which is not a judgeable state).

`readChanges` keeps collecting change times from the environments that remain after completeness flips to false (`cost why` and `updated_at` depend on them).

## Review Focus

1. A workspace with 11+ environments: no split in it is ever judged (cap => incomplete).
2. One environment's definition page fails mid-walk, or a 200 body has no `objects`, or the 20-page cap is reached: splits are `cannot_judge`.
3. A dogfooding split (100% `off` by default rule, `on` whitelisted to a segment) is `fresh`, never `split-single-treatment`.
4. A split at 100% `on` in staging and absent from production is `cannot_judge`.
5. Two environments with the same name: the state keys include the id, so neither overwrites the other.

---

### Task 1: Record the reduced state in the sync

**Files:**
- Create: `packages/gateway/src/connectors/split-env-state.ts` (pure: `type SplitEnvState = { readonly killed: boolean; readonly single: string | null }`; `splitEnvState(def: unknown): SplitEnvState | null`; `envKey(name: string, id: string): string` -> `"<name> (<id>)"`)
- Create: `packages/gateway/src/connectors/split-env-state.test.ts`
- Modify: `packages/gateway/src/connectors/split-sync.ts`:
  - `walkPages` returns `{ bytes: number; complete: boolean }` (complete only on a short page or `seen >= totalCount`; a failing page, a body without an `objects` array, or the page cap -> false). `syncWorkspace`'s list walk uses `.bytes` only (its behaviour is unchanged).
  - `extractEnvironments` returns `{ envs, complete }` (complete false on a non-array/non-`objects` body, a skipped id-less entry, or more than the cap by raw length or `totalCount`).
  - `readChanges` returns `{ changes, rollout: Map<splitName, { states: Record<string, SplitEnvState>; complete: boolean }>, bytes }`, built per split from the definitions it already walks: `states[envKey(env.name, env.id)] = splitEnvState(def)` when non-null; a split's `complete` = workspace-level completeness AND a non-null state in every environment of the list.
- Modify: `packages/gateway/src/connectors/split-flag-mapping.ts`: `SplitMappingContext.rollout?` (the map above); metadata gains top-level literal keys `env_rollout` (the split's `states`, `{}` when absent) and `env_rollout_complete` (`false` when absent), written directly in the `const metadata = { ... }` object (the lane census's writer scan skips conditional spreads). Update its doc comment (state is now indexed).
- Create: `packages/gateway/test/integration/connectors/split-sync-env-state.test.ts` (a sibling: `split-sync-fake-server.test.ts` is 416 lines); fake fetch restored in `afterEach`.

- [ ] **Step 1: failing `splitEnvState` tests:** fully rolled out; killed with no `defaultRule`; rules present; a whitelisted treatment (`keys` and, separately, `segments`); non-empty `prerequisites`; 50/50; `[{on,100},{off,0}]` -> `single: "on"`; `trafficAllocation: 80`; non-boolean `killed`, non-array `rules`, buckets summing to 90 -> `null`.
- [ ] **Step 2:** implement; pass.
- [ ] **Step 3: failing sync tests:** (a) two environments, split `a` single `on` in both, split `b` targeted in one -> `env_rollout` keyed `"Production (env1)"` etc., `env_rollout_complete: true` for both; (b) 11 environments -> false for all; (c) the second environment's page 500 -> false, and `updated_at` still from the first; (d) a definition body without `objects` -> false; (e) split `c` present only in one of two environments -> false for `c`, true for `a`; (f) two environments named `Prod` with different ids -> two keys.
- [ ] **Step 4:** implement; pass; commit `feat(gateway): Split per-environment rollout state (Phase 8 S2d)`.

### Task 2: Judge Split

**Files:**
- Modify: `packages/gateway/src/flags/stale-flags.ts` (`judgeSplit`, a `case "split"` in `judgeFlag`)
- Create: `packages/gateway/src/flags/stale-flags-split.test.ts`
- Modify: `packages/gateway/src/flags/stale-flags.test.ts` only where it pins Split as `cannot_judge` with no `env_rollout` (those rows stay `cannot_judge`; no change expected).

- [ ] **Step 1: failing tests:** the six verdicts above (including a malformed `env_rollout` value -> `cannot_judge`), plus the dogfooding and absent-from-production rows at the judge level.
- [ ] **Step 2:** implement: `StaleRule` gains `"split-single-treatment" | "split-killed-everywhere"`; `judgeSplit` reads `env_rollout` / `env_rollout_complete` with literal keys, the `// lane-census: scope=feature_flag service=split` comment above each `const` read (never above an `if`); update the file's header comment; regenerate the census; pass; commit.

### Task 3: Docs, preflight, review, PR

`docs/architecture.md` (the feature-flag reads section: Split state and the two rules), `docs/roadmap.md` (Wave 3 Split read row: per-environment state ✅), `docs/CHANGELOG.md`, `docs/cli-reference.md` (`nimbus flags` rule names and the all-`off` note), `.claude/commands/nimbus-file-map.md`, the user-guide briefing page if it lists rule names. `bun run preflight:fast` → PASS and the full `bun test packages/gateway/src packages/cli/src`. Final opus review, fix pass, PR `feat(gateway): Split flags judged from their per-environment state (Phase 8 S2d)`, auto-merge.

## Review record

Antigravity round 1: CHANGES REQUIRED, four BINDING findings, all applied: whitelists (`treatments[].keys/segments`) and `prerequisites` make a split targeted; completeness requires a state in every listed environment (a split absent from one is incomplete); `walkPages` reports completion (short page or total only; failing page, no `objects`, page cap -> incomplete) and the environment list's own completeness; the per-split rollout record is built in `readChanges` keyed `"<name> (<id>)"`. Non-binding adopted: zero-size buckets and killed-without-defaultRule; rule renamed `split-single-treatment` with the all-off note; defensive `judgeSplit` validation and `StaleRule`; lane-census shapes; sibling test file; keep collecting change times after incompleteness. Not adopted: surfacing `env_rollout` in `flags.show` (a later polish; the verdict already names its rule).
