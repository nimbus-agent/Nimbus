# Phase 8 S2a — Stale Flags and `nimbus flags`: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The morning briefing lists stale feature flags, and `nimbus flags list|show` reads the indexed flags with `--stale`, `--service`, `--environment` and `--json`, all from the local index.

**Architecture:** A pure rule module `flags/stale-flags.ts` classifies indexed `feature_flag` items per owner ruling P8-6. A small `[flags]` config loader supplies `stale_after_days`. The briefing gains a built-in `flags` section (not a watcher). A read-only IPC namespace `flags.list` / `flags.show` backs a new CLI command. Gateway + CLI only; no connector change (per-env indexing for Flagsmith/Split is a later S2 slice), no migration.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S2 and decisions P8-3, P8-6.

## Global Constraints

- Branch `dev/asaf/phase8-s2a` off `origin/main`; worktree `.claude/worktrees/phase8-s2a`; `bun install`.
- **The rule (P8-6), exactly:** with `N = stale_after_days` (default 90, valid 1..3650):
  - LaunchDarkly: stale `on-everywhere-unchanged` when `metadata.env_states` is a non-empty object whose every value is `true` AND numeric `metadata.updated_at` ≤ `now − N days`; stale `launchdarkly-temporary` when `metadata.temporary === true` AND `updated_at` ≤ `now − N days`. Both may fire; report each rule name.
  - Unleash: stale `unleash-stale` when `metadata.stale === true` (no time condition: the vendor already judged it).
  - Flagsmith and Split: never stale in this slice; each such flag counts as `cannotJudge` (reason `no_environment_state`).
  - Any vendor: a flag with `archived === true` (`is_archived` for Flagsmith) is excluded entirely (not stale, not counted). A LaunchDarkly flag without a numeric `updated_at` is `unverifiable` (counted, never stale, never fresh).
- Every list says what it could not judge: `cannotJudge` per vendor and `unverifiable` counts travel with every result (house honesty rule: an unmeasured flag is never reported as fresh).
- `agents/_lib/briefing-build.ts` (545) and `agents/_lib/briefing-queries.ts` (592) are in the size baseline and must not grow: whatever a task adds to either, it moves at least as many lines out in the same commit (a self-contained section builder or query into its own file under `agents/_lib/`, imported back).
- New files < 500 lines; no `any`; reads only (no `dbRun`); no egress, no model.
- The new IPC namespace `flags` is CLI-only: NOT added to the Tauri `ALLOWED_METHODS` (I7) and ADDED to `FORBIDDEN_OVER_LAN` (`ipc/lan-rpc.ts`) — CLI-only like `statuspage.*` (`oncall.*` is renderer-callable, so it is not the analogy).

## Review Focus

1. **A Flagsmith or Split flag that has been on for a year** — not listed as stale, and the output says N flags of that vendor could not be judged. (Task 1.)
2. **A LaunchDarkly flag on in two of three environments** — not stale by `on-everywhere-unchanged`. (Task 1.)
3. **A malformed `[flags] stale_after_days`** (0, negative, text) — falls back to 90 and `nimbus config explain` / the loader reports it; never clamps silently, never throws. (Task 2.)
4. **No flag connector configured** — the briefing section shows "not connected", never "No stale flags." (Task 3.)
5. **`--service <id>` for a service with no `feature_flags` binding, or an unknown id** — an explicit message (exit 1 for unknown), never an empty list that reads as "no flags". (Task 4.)

---

### Task 1: The stale rule

**Files:**
- Create: `packages/gateway/src/flags/stale-flags.ts`
- Test: `packages/gateway/src/flags/stale-flags.test.ts`

**Interfaces:**
- Produces:
  - `export type StaleRule = "on-everywhere-unchanged" | "launchdarkly-temporary" | "unleash-stale"`
  - `export type FlagRow = { readonly id: string; readonly service: string; readonly externalId: string; readonly title: string; readonly url: string | null; readonly metadata: Record<string, unknown> }`
  - `export type FlagVerdict = { readonly kind: "stale"; readonly rules: readonly StaleRule[] } | { readonly kind: "fresh" } | { readonly kind: "unverifiable" } | { readonly kind: "cannot_judge"; readonly reason: "no_environment_state" } | { readonly kind: "archived" }`
  - `export function judgeFlag(row: FlagRow, nowMs: number, staleAfterDays: number): FlagVerdict`
  - `export type FlagsReport = { readonly stale: readonly (FlagRow & { readonly rules: readonly StaleRule[] })[]; readonly fresh: number; readonly unverifiable: number; readonly cannotJudge: Readonly<Record<string, number>>; readonly archived: number }`
  - `export function selectFlagRows(db: Database, filter: { readonly bindings?: readonly FeatureFlagBinding[]; readonly environment?: string }): FlagRow[]` — `item.type = 'feature_flag'`; bindings reuse the clause shape of `cost-why-query.ts` `bindingClauses` (move that helper into `flags/flag-bindings.ts`, exported, and import it back into `cost-why-query.ts` — no behaviour change there); `environment` keeps rows whose `metadata.environments` array contains it. `bindings: []` (a service that binds nothing) returns `[]` immediately without building SQL — distinct from `bindings: undefined` (no binding filter); `bindingClauses([])` yields an empty clause that would be a syntax error.
  - `export function buildFlagsReport(rows: readonly FlagRow[], nowMs: number, staleAfterDays: number): FlagsReport`
- [ ] **Step 1: Failing tests** — one per rule and per non-stale verdict, with exact values: LD all-on, `updated_at = now − 91d`, N=90 → `stale ["on-everywhere-unchanged"]`; same at `now − 89d` → `fresh`; LD `{prod:true, staging:false}` at −200d → `fresh`; LD `{prod:true, staging:true, dev:false}` at −200d → `fresh` (Review Focus 2); LD `temporary: true` at −91d with mixed envs → `stale ["launchdarkly-temporary"]`; LD both conditions → both rules; LD no `updated_at` → `unverifiable`; LD `env_states: {}` → `fresh` (no environment is "on everywhere"); Unleash `stale: true` → `stale ["unleash-stale"]`; Unleash `stale: false` → `fresh`; a Flagsmith flag and a Split flag, each `default_enabled`/on with `updated_at = now − 365d` → `cannot_judge`, and `buildFlagsReport` records them under `cannotJudge.flagsmith` and `cannotJudge.split` (Review Focus 1); `archived: true` (LD) and `is_archived: true` (Flagsmith) → `archived`; `buildFlagsReport` counts match; `selectFlagRows` with `bindings: []` → `[]`; with a `launchdarkly:proj:flag` binding and a `launchdarkly:proj` (prefix) binding against seeded items; `environment` filter.
- [ ] **Step 2:** `bun test packages/gateway/src/flags` → FAIL (module not found).
- [ ] **Step 3:** Implement; move `bindingClauses` to `flags/flag-bindings.ts`.
- [ ] **Step 4:** `bun test packages/gateway/src/flags packages/gateway/src/agents/_lib/cost-why-query.test.ts` → all pass.
- [ ] **Step 5: Commit** — `feat(gateway): stale feature-flag rule over the local index (Phase 8 S2a)`

---

### Task 2: `[flags] stale_after_days`

**Files:**
- Create: `packages/gateway/src/config/flags-toml.ts` (+ `.test.ts`), modelled on `config/index-toml.ts` (frozen defaults, `parseIntDec`, fallback-and-report, `layeredConfigText`, `sectionFallbackSink(configDir, "flags")`).
- Modify: `packages/gateway/src/config/config-explain.ts` — register the loader.

**Interfaces:**
- Produces: `export type NimbusFlagsToml = { readonly staleAfterDays: number }`, `export const DEFAULT_NIMBUS_FLAGS_TOML: NimbusFlagsToml` (`{ staleAfterDays: 90 }`), `export function parseNimbusFlagsToml(raw: string, report?: (msg: string) => void): NimbusFlagsToml`, `export function loadNimbusFlagsFromConfigDir(configDir: string): NimbusFlagsToml`.
- [ ] **Step 1: Failing tests** — absent section → 90; `stale_after_days = 30` → 30; `0`, `-5`, `3651`, `"x"` → 90 and `report` called once naming the key; unknown key in `[flags]` reported, not thrown; registered in config explain (follow the existing explain test's pattern).
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/config/flags-toml.test.ts packages/gateway/src/config/config-explain.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): [flags] stale_after_days (Phase 8 S2a)`

---

### Task 3: Briefing section `flags`

**Files:**
- Create: `packages/gateway/src/agents/_lib/briefing-flags-section.ts` (the builder) + test.
- Modify: `config/briefing-toml.ts` (`BRIEFING_SECTIONS` gains `"flags"`, last), `agents/_lib/briefing-build.ts` (`BUILDERS`, `CAPS.flags = 10`, `EMPTY_COUNTS`), `agents/_lib/briefing-queries.ts` (`SECTION_SERVICES.flags = ["launchdarkly", "flagsmith", "split", "unleash"]`), `agents/_lib/briefing-types.ts` (`BriefingCounts.staleFlags`, and `BriefingBuildInput` gains `readonly staleAfterDays: number`), `briefing/briefing-store.ts` (`COUNT_KEYS` + `parseCounts`: a stored row written before this slice has no `staleFlags`; a key absent from the record reads as `0`, while a present non-finite value still rejects the row — otherwise every historical briefing's counts would read back as `null`), `briefing/briefing-toast.ts` (toast part), and the briefing input plumbing so the builder receives `staleAfterDays` from `loadNimbusFlagsFromConfigDir` (read per run in `briefing/briefing-runtime.ts`, never cached).
- Size rule: offset every line added to `briefing-build.ts` / `briefing-queries.ts` by moving a self-contained section builder (e.g. `chatSection` and `CHAT_UNAVAILABLE_TEXT`) / query out to its own file in the same commit; `bun run audit:file-size` must pass.

**Interfaces:**
- Consumes: `selectFlagRows`, `buildFlagsReport` (Task 1); `NimbusFlagsToml` (Task 2).
- Produces: `export function flagsSection(ctx: Ctx): SectionOut` (the same `Ctx`/`SectionOut` types the other builders use, exported from wherever they live today).

Rendering (pinned): title `Stale flags`; one row per stale flag, ordered by numeric `updated_at` ascending (oldest change first), flags with no `updated_at` (an Unleash `stale` flag can have none) after them, ties by title ascending; `link(title, url)` + ` - ` + the rule names joined by `, ` + ` (<service>)`; notes: `moreNote(total, CAPS.flags)` plus, when non-zero, `"<n> Flagsmith/Split flag(s) could not be judged: their per-environment state is not indexed yet."` and `"<n> flag(s) have no change time and were not judged."`; `emptyText: "No stale flags."` only when nothing was un-judgeable either, else `null` with the notes carrying the counts; counts `{ staleFlags: stale.length }`.
- [ ] **Step 1: Failing tests** — `briefing-store` reads back a stored row whose `counts_json` lacks `staleFlags` with `staleFlags: 0` (and still rejects `staleFlags: "x"`); not connected (no `sync_state` row for any flag service) → the shared not-connected block; one stale LD flag → one row naming `on-everywhere-unchanged`; only Split flags → no rows, note says N could not be judged, `emptyText` null; cap at 10 with the more-note; `staleFlags` count; the section is omitted when not in `input.sections`.
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents/_lib/briefing packages/gateway/src/briefing packages/gateway/src/config`), then `bun run audit:file-size`.
- [ ] **Step 5: Commit** — `feat(gateway): stale flags in the morning briefing (Phase 8 S2a)`

---

### Task 4: `flags.list` / `flags.show` and `nimbus flags`

**Files:**
- Create: `packages/gateway/src/ipc/flags-rpc.ts` (+ test), modelled on `ipc/oncall-now-rpc.ts` (strict params, unknown keys rejected, `dispatchByMethod`).
- Modify: `ipc/server/dispatchers/ops-rpcs.ts` (a `tryDispatchFlagsRpc` like `tryDispatchOncallNowRpc`), `ipc/server/dispatchers/phase4-router.ts` (chain), `ipc/server/dispatchers.ts` (import), `ipc/lan-rpc.ts` (`"flags"` in `FORBIDDEN_OVER_LAN`).
- Modify: `packages/gateway/src/security-invariants/i05-lan-method-allowlist.test.ts` — assert `flags.list` and `flags.show` are refused over LAN (triple rule: wiring + test + docs in one commit).
- Create: `packages/cli/src/commands/flags.ts` (+ test); Modify `cli/src/commands/registry.ts` (`COMMAND_NAMES`), `cli/src/commands/index.ts`, `cli/src/index.ts`, and whatever the CLI help/registry tests turn red.

**Interfaces:**
- `flags.list { stale?: boolean; service?: string; environment?: string; limit?: number (1..500, default 100) }` → `{ flags: Array<{ id, service, key: externalId, title, url, environments: string[], updatedAt: number | null, verdict: FlagVerdict["kind"], rules: StaleRule[] }>, report: { stale, fresh, unverifiable, cannotJudge, archived }, staleAfterDays: number }`. `--service` resolves through `loadServiceConfigsOrEmpty`: unknown id → RPC error `-32602 ERR_FLAGS_UNKNOWN_SERVICE`; known id with no `feature_flags` → `{ flags: [], report, staleAfterDays, note: "service <id> binds no feature flags ([ci.service.<id>] feature_flags)" }`.
- `flags.show { key: string }` (`<service>:<externalId>` or bare externalId; ambiguous bare key → `-32602 ERR_FLAGS_AMBIGUOUS` listing candidates) → `{ flag: …as above plus metadata env_states / temporary / stale / tags when present } | { flag: null }`.
- CLI: `nimbus flags list [--stale] [--service <id>] [--environment <env>] [--limit N] [--json]`, `nimbus flags show <key> [--json]`; human output is a table (key, service, verdict/rules, last change ISO or `unknown`), always followed by the report line (`N stale · N fresh · N not judged (Flagsmith N, Split N) · N no change time`); `show` of a missing key exits 1.
- [ ] **Step 1: Failing tests** — RPC: params validation (unknown key rejected, bad limit), `stale: true` filters to stale, unknown service error, service-without-bindings note, `show` found / missing / ambiguous; LAN: `checkLanMethodAllowed("flags.list")` refuses; CLI: arg parsing, table + report line, `--json` passthrough, unknown service exit 1, and `--service` for a service with no `feature_flags` prints the RPC's `note` (never an empty table that reads as "no flags") and exits 0 (Review Focus 5).
- [ ] **Step 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/ipc packages/cli/src/commands`).
- [ ] **Step 5: Commit** — `feat: nimbus flags list|show over the local index (Phase 8 S2a)`

---

### Task 5: Docs and preflight

`docs/cli-reference.md` (`nimbus flags`, `[flags]`), `docs/architecture.md` (stale rule + briefing section + `flags.*` IPC, CLI-only, LAN-forbidden), `docs/roadmap.md` (Wave 3: stale-flag watcher row — ✅ as a briefing section with the P8-6 bound; `nimbus flags` row ✅; LaunchDarkly/Flagsmith/Split/Unleash/Statsig rows stay open), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md` (`flags/`), `.claude/commands/nimbus-ipc.md` (the `flags` namespace). `bun run preflight:fast` → PASS; `git diff origin/main...HEAD --stat` shows no `docs/superpowers/`. Commit `docs: record Phase 8 S2a (stale flags, nimbus flags)`; PR `feat: stale feature flags in the briefing and nimbus flags (Phase 8 S2a)`, auto-merge.

## Review record

Antigravity round 1: six BINDING findings. Applied: historical briefing counts (`parseCounts` defaults an absent `staleFlags` to 0), the 2-of-3-environments test, the CLI no-bindings note test, the I5 enforcement test, empty-bindings short-circuit. Rejected with evidence: "`ipc/server/dispatchers.ts` does not exist" — it does, and imports `tryDispatchOncallNowRpc` at L56. Non-binding adopted: `BriefingBuildInput.staleAfterDays`, sort order with null last, the CLI-only analogy, explicit Flagsmith/Split 365-day test.
