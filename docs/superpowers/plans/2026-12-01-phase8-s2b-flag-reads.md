# Phase 8 S2b — Feature-Flag Reads: Segments, Experiments, Environments, Flagsmith State, Statsig — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Index LaunchDarkly segments and experiments, Flagsmith environments, segments and per-environment on/off, and Statsig gates, dynamic configs and experiments, all read-only, so `nimbus flags`, the briefing's stale check and `nimbus ask` see them.

**Architecture:** Gateway-only. The LaunchDarkly and Flagsmith syncs already call their REST APIs from the gateway (`connectorFetch`); each gains a second, optional pass in a new module, every request wrapped in `optionalRead` so a failed or thrown read never stops flag indexing. Statsig is a new gateway-only read connector modelled on Backstage (S1c). The writes in spec § S2 (LaunchDarkly environment override and kill switch, Split kill switch) are slice S2c (two repositories: write rows run through connector MCP tools).

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S2 (Reads); owner rulings P8-3 and P8-6.

## Global Constraints

- Branch `dev/asaf/phase8-s2b` off `origin/main` after S1c merges (it touches the same registration sites); worktree `.claude/worktrees/phase8-s2b`.
- **Correction to the spec (recorded):** "Reads (both repos)" → gateway only, as for S1b and S1c.
- **P8-6 (owner ruling) in this slice:** Flagsmith per-environment on/off (`env_states`), already fetched by `readChanges` and discarded, is indexed and joins the `on-everywhere-unchanged` rule. **Split per-environment state is deferred to a named slice S2d** (recorded): Split has treatments per environment, not a boolean, so "on everywhere" needs its own mapping and API research (`/internal/api/v2/splits/ws/{ws}/environments/{env}`); until then Split stays in the briefing's "cannot be judged" count as today. Unleash is already judged by its own `stale` marker.
- Read-only. No HITL type, no write row. Statsig `gate.update` / `experiment.publish` stay unbuilt (spec bound).
- New item types: `segment` (LaunchDarkly, Flagsmith), `experiment` (LaunchDarkly, Statsig), `environment` (Flagsmith); Statsig gates and dynamic configs are `feature_flag` (`metadata.kind` `gate` / `dynamic_config`). Never store a Flagsmith environment `api_key`: items are keyed by environment `id`.
- **Pruning (never on doubt):** a pass prunes a type only after a complete, validated read; the inputs it depends on carry a completeness flag. LaunchDarkly: the project's flag pages read completely (no error, no page cap) AND its environment list is non-empty AND within the 10-environment cap (keys sorted before slicing) AND every segment/experiment page validated (`Array.isArray(items)`) — prune per type with `externalIdPrefix` `${project}:`. Flagsmith: `listEnvironments` returns `complete` (every page ok and validated as a bare array — Flagsmith v1 returns one — or `{ results: [...] }`, `{}` and other shapes rejected; no cap hit; no environment skipped for a missing name or key), threaded from `syncProjectFeatures` (no second fetch); environments prune per project only when `complete`; segments per project when their own pages are complete. Statsig: `replaceItemSet("feature_flag", gateIds, { externalIdPrefix: "gate:" })` when gates read completely, `{ externalIdPrefix: "dynamic_config:" }` for configs, `replaceItemSet("experiment", ids)` for experiments.
- Caps: 10 environments per project, 10 pages per list, page size 50 (LaunchDarkly; its default is 20) or 100. Every request has a 30 s timeout.
- LaunchDarkly: the new calls send `LD-API-Version: 20240415`; the existing flag call is unchanged. Environment keys come from the flag summaries read in the same run.
- Statsig: base `https://statsigapi.net`, headers `STATSIG-API-KEY` and `STATSIG-API-VERSION: 20240601`; Vault key `statsig.api_key`; the auth handler accepts `personalAccessToken`, `token` or `apiKey`; rate limit 60/min burst 10. Pagination is read defensively (its shape is not documented): from `page=1`, `limit=100`; stop when `data` is shorter than the limit, or `pagination.nextPage` is null/absent, or 10 pages (then no prune).
- Stale check: new verdict arm `not_applicable` (a Statsig dynamic config or experiment-backed item: never judged, never counted as "cannot be judged"); rule `statsig-stale` for a gate whose Statsig `type` is `STALE`; other Statsig gates are `cannot_judge` (no per-environment data). Flagsmith flags with a non-empty boolean `env_states` enter `on-everywhere-unchanged`; a Flagsmith flag without one stays `cannot_judge`, never `fresh`.
- `statsig` joins `FeatureFlagService` (`metrics/dora-config.ts`) and `FLAG_SERVICES` (`config/service-config-toml.ts`, and its error text) so `feature_flags = ["statsig:gate:<id>"]` parses; and `SECTION_SERVICES.flags` in `agents/_lib/briefing-sources.ts`.
- Lane-census comments gain `statsig` only on keys Statsig writes (`updated_at`, `archived`, `kind`, `statsig_type`); the `environments` comments keep their four services; `flagsmith` joins the `env_states` comment.
- Baselined test files `launchdarkly-sync.test.ts` and `flagsmith-sync.test.ts` never grow: new tests go in new files. `ipc/connector-rpc-handlers/auth.ts` never grows: the Statsig handler lives in `auth-statsig.ts`, and the two lines its import and map entry add are offset in the same file.
- Error text is fixed strings, never a response body.

## Review Focus

1. **A segment or experiment endpoint that 403s, 404s or throws** — the flags still index; no prune for that project. (Tasks 1, 2.)
2. **A failed flag read, an empty environment list, or more than 10 environments** — no segment/experiment prune for that project. (Task 1.)
3. **Flagsmith environments read failing or capped** — no environment prune. (Task 2.)
4. **Statsig configs capped while gates complete** — gates prune under `gate:` only; configs untouched. (Task 3.)
5. **A Statsig-only user's briefing and `nimbus flags list`** — the flags section has a source, stale gates appear, dynamic configs are listed (with their kind) but never judged. (Task 4.)

---

### Task 1: LaunchDarkly segments and experiments

**Files:** Create `connectors/launchdarkly-segments.ts` (+ test). Modify `connectors/launchdarkly-sync.ts` (`syncProjectFlags` returns `complete` and the sorted environment keys; call the pass), `index/item-set-store.ts` (`launchdarkly: ["segment", "experiment"]`).

**Interfaces:**
- `runLaunchdarklySegmentPass(ctx, deps: { base: string; token: string; projects: readonly { key: string; environments: readonly string[]; flagsComplete: boolean }[]; fetchFn?: FetchFn }): Promise<{ upserted: number; deleted: number }>` — per project, per environment (first 10 of the sorted keys): `GET /api/v2/segments/{p}/{e}?limit=50&offset=N` and `GET /api/v2/projects/{p}/environments/{e}/experiments?limit=50&offset=N&lifecycleState=active`, each through `optionalRead(() => connectorFetch(...))` with `Authorization: <token>` and `LD-API-Version: 20240415`. A page whose body has no `items` array is a failure. Stop at a short page or 10 pages (incomplete).
- Segment item: `type "segment"`, `externalId` `${project}:${env}:${key}`, metadata `{ key, name, project_key, environment_key, tags, unbounded, included_count, excluded_count, rule_count, created_at, updated_at }` (counts from `_unboundedMetadata` when unbounded; no member keys).
- Experiment item: `type "experiment"`, `externalId` `${project}:${env}:${key}`, metadata `{ key, name, project_key, environment_key, status, flags, hypothesis, started_at, ended_at, created_at, archived }`.
- [ ] **Step 1: Failing tests** (new file): two environments indexed; unbounded counts; the header sent; a 403 on experiments keeps segments and prunes no experiment; a thrown fetch on segments does not fail the sync; a failed flag read, an empty environment list, or 11 environments prune nothing; a second complete run prunes a vanished segment; no member key stored; a `{}` page body is a failure.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors/launchdarkly`).
- [ ] **Step 5: Commit** — `feat(gateway): index LaunchDarkly segments and experiments (Phase 8 S2b)`

### Task 2: Flagsmith environments, segments and per-environment state

**Files:** Create `connectors/flagsmith-catalog.ts` (+ test). Modify `connectors/flagsmith-sync.ts` (`listEnvironments` keeps `id`, `name`, `description` and returns `complete`; `readChanges` keeps each feature state's `enabled` per environment name; the mapping writes `env_states`), `connectors/flagsmith-feature-mapping.ts` (`env_states: Record<envName, boolean>` only when (a) the project's environments read `complete` with at least one environment, (b) every environment's `/featurestates/` pages returned ok, validated as a bare array or `{ results: [...] }`, without hitting the page cap, and (c) every environment supplied a boolean `enabled` for that feature; otherwise omitted), `index/item-set-store.ts` (`flagsmith: ["environment", "segment"]`).

**Interfaces:**
- `runFlagsmithCatalogPass(ctx, deps: { base: string; token: string; projects: readonly { id: number; name: string; environments: readonly { id: number; name: string; description: string | null }[]; environmentsComplete: boolean }[]; fetchFn?: FetchFn })`.
- Environment item: `type "environment"`, `externalId` `${projectId}:${envId}`, metadata `{ id, name, description, project_id, project_name }` — never `api_key`.
- Segment item: `GET /api/v1/projects/{id}/segments/?page_size=100&page=N&include_feature_specific=false` through `optionalRead`; `type "segment"`, `externalId` `${projectId}:${segmentId}`, metadata `{ id, name, description, project_id, rule_count, created_at, updated_at }`.
- [ ] **Step 1: Failing tests** (new file): environments by id with no `api_key` anywhere in the item row; a failed or capped environments read prunes no environment; segments with `include_feature_specific=false`; a failed segments read keeps flags and previous segments; prune after a complete run; a feature's `env_states` from its feature states; `env_states` omitted when the environments read was capped (11 environments), failed, skipped an unnamed environment, a feature-states page was `{}` or capped, or an environment gave no boolean for the feature; a bare-array environments response counts as complete.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors/flagsmith`).
- [ ] **Step 5: Commit** — `feat(gateway): index Flagsmith environments, segments and per-environment state (Phase 8 S2b)`

### Task 3: The Statsig connector

**Files:** Create `connectors/statsig-sync.ts` (+ test), `ipc/connector-rpc-handlers/auth-statsig.ts` (+ test). Modify the registration sites as S1c did: `connectors/connector-catalog.ts`, `connectors/connector-secrets-manifest.ts` (`statsig: ["statsig.api_key"]`), `catalog/connector-catalog-meta.ts` (`feature-flags`), `connectors/connector-oauth-unsupported.ts`, `sync/rate-limiter.ts`, `connectors/credential-probe.ts` (`GET https://statsigapi.net/console/v1/gates?limit=1`, both headers; same-origin fetch), `connectors/flag-syncables.ts`, `ipc/connector-rpc-handlers/auth.ts` (map entry, offset), CLI `auth-appliers*.ts` (`--token`, env `NIMBUS_STATSIG_API_KEY`/`STATSIG_API_KEY`), `extensions/connector-requirements.ts`, `index/item-set-store.ts` (`statsig: ["feature_flag", "experiment"]`).

**Interfaces:**
- `createStatsigSyncable(options?: { fetchImpl?: FetchFn }): Syncable` — reads gates, dynamic configs and experiments (defensive pagination), validates `Array.isArray(data)` per page (else a fixed error, nothing written), accumulates, then one `writeBatch`: upsert all; prune per the Global Constraints. Gate/config: `type "feature_flag"`, `externalId` `gate:<id>` / `dynamic_config:<id>`, metadata `{ kind, id, name, description, enabled, statsig_type, type_reason, tags, created_at, updated_at, archived }`; experiment: `type "experiment"`, `externalId` `<id>`, metadata `{ id, name, status, hypothesis, tags, created_at, updated_at }`. No creator/modifier e-mails stored. URL: `permalink` when it is an https `console.statsig.com` URL, else null. 401/403 → `UnauthenticatedError`; 429 → `RateLimitError` with `Retry-After`.
- [ ] **Step 1: Failing tests**: pages then a short page; `pagination.nextPage: null` stops; endless pagination stops at 10 pages with no prune; configs capped while gates complete prunes gates only; HTML/`{}` → error, previous items kept; 401; headers; no e-mail in any stored row; the auth handler (probe, stores `statsig.api_key`, accepts the three field names, refuses an empty key) and the probe; the registration sites' exact-set tests.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors packages/gateway/src/ipc/connector-rpc-handlers packages/gateway/src/catalog packages/gateway/src/sync packages/cli/src/commands/connector packages/gateway/src/security-invariants`).
- [ ] **Step 5: Commit** — `feat(gateway): read-only Statsig connector (Phase 8 S2b)`

### Task 4: The stale check, `nimbus flags` and the briefing

**Files:** Modify `flags/stale-flags.ts` (verdict `not_applicable`; rule `statsig-stale`; Flagsmith with `env_states` into `on-everywhere-unchanged`), `ipc/flags-rpc.ts` (`FlagView.kind?: string`), CLI `commands/flags.ts` (kind column; the "nothing indexed" check uses the flag list too; the hint names `statsig`), `metrics/dora-config.ts` + `config/service-config-toml.ts` (`statsig` flag service), `agents/_lib/briefing-sources.ts` (`SECTION_SERVICES.flags` + `statsig`), `agents/_lib/briefing-flags-section.ts` (the cannot-judge note names the services from `report.cannotJudge`, not "Flagsmith/Split"), the lane-census comments per the Global Constraints.
- [ ] **Step 1: Failing tests**: a `STALE` Statsig gate is stale (`statsig-stale`); a `PERMANENT` gate is `cannot_judge`; a dynamic config is `not_applicable` and in no count; a Flagsmith flag on in every environment and unchanged past the threshold is stale (`on-everywhere-unchanged`); `nimbus flags list` shows a Statsig config with its kind when it is the only item; a Statsig-only briefing has a flags section; the cannot-judge note names the right services; `feature_flags = ["statsig:gate:x"]` parses.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/flags packages/gateway/src/ipc/flags-rpc.test.ts packages/gateway/src/agents packages/gateway/src/config packages/cli/src/commands/flags.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): Statsig and Flagsmith state in the stale check and nimbus flags (Phase 8 S2b)`

### Task 5: Docs and preflight

`docs/architecture.md`, `docs/cli-reference.md` (`nimbus connector auth statsig`, Vault key, `nimbus flags` kinds, rules `statsig-stale` and Flagsmith in `on-everywhere-unchanged`), `docs/roadmap.md` (LaunchDarkly segments/experiments, Flagsmith environments/segments/state, Statsig read rows ✅; S2c writes and S2d Split state open), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`. Record the follow-up found in research: the Flagsmith sync sends `Authorization: Token <key>` (user token); an organisation API key needs `Api-Key <key>` — a separate fix. `bun run preflight:fast` → PASS, plus the wider `bun test packages/gateway/src/security-invariants packages/gateway/src/agents`; PR `feat: feature-flag reads — segments, experiments, environments, Flagsmith state and Statsig (Phase 8 S2b)`, auto-merge.

## Review record

Antigravity round 1: eight BINDING findings, all applied — completeness flags for Flagsmith environment and LaunchDarkly segment/experiment pruning (failed flag reads, empty or capped environment lists, unvalidated pages); Statsig pruning by `externalIdPrefix`; `optionalRead` around every optional request; a `not_applicable` verdict and `nimbus flags` rendering for Statsig dynamic configs; Statsig in the briefing's flags section and the cannot-judge note; `statsig` in `FeatureFlagService` / `FLAG_SERVICES` and lane-census comments on the keys Statsig writes; P8-6 — Flagsmith per-environment state indexed here, Split's deferred to S2d with the reason.

Antigravity round 2: three BINDING findings, all applied — `SECTION_SERVICES` lives in `briefing-sources.ts`; Flagsmith's environments list is a bare array in v1, accepted alongside `{ results }`; `env_states` written only when the environment list is complete and every environment's feature states were read and gave a boolean, otherwise the flag stays `cannot_judge`.
