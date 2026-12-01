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

## The Split rule (design decision this plan makes; reviewer to confirm)

Split has treatments, not on/off. The P8-3 analogue of "on everywhere, unchanged":

- **Fully rolled out in an environment** = `killed === false`, `rules` empty (or absent), `trafficAllocation === 100` (absent counts as 100, Split's default), and `defaultRule` is exactly one bucket `{ treatment: T, size: 100 }`. Its state is `{ killed: false, single: T }`.
- **Killed** in an environment = `killed === true`: everyone gets `defaultTreatment`. State `{ killed: true, single: null }`.
- Anything else (rules, a split default rule, partial allocation) = `{ killed: false, single: null }` (in rollout).
- A definition missing any of `killed` (boolean), `defaultRule` (array) → the environment's state is unknown (not recorded).

**Verdicts** (`judgeSplit`), with change time = the existing `updated_at` (latest `lastUpdateTime` across environments):
1. `env_rollout_complete !== true` or `env_rollout` empty → `cannot_judge` (`no_environment_state`).
2. `updated_at` null → `unverifiable`.
3. Changed within `stale_after_days` → `fresh`.
4. Every environment `{ killed: false, single: T }` with the SAME `T` → `stale`, rule `split-fully-rolled-out`.
5. Every environment `{ killed: true }` → `stale`, rule `split-killed-everywhere`.
6. Otherwise → `fresh` (still in rollout somewhere, or different treatments per environment).

`env_rollout_complete` is true only when the workspace's environment list was read, had no more than `SPLIT_MAX_ENVIRONMENTS` environments, every environment's definition walk finished without a failing page, and the split has a state in every environment it appears in.

## Review Focus

1. A workspace with 11+ environments: no split in it is ever judged stale (cap ⇒ incomplete).
2. One environment's definition page fails mid-walk: splits are `cannot_judge`, not judged from the other environments.
3. A split whose `defaultRule` buckets sum to 100 across two treatments (50/50) is fresh, not "fully rolled out".
4. Same single treatment in prod but a different one in staging → fresh.
5. Environment names that collide (two environments with the same name) → the state is keyed by environment id, not name, so one cannot overwrite the other.

---

### Task 1: Record the reduced state in the sync

**Files:**
- Create: `packages/gateway/src/connectors/split-env-state.ts` (pure: `splitEnvState(def: unknown): SplitEnvState | null`; `type SplitEnvState = { readonly killed: boolean; readonly single: string | null }`)
- Create: `packages/gateway/src/connectors/split-env-state.test.ts`
- Modify: `packages/gateway/src/connectors/split-sync.ts` (`readChanges` → also returns `states: Map<name, Map<envId, SplitEnvState | null>>` and `complete: boolean`)
- Modify: `packages/gateway/src/connectors/split-flag-mapping.ts` (`SplitMappingContext` gains `states?` and `statesComplete?`; metadata gains `env_rollout` (keyed `"<envName> (<envId>)"`, value the state) and `env_rollout_complete`)
- Test: `packages/gateway/test/integration/connectors/split-sync-fake-server.test.ts` only if not baselined; otherwise a new `split-sync-env-state.test.ts` beside it.

- [ ] **Step 1: failing tests for `splitEnvState`:** fully rolled out (`{killed:false, rules:[], defaultRule:[{treatment:"on",size:100}]}` → `{killed:false, single:"on"}`); killed → `{killed:true, single:null}`; rules present → `{killed:false, single:null}`; 50/50 default rule → `single:null`; `trafficAllocation: 80` → `single:null`; missing `killed` or `defaultRule` → `null`.
- [ ] **Step 2:** implement; run; pass.
- [ ] **Step 3: failing sync test (fake fetch, restored afterEach):** two environments; split `a` fully rolled out in both; split `b` rolled out in one, rules in the other; assert `metadata.env_rollout` per environment and `env_rollout_complete: true`. A second case: 11 environments → `env_rollout_complete: false` for every split. A third: the second environment's page returns 500 → `false`.
- [ ] **Step 4:** implement in `readChanges` (same objects as `recordFlagChange`; environment-count cap check uses the unsliced list length); pass; commit `feat(gateway): Split per-environment rollout state (Phase 8 S2d)`.

### Task 2: Judge Split

**Files:**
- Modify: `packages/gateway/src/flags/stale-flags.ts` (`judgeSplit`, a `case "split"` in `judgeFlag`)
- Create: `packages/gateway/src/flags/stale-flags-split.test.ts`
- Modify: `packages/gateway/src/flags/stale-flags.test.ts` only where it pins Split as `cannot_judge` with no `env_rollout` (those rows stay `cannot_judge`; no change expected).

- [ ] **Step 1: failing tests:** the six verdicts above, plus Review Focus 3–4 at the judge level.
- [ ] **Step 2:** implement with literal metadata keys and lane-census comments; regenerate the census if needed; pass; commit.

### Task 3: Docs, preflight, review, PR

`docs/architecture.md` (the feature-flag reads section: Split state and the two rules), `docs/roadmap.md` (Wave 3 Split read row: per-environment state ✅), `docs/CHANGELOG.md`, `docs/cli-reference.md` (`nimbus flags` rule names), `.claude/commands/nimbus-file-map.md`, the user-guide briefing page if it lists rule names. `bun run preflight:fast` → PASS and the full `bun test packages/gateway/src packages/cli/src`. Final opus review, fix pass, PR `feat(gateway): Split flags judged from their per-environment state (Phase 8 S2d)`, auto-merge.
