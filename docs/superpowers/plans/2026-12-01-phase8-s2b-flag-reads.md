# Phase 8 S2b — Feature-Flag Reads: Segments, Experiments, Environments, Statsig — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Index LaunchDarkly segments and experiments, Flagsmith environments and segments, and Statsig gates, dynamic configs and experiments, all read-only, so flags, the briefing's stale check and `nimbus ask` see them.

**Architecture:** Gateway-only. The LaunchDarkly and Flagsmith syncs already call their REST APIs from the gateway (`connectorFetch`); each gains a second, optional pass in its own new module, so a failed segment read never stops flag indexing. Statsig is a new gateway-only read connector modelled on Backstage (S1c): no MCP server, no `nimbus-mcp-servers` release. The writes in spec § S2 (LaunchDarkly environment override and kill switch, Split kill switch) are a separate two-repository slice (S2c), because write rows run through connector MCP tools.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S2 (Reads); owner rulings P8-3 and P8-6.

## Global Constraints

- Branch `dev/asaf/phase8-s2b` off `origin/main` (it touches no file S1c/S1d change except `sync/rate-limiter.ts`, `connector-catalog.ts`, the manifests and the census exemptions, so it waits for S1c to merge or is rebased onto it); worktree `.claude/worktrees/phase8-s2b`.
- **Correction to the spec (recorded):** "Reads (both repos)" → gateway only, as for S1b and S1c. Split and Unleash reads are already complete (change times shipped); nothing for them here.
- Read-only. No HITL type, no write row. Statsig `gate.update` / `experiment.publish` stay unbuilt (spec bound).
- New item types: `segment` (LaunchDarkly, Flagsmith), `experiment` (LaunchDarkly, Statsig), `environment` (Flagsmith); Statsig gates and dynamic configs are `feature_flag` (`metadata.kind` `gate` / `dynamic_config`). Never store a Flagsmith environment `api_key` (the existing sync's rule): items are keyed by the environment `id`.
- Every new pass is optional and bounded, and a failed or cut-short read writes what it read but never deletes: pruning (`replaceItemSet` with `externalIdPrefix` per project) happens only after a complete, validated read of that project. Caps: 10 environments per project, 10 pages per list, 100 items per page (LaunchDarkly segments `limit=50`, the API default being 20).
- LaunchDarkly: the new calls send `LD-API-Version: 20240415` (stable pagination); the existing flag call is unchanged. Environment keys come from the flag summaries already read in the same run (the `environments` map of each flag), so no new environments endpoint is needed.
- Statsig: base `https://statsigapi.net`, header `STATSIG-API-KEY`, `STATSIG-API-VERSION: 20240601`; Vault key `statsig.api_key`; rate limit 60/min burst 10. Pagination is read defensively because its shape is not documented: page from `page=1` with `limit=100`, stop when `data` is shorter than the limit, or `pagination.nextPage` is null or absent, or 10 pages.
- Stale check (P8-6, "where the data exists"): a Statsig gate whose Statsig `type` is `STALE` is stale under a new rule `statsig-stale`; Statsig gives no per-environment on/off, so no other Statsig verdict. Dynamic configs and experiments are not judged.
- The lane-census comments that list `service=launchdarkly,flagsmith,split,unleash` on `feature_flag` gain `statsig` (`flags/stale-flags.ts`, `ipc/flags-rpc.ts`, `agents/_lib/cost-why-query.ts`).
- Baselined test files `launchdarkly-sync.test.ts` and `flagsmith-sync.test.ts` never grow: new tests go in new files. `ipc/connector-rpc-handlers/auth.ts` never grows: the Statsig handler lives in `auth-statsig.ts`, and the two lines its import and map entry add are offset in the same file.
- Bounded error text: fixed strings, never a response body (a body can echo the key).

## Review Focus

1. **A segment or experiment endpoint that 403s (plan without Experimentation) or 404s** — the flags still index and the pass records nothing for that project; no prune. (Tasks 1, 2.)
2. **A deleted segment upstream** — gone after the next complete read of its project; kept when that read failed or was capped. (Tasks 1–3.)
3. **Flagsmith segment list with `include_feature_specific`** — only project segments (`include_feature_specific=false`). (Task 2.)
4. **Statsig pagination that never ends** — stops at 10 pages, no prune. (Task 3.)
5. **A Statsig gate in the briefing** — stale only when Statsig itself says `STALE`; any other gate is neither stale nor counted as unverifiable noise beyond the existing "cannot be judged" count. (Task 4.)

---

### Task 1: LaunchDarkly segments and experiments

**Files:** Create `connectors/launchdarkly-segments.ts` (+ test). Modify `connectors/launchdarkly-sync.ts` (call the pass after the flag pages with the project keys and the environment keys seen in the flag summaries), `index/item-set-store.ts` (`launchdarkly: ["segment", "experiment"]`).

**Interfaces:**
- `runLaunchdarklySegmentPass(ctx, deps: { base: string; token: string; projects: readonly { key: string; environments: readonly string[] }[]; fetchFn?: FetchFn }): Promise<{ upserted: number; deleted: number }>` — per project, per environment (≤10): `GET /api/v2/segments/{p}/{e}?limit=50&offset=N` and `GET /api/v2/projects/{p}/environments/{e}/experiments?limit=50&offset=N&lifecycleState=active`, both with `Authorization: <token>` and `LD-API-Version: 20240415`, through `connectorFetch` (which takes the rate-limit token). Stop at a short page, `_links.next` absent, or 10 pages (truncated).
- Segment item: `type "segment"`, `externalId` `${project}:${env}:${key}`, title the name, metadata `{ key, name, project_key, environment_key, tags, unbounded, included_count, excluded_count, rule_count, created_at, updated_at (lastModifiedDate) }` (counts from `_unboundedMetadata` when `unbounded`, else array lengths; no member keys stored).
- Experiment item: `type "experiment"`, `externalId` `${project}:${env}:${key}`, metadata `{ key, name, project_key, environment_key, status (currentIteration.status or "not_started"), flags (keys of currentIteration.flags), hypothesis, started_at, ended_at, created_at, archived }`.
- Prune per type with `externalIdPrefix` `${project}:` only when every environment of that project read completely.
- [ ] **Step 1: Failing tests** (new file `launchdarkly-segments.test.ts`, fake fetch routing on URL): segments and experiments for two environments indexed with the fields above; an unbounded segment's counts; the `LD-API-Version` header sent; a 403 on experiments leaves segments indexed and prunes no experiment; a second complete run prunes a vanished segment; a capped run prunes nothing; no member key appears in any stored metadata.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors/launchdarkly`).
- [ ] **Step 5: Commit** — `feat(gateway): index LaunchDarkly segments and experiments (Phase 8 S2b)`

### Task 2: Flagsmith environments and segments

**Files:** Create `connectors/flagsmith-catalog.ts` (+ test). Modify `connectors/flagsmith-sync.ts` (widen `listEnvironments` to keep `id`, `name`, `description`; call the pass), `index/item-set-store.ts` (`flagsmith: ["environment", "segment"]`).

**Interfaces:**
- `runFlagsmithCatalogPass(ctx, deps: { base: string; token: string; projects: readonly { id: number; name: string; environments: readonly { id: number; name: string; description: string | null }[] }[]; fetchFn?: FetchFn })`.
- Environment item: `type "environment"`, `externalId` `${projectId}:${envId}`, metadata `{ id, name, description, project_id, project_name }` — never `api_key`.
- Segment item: `GET /api/v1/projects/{id}/segments/?page_size=100&page=N&include_feature_specific=false`, `type "segment"`, `externalId` `${projectId}:${segmentId}`, metadata `{ id, name, description, project_id, rule_count, created_at, updated_at }`.
- Prune per type per project (`externalIdPrefix` `${projectId}:`) only after a complete read.
- [ ] **Step 1: Failing tests** (new file): environments indexed by id with no `api_key` anywhere in the item row; segments with `include_feature_specific=false` in the URL; a failed segments read keeps flags and previous segments; prune after a complete run.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors/flagsmith`).
- [ ] **Step 5: Commit** — `feat(gateway): index Flagsmith environments and segments (Phase 8 S2b)`

### Task 3: The Statsig connector

**Files:** Create `connectors/statsig-sync.ts` (+ test), `ipc/connector-rpc-handlers/auth-statsig.ts` (+ test). Modify the registration sites as S1c did: `connectors/connector-catalog.ts` (id + 1 h interval), `connectors/connector-secrets-manifest.ts` (`statsig: ["statsig.api_key"]`), `catalog/connector-catalog-meta.ts` (`feature-flags`), `connectors/connector-oauth-unsupported.ts`, `sync/rate-limiter.ts`, `connectors/credential-probe.ts` (`GET https://statsigapi.net/console/v1/gates?limit=1` with both headers), `connectors/flag-syncables.ts` (register), `ipc/connector-rpc-handlers/auth.ts` (map entry, offset), CLI `auth-appliers*.ts` (`--token`, env `NIMBUS_STATSIG_API_KEY`/`STATSIG_API_KEY`), `extensions/connector-requirements.ts`, `index/item-set-store.ts` (`statsig: ["feature_flag", "experiment"]`).

**Interfaces:**
- `createStatsigSyncable(options?: { fetchImpl?: FetchFn }): Syncable` — reads gates, dynamic configs and experiments (defensive pagination above), validates `Array.isArray(data)` per page (else fixed error, nothing written), accumulates, then one `writeBatch`: upsert all; prune each type only when its list read completely. Gate/config item: `type "feature_flag"`, `externalId` `gate:<id>` / `dynamic_config:<id>`, metadata `{ kind, id, name, description, enabled (isEnabled), statsig_type (type), type_reason, tags, created_at, updated_at (lastModifiedTime), archived (archivedAt != null) }`; experiment: `type "experiment"`, `externalId` `<id>`, metadata `{ id, name, status, hypothesis, tags, created_at, updated_at }`. No creator/modifier e-mails stored. URL: the item's `permalink` when it is an https `console.statsig.com` URL, else null.
- 401/403 → `UnauthenticatedError`, 429 → `RateLimitError` with `Retry-After`.
- [ ] **Step 1: Failing tests**: two pages of gates then a short page; `pagination.nextPage: null` stops; a never-ending pagination stops at 10 pages with no prune; HTML/`{}` → error with previous items kept; 401; the headers sent; no e-mail in any stored row; the auth handler (probe, stores `statsig.api_key`, refuses an empty key) and the credential probe; the registration sites' exact-set tests.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/connectors packages/gateway/src/ipc/connector-rpc-handlers packages/gateway/src/catalog packages/gateway/src/sync packages/cli/src/commands/connector`).
- [ ] **Step 5: Commit** — `feat(gateway): read-only Statsig connector (Phase 8 S2b)`

### Task 4: Statsig in the stale check and `nimbus flags`

**Files:** Modify `flags/stale-flags.ts` (rule `statsig-stale`: `metadata.kind === "gate"` and `statsig_type === "STALE"`; other Statsig items not judged and counted with the existing "cannot be judged" count only if they are gates), `ipc/flags-rpc.ts` and `agents/_lib/cost-why-query.ts` (lane-census comments gain `statsig`; `nimbus flags list` shows Statsig gates and configs with their kind), the briefing's rule names list if it enumerates them, and the `nimbus flags` CLI if it filters by service.
- [ ] **Step 1: Failing tests**: a Statsig gate with `statsig_type: STALE` is stale with rule `statsig-stale`; a `PERMANENT` gate is not stale; a dynamic config is never judged; `nimbus flags list --stale` includes the stale gate.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/flags packages/gateway/src/ipc/flags-rpc.test.ts packages/cli/src/commands/flags.test.ts`).
- [ ] **Step 5: Commit** — `feat(gateway): Statsig's own stale verdict in the stale check (Phase 8 S2b)`

### Task 5: Docs and preflight

`docs/architecture.md` (flag reads section: segments, experiments, environments, Statsig, bounds), `docs/cli-reference.md` (`nimbus connector auth statsig`, Vault key, `nimbus flags` kinds, rule `statsig-stale`), `docs/roadmap.md` (LaunchDarkly segments/experiments, Flagsmith environments/segments, Statsig read rows ✅; S2c writes open), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`. Record the follow-up found in research: the Flagsmith sync sends `Authorization: Token <key>` (user token); an organisation API key needs `Api-Key <key>` — a separate fix with its own test, not in this slice. `bun run preflight:fast` → PASS; PR `feat: feature-flag reads — segments, experiments, environments and Statsig (Phase 8 S2b)`, auto-merge.
