# Flag Change Times (Unleash, Split, Flagsmith) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Unleash, Split and Flagsmith `feature_flag` items carry `metadata.updated_at`, so `nimbus cost why` lists their bound flag changes as it does LaunchDarkly's.

**Architecture:** Each sync makes the cheapest extra read its vendor offers (Split and Flagsmith: per-environment lists; Unleash: per-flag events for bound flags only) and passes a change map into its pure mapping, which writes `updated_at` (epoch ms or `null`) and `environments`. `agents/_lib/cost-why-query.ts` then selects all four services by binding and counts bound flags with no recorded time.

**Tech Stack:** Bun, TypeScript strict, `bun:test`, `Bun.serve` fake servers, bun:sqlite.

**Spec:** `docs/superpowers/specs/2026-11-30-flag-change-times-design.md` (branch `dev/asaf/phase7-cost-pack` only).

## Global Constraints

- Build branch `dev/asaf/flag-change-times` from `main`, worktree `.claude/worktrees/flag-change-times` (absolute path; run `bun install`). The spec and plan never land on `main`.
- No schema change, IPC method, invariant, HITL type, Tauri allowlist change or egress row.
- Every vendor GET goes through the sync's existing `connectorFetch` helper (`splitGet`, `fsGet`, `unGet`).
- `updated_at` is epoch milliseconds or `null`; never `lastSeenAt`, `createdAt`, `creationTime` or sync time.
- Sort with `codeUnitCompare` (`util/code-unit-compare.ts`), never bare `.sort()` or `localeCompare` for new ordering code (Sonar S2871).
- New files under 500 lines; baselined files (`assemble-sync-registrations.ts` 558, `flagsmith-sync.test.ts` 554) must not grow (`bun run audit:file-size`).
- `bun run preflight:fast` green, plus `bun run audit:lane-census` and the touched test files, before the PR.

## Review Focus

- A Split or Flagsmith environment whose list call fails: other environments still count, the flag keeps the latest time it did get; all failing → `updated_at: null` (Tasks 1, 2).
- An Unleash flag whose only events are non-changes (favourite, tag, `feature-potentially-stale-on`): `updated_at` is `null`, not that event's time (Task 3).
- Unleash bound flags past `UNLEASH_MAX_EVENT_LOOKUPS`: no request is sent for them and their `updated_at` is `null` (Task 3).
- A malformed `[ci.service.*]` block during sync: bindings read as `[]` (no event calls), the definitions still index (Task 3).
- A bound flag whose `updated_at` is `null` is counted in a gap line, never listed and never silently dropped (Task 4).

---

### Task 1: Split change times

**Files:**
- Create: `packages/gateway/src/connectors/flag-change.ts`
- Modify: `packages/gateway/src/connectors/split-sync.ts`, `packages/gateway/src/connectors/split-flag-mapping.ts`
- Test: `packages/gateway/test/integration/connectors/split-sync-fake-server.test.ts`, `packages/gateway/test/unit/connectors/unleash-split-flag-mapping.test.ts`, new `packages/gateway/src/connectors/flag-change.test.ts`

**Interfaces:**
- Produces (`flag-change.ts`):
  - `export interface FlagChange { readonly updatedAtMs: number | null; readonly environments: readonly string[] }`
  - `export function recordFlagChange<K>(map: Map<K, FlagChange>, key: K, environment: string, atMs: number | null): void`: adds `environment` (deduplicated, kept sorted by `codeUnitCompare`) and keeps the larger finite `atMs` (a `null` or non-finite never lowers or replaces a number).
- `SplitMappingContext` gains `readonly changes?: ReadonlyMap<string, FlagChange>` keyed by split name; `mapSplitToItem` writes `metadata.updated_at` (`changes.get(name)?.updatedAtMs ?? null`) and `metadata.environments` (`?? []`). `modifiedAt` is unchanged.
- New export `SPLIT_MAX_ENVIRONMENTS = 20`.

- [ ] **Step 1: Write failing tests**
  - `flag-change.test.ts`: `recordFlagChange keeps the latest time and a sorted unique environment list` (calls `("a","prod",5)`, `("a","dev",9)`, `("a","prod",null)`, `("a","prod",NaN)` → `{ updatedAtMs: 9, environments: ["dev","prod"] }`); `a null first time is replaced by a later number`.
  - Mapping test: `mapSplitToItem writes updated_at and environments from changes, null and [] without` .
  - Fake server: `reads each environment's definitions and records the latest lastUpdateTime per split`. Fixture: workspace `ws1`; `GET /environments/ws/ws1` → `[{id:"e1",name:"Production"},{id:"e2",name:"Staging"}]`; `GET /splits/ws/ws1/environments/e1?offset=0&limit=50` → `{objects:[{name:"checkout",lastUpdateTime:1000}],totalCount:1}`, e2 → `{objects:[{name:"checkout",lastUpdateTime:3000}],totalCount:1}`. Assert stored `metadata.updated_at === 3000`, `environments` `["Production","Staging"]`, and the requests carried `Bearer`.
  - Fake server: `a failing environment list leaves updated_at null and still indexes the split`; `a failing environment page keeps the times other environments gave`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/connectors/flag-change.test.ts packages/gateway/test/integration/connectors/split-sync-fake-server.test.ts packages/gateway/test/unit/connectors/unleash-split-flag-mapping.test.ts`; expected FAIL (missing module / `updated_at` undefined).
- [ ] **Step 3: Implement.** In `syncWorkspace`, BEFORE paging the split list: list environments (accept a bare array or `objects`, cap `SPLIT_MAX_ENVIRONMENTS`, skip entries without `id`, name falls back to id), then page `/splits/ws/{ws}/environments/{envId}` with the same `offset`/`limit=50`/`SPLIT_MAX_PAGES_PER_WORKSPACE`/`totalCount` stop rule, calling `recordFlagChange(changes, name, envName, lastUpdateTime)` (finite number only). Pass `changes` into `mapSplitToItem`. Bytes add to the totals.
- [ ] **Step 4: Run** the Step 2 command; expected PASS (existing tests in those files too: update their request-count assertions only where the new calls change them).
- [ ] **Step 5: Commit** `feat(gateway): record Split flag change times from per-environment definitions`.

### Task 2: Flagsmith change times

**Files:**
- Modify: `packages/gateway/src/connectors/flagsmith-sync.ts`, `packages/gateway/src/connectors/flagsmith-feature-mapping.ts`
- Test: create `packages/gateway/src/connectors/flagsmith-sync-change-times.test.ts` (the existing `flagsmith-sync.test.ts` is baselined and must not grow; reuse its fetch-stub pattern)

**Interfaces:**
- Consumes: `FlagChange`, `recordFlagChange` (Task 1).
- `FlagsmithMappingContext` gains `readonly changes?: ReadonlyMap<number, FlagChange>` keyed by feature `id`; `mapFlagsmithFeatureToItem` writes `metadata.updated_at` and `metadata.environments` (`null` / `[]` when absent or when the feature row has no numeric `id`).
- New exports `FLAGSMITH_MAX_ENVIRONMENTS = 20`, `FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT = 50`.

- [ ] **Step 1: Write failing tests** (`flagsmith-sync-change-times.test.ts`):
  - `records the latest feature-state updated_at per feature across environments`: `/projects/` → `[{id:7,name:"P"}]`; `/environments/?project=7` → `{results:[{api_key:"k1",name:"Production"},{api_key:"k2",name:"Development"}]}`; `/environments/k1/featurestates/?page=1` → `{results:[{feature:11,updated_at:"2026-11-20T10:00:00Z"}],next:"…page=2"}`, page 2 → `{results:[{feature:12,updated_at:"2026-11-21T00:00:00Z"}],next:null}`; k2 → `{results:[{feature:11,updated_at:"2026-11-25T08:00:00Z"}],next:null}`; features → `{results:[{id:11,name:"checkout"},{id:12,name:"search"}],next:null}`. Assert `checkout.updated_at === Date.parse("2026-11-25T08:00:00Z")`, `environments` `["Development","Production"]`; `search` only `["Production"]`.
  - `a refused feature-state list (404) leaves updated_at null and still indexes the feature`.
  - `stops at FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT pages` (a server that always returns `next`).
  - `a state with a non-numeric feature or unparseable updated_at is ignored`.
- [ ] **Step 2: Run** `bun test packages/gateway/src/connectors/flagsmith-sync-change-times.test.ts`; expected FAIL.
- [ ] **Step 3: Implement** in `syncProjectFeatures`, before the feature pages: `GET /environments/?project={id}` (via `extractArray`; entries need a string `api_key`; cap `FLAGSMITH_MAX_ENVIRONMENTS`), then per environment `GET /environments/{encodeURIComponent(api_key)}/featurestates/?page=N` following `next` up to the cap, `recordFlagChange(changes, feature, envName, Date.parse(updated_at))`. Feature-state rows with a non-null `identity` or `feature_segment` are skipped (the environment route already filters them; the guard costs nothing). Pass `changes` into the mapping. The `api_key` is an environment client key, not a secret, but it must not be logged.
- [ ] **Step 4: Run** Step 2 plus `bun test packages/gateway/src/connectors/flagsmith-sync.test.ts`; expected PASS (adjust only call-count expectations broken by the new calls).
- [ ] **Step 5: Commit** `feat(gateway): record Flagsmith flag change times from environment feature states`.

### Task 3: Unleash change times for bound flags

**Files:**
- Modify: `packages/gateway/src/connectors/unleash-sync.ts`, `packages/gateway/src/connectors/unleash-feature-mapping.ts`, `packages/gateway/src/connectors/flag-syncables.ts`, `packages/gateway/src/platform/assemble-sync-registrations.ts` (baselined at 558: reclaim the lines you add), `packages/gateway/src/platform/assemble/scheduler-mesh.ts`
- Test: `packages/gateway/test/integration/connectors/unleash-sync-fake-server.test.ts`, `packages/gateway/test/unit/connectors/unleash-split-flag-mapping.test.ts`

**Interfaces:**
- Consumes: `FeatureFlagBinding` (`metrics/dora-config.ts`).
- `UnleashSyncableOptions` gains `readonly flagBindings?: () => readonly FeatureFlagBinding[]` (absent → no event calls).
- `registerFlagSyncables(scheduler, ensurePhase3BundleRunning, flagBindings?: () => readonly FeatureFlagBinding[])`; `ConnectorMeshSyncableOptions` gains `flagBindings?`; `scheduler-mesh.ts` passes `() => loadServiceConfigsOrEmpty(paths.configDir, warn).flatMap((c) => c.featureFlags)` with `warn` going to `syncLogger.warn`.
- `UnleashMappingContext` gains `readonly changedAtMs?: ReadonlyMap<string, number | null>` keyed by flag name; the mapping writes `metadata.updated_at` (`?? null`) and `metadata.environments` (names from the row's `environments[].name` when present, sorted with `codeUnitCompare`, else `[]`).
- New exports `UNLEASH_MAX_EVENT_LOOKUPS = 200` and `UNLEASH_CHANGE_EVENT_TYPES: ReadonlySet<string>` = `feature-created`, `feature-updated`, `feature-metadata-updated`, `feature-variants-updated`, `feature-environment-variants-updated`, `feature-strategy-update`, `feature-strategy-add`, `feature-strategy-remove`, `strategy-order-changed`, `feature-environment-enabled`, `feature-environment-disabled`, `feature-archived`, `feature-revived`, `feature-type-updated`, `feature-project-change`, `feature-dependency-added`, `feature-dependency-removed`, `feature-dependencies-removed`, `feature-payload-schema-updated`, `feature-payload-schema-deleted`, `feature-completed`, `feature-uncompleted`.

- [ ] **Step 1: Write failing tests** (fake server):
  - `fetches events only for bound flags and records the newest change event`: project `web` with flags `checkout`, `search`; binding `[{service:"unleash",project:"web",flag:"checkout"}]`; `/api/admin/events/checkout` → `{version:1,events:[{type:"feature-environment-enabled",createdAt:"2026-11-20T10:00:00Z"},{type:"feature-favorited",createdAt:"2026-11-29T00:00:00Z"},{type:"feature-strategy-update",createdAt:"2026-11-22T00:00:00Z"}]}`. Assert `checkout.updated_at === Date.parse("2026-11-22T00:00:00Z")`, `search.updated_at === null`, and no request for `/events/search`.
  - `a project binding fetches events for every flag in that project, none for other projects`.
  - `only non-change events leave updated_at null`; `a failing events call leaves that flag null and the others intact`.
  - `stops at UNLEASH_MAX_EVENT_LOOKUPS; flags past it send no request and stay null` (set the cap via a 201-flag fixture).
  - `no flagBindings option sends no events request` (existing tests keep passing unchanged).
  - `lastSeenAt is never used as updated_at` (mapping unit test: a row with `lastSeenAt` and no change map → `updated_at: null`).
- [ ] **Step 2: Run** `bun test packages/gateway/test/integration/connectors/unleash-sync-fake-server.test.ts packages/gateway/test/unit/connectors/unleash-split-flag-mapping.test.ts`; expected FAIL.
- [ ] **Step 3: Implement.** Read `options.flagBindings?.()` once per pass inside a try/catch (a throw → `[]`, logged once). After a project's features are extracted, pick the names to look up: a flag binding for that project → that name if present in the list; a project binding → every name in the list; deduplicate, keep list order, stop at the remaining pass-wide `UNLEASH_MAX_EVENT_LOOKUPS` budget. For each, `unGet(ctx, creds, "/events/" + encodeURIComponent(name))`, newest `Date.parse(createdAt)` over events whose `type` is in `UNLEASH_CHANGE_EVENT_TYPES` (ordering is unspecified, so take the max), `null` when none or on a non-ok outcome. Wire the option through the three assembly files.
- [ ] **Step 4: Run** Step 2, plus `bun test packages/gateway/src/platform` and `bun run audit:file-size`; expected PASS.
- [ ] **Step 5: Commit** `feat(gateway): record Unleash change times for bound flags from their event history`.

### Task 4: `nimbus cost why` reads all four services; docs and close-out

**Files:**
- Modify: `packages/gateway/src/agents/_lib/cost-why-query.ts`, `packages/gateway/src/agents/_lib/cost-why-query.test.ts`
- Docs: `docs/cli-reference.md` (§ Flag changes (D8) and the `feature_flags` config row: state the project part per service — LaunchDarkly project key, Unleash project id, Split workspace id, Flagsmith numeric project id — and drop "parse but show no changes"), `docs/architecture.md` (the slice 14 paragraph), `docs/roadmap.md` (tick the Phase 7 *Flag change times* row with a dated note, remove the D8 gap clause from the cost-to-change join row, add a dated note to the GCP FOCUS row that it is still Preview as of 2026-11-30), `docs/CHANGELOG.md` (dated entry), the CLAUDE.md + GEMINI.md Phase 7 status line (11b, 12a, 12b and 15 shipped; this row shipped) — per the update-core-docs rule.

**Interfaces:**
- `CostChangeFlag.service` becomes `FeatureFlagService`.
- New exports `COST_WHY_FLAG_UNKNOWN = (n: number) => string` producing (exact copy: `"1 bound flag has no recorded change time"`, `"3 bound flags have no recorded change time"`) and `COST_WHY_FLAGSMITH_OVERRIDES = "Flagsmith segment and identity override changes are not included"`.

- [ ] **Step 1: Update tests.** Replace `non-LaunchDarkly bindings show a stated gap…` with: `lists bound Unleash, Split and Flagsmith flags beside LaunchDarkly, newest first` (each `flag(...,{service})`, assert `service` per row); `a binding matches only its own service` (an `unleash` item never matches a `split` binding with the same project); `bound flags with null updated_at are counted, not listed` (two null → gap `"2 bound flags have no recorded change time"`); `a flagsmith binding adds the override sentence; others do not`; `the LaunchDarkly-only gap is gone`. Keep every existing LaunchDarkly test passing.
- [ ] **Step 2: Run** `bun test packages/gateway/src/agents/_lib/cost-why-query.test.ts`; expected FAIL.
- [ ] **Step 3: Implement.** `selectFlags` builds one clause per binding: `(i.service = ? AND <existing external_id clause>)` over `i.type = 'feature_flag'` (drop the fixed `i.service = 'launchdarkly'`), selecting `i.service`; a second query with the same clauses counts bound items whose `updated_at` is not an integer/real. `COST_WHY_FLAG_LATEST_ONLY` applies whenever any binding exists. Update the `lane-census` comments to the four services and run `bun run audit:lane-census` (all four writers now emit `updated_at` and `environments`).
- [ ] **Step 4: Run** Step 2, `bun test packages/gateway/src/ipc packages/cli/src/commands` (cost-why RPC and CLI render), then `bun run preflight:fast` and `bun run audit:doc-refs`; expected PASS.
- [ ] **Step 5: Commit** `feat(gateway): nimbus cost why lists Unleash, Split and Flagsmith flag changes`, then open the PR `feat: flag change times for Unleash, Split and Flagsmith in nimbus cost why (Phase 7)` with auto-merge.

## Antigravity review fixes (2026-11-30, APPROVED WITH FIXES; all seven verified and binding)

1. Task 2: `flagsmith-sync.test.ts` (baselined 554) has fetch stubs whose fallback branch counts every other URL as a feature page; the new `/environments/` calls break `pagesFetched` assertions. Fix those stubs while reclaiming lines in the same file so it stays ≤ 554.
2. Task 3: `scheduler-mesh.ts` is 490 lines (limit 500): the `flagBindings` wiring uses the existing imports and `(m) => syncLogger.warn(m)`, in at most 4 lines.
3. Task 4: the unknown-time count must not lose rows where `json_type` is NULL: predicate `(json_type(i.metadata, '$.updated_at') IS NULL OR json_type(i.metadata, '$.updated_at') NOT IN ('integer','real'))` (an invalid `metadata` counts as unknown too), with no window filter.
4. Task 4: `FlagRow` gains `service: FeatureFlagService`; the mapped flag uses `service: r.service`.
5. Task 3: add a `registerFlagSyncables` test that the `flagBindings` it receives reaches the Unleash syncable (an events request happens for a bound flag).
6. Task 3: `unleash-feature-mapping.ts` imports `codeUnitCompare` from `../util/code-unit-compare.ts`.
7. Review Focus additions, each pinned by a test in its task: the Flagsmith override sentence appears only with a Flagsmith binding (T4); the LaunchDarkly-only gap is gone (T4); no events request for an unbound Unleash flag (T3); the environment caps `SPLIT_MAX_ENVIRONMENTS`, `FLAGSMITH_MAX_ENVIRONMENTS` and `FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT` stop requests (T1, T2).
