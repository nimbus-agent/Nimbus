# Phase 8 S6 — `nimbus excellence`: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A built-in read-only agent answering "how are my services doing?" in one brief: the services in scope with their owners, the top 3 by recent change, a 4-metric DORA snapshot for each, the stale-flag count and the open-incident count — under 15 s, from the local index only.

**Architecture:** A standard built-in agent (`nimbus-agent-patterns`): `agents/excellence.ts` fans out lanes through `AgentCoordinator`, reusing existing calculators (`computeDoraMetrics`, `computeStatsSeries`, `buildFlagsReport`, `listRecords`, `buildServiceViews`), and emits through `emitBriefWithSynthesis`. It joins `AGENTS_RPC_HANDLERS`, the agent catalog, HTTP/ChatOps (derived) and the MCP tool list.

**Tech Stack:** Bun, TypeScript strict, `bun:sqlite`, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S6 (and its Q9 ruling).

## Global Constraints

- Branch `dev/asaf/phase8-s6` off `origin/main` after S2b merges (it reads S2b's verdicts); worktree `.claude/worktrees/phase8-s6`.
- Read-only: no write, no HITL type, no egress, no model inside the lanes (synthesis is the shared optional step).
- **Ruling (naming):** notifications `excellence.briefReady` / `excellence.briefError`, the convention every agent uses; the spec's `agents.excellence.briefReady` is read as that.
- **Ruling (fleet):** `FLEET_ELIGIBILITY` = `"deferred"` (reason: `fleet/fleet-digest-extractors.ts` is at its file-size cap; a fleet extractor is a later slice).
- **Ruling (desktop):** not added to the Tauri `ALLOWED_METHODS` (I7) in this slice; `agents.*` is LAN-admitted by default (I5 denylist) and it is read-only, like `agents.oncall`.
- **External surfaces:** HTTP `/v1/agents` and ChatOps follow from `EXTERNAL_AGENT_NAMES` (not excluded); MCP gets a `DEFS` entry in `packages/cli/src/mcp/agent-tools.ts`.
- **Scope:** `--service <id>` (one declared service), `--team <owner>` (declared services whose service-view owners match, `filterServiceViews({ownedBy})`), or neither (every declared service). Only declared services have a `ServiceConfig`, so a catalog-only service is listed in the catalog lane but its other lanes say "declared services only" (spec Q9). An unknown `--service` is refused with `-32602` inside `handleExcellence`, before `emitExcellenceBrief` (which reports failures only as `excellence.briefError`), and a catalog-only `--service` is refused the same way with "declared services only"; a `--team` matching nothing is an empty brief with a gap, not an error.
- **Window:** `windowDays` 1..90, default 30.
- **Execution (staged, revised after review):** stage 1 resolves the scope (`buildServiceViews(db)` → `filterServiceViews(views, { ownedBy })` for `--team`, joined to the declared `ServiceConfig`s by id). Stage 2 runs the independent lanes (recent change, flags, incidents) in parallel through `AgentCoordinator`. Stage 3 runs DORA for the top 3 that stage 2 produced. Each lane function catches its own errors and returns `{ ok: false, reason }`, so the reason survives `subAgent` / `decode`; if recent change fails, DORA renders `{ ok: false, reason: "no recent-change ranking" }` for the scope rather than guessing services.
- **Lanes (none renders 0 for "unknown"):**
  1. Catalog — the services in scope with owners and sources.
  2. Recent change — per declared service: merged PRs (`computeStatsSeries(db, cfg, "pr-merges", now, windowMs, windowMs)`) and deploys (`deploymentFrequency(db, cfg, now, windowMs)`), where `windowMs = windowDays × 86 400 000` (both take a window LENGTH, not a timestamp). Change is the integer COUNT `pr.sample + deploy.sample` (never `deploy.value`, which is deploys per day). Three cases, each labelled, none printing a 0 for an unknown: (a) **active** — `pr.sample > 0 || deploy.sample > 0`: ranked; a null half renders its gap ("deploys not measured: ci_not_evaluable"), never 0; (b) **no recorded change in the window** — both null with only `low_sample` / `no_deployment_data` gaps: unranked, labelled "no merged PRs or deploys recorded in the window"; (c) **change not measurable** — both null with `no_repos`, `incomplete_merge_data` or `ci_not_evaluable`: unranked, labelled with the gap(s). Top 3 among active services (ties by id); fewer than 3 → the brief says how many.
  3. DORA — `computeDoraMetrics(db, cfg, now, windowMs)` for each ranked service (or the one `--service`). Each metric renders its value when non-null AND its gap whenever the gap is non-null (`low_sample`, `mixed_source`, `approximate_lead_time`, ... travel with measured values); a null value renders "not measured: <gap>". The gap phrases are produced by one function in `agents/_lib/excellence-disclosures.ts` that both the renderer and `brief-contract.ts` call (I31: synthesis cannot drop them).
  4. Flags — `staleAfterDays` is loaded in `handleExcellence` (`loadNimbusFlagsFromConfigDir`, else `DEFAULT_NIMBUS_FLAGS_TOML`, as `ipc/flags-rpc.ts`) and passed in. Rows `selectFlagRows(db, { bindings })` over the union of the scoped services' `featureFlags`. No bindings → "no feature flags are bound". For EVERY bound flag provider that returned 0 rows, `serviceFreshness(db, [provider])`: not connected/synced → disclosed "<provider> not synced" (and, if no provider has rows, the lane is "could not be computed"); synced → "0 bound <provider> flags indexed". The unsynced-provider phrase comes from `excellence-disclosures.ts` so synthesis keeps it. Otherwise counts: stale, fresh, not judged (= `unverifiable` + Σ`cannotJudge`), archived and not-applicable excluded; "0 stale (all N not judged)" is distinguished from "0 stale (M fresh)", and rows that are all archived or not applicable render "no judgeable flags (A archived, P not applicable)". Partial binding coverage (some scoped services bind no flags) is noted.
  5. Incidents — first `incident_record` presence (any row at all); none → "could not be computed: no incident data". Per scoped service: a declared service with no incident bindings (`pagerdutyServices`, `jsmAlertTags`, `sentryProjects`, `dataModels` all empty) → "no incident bindings" (never "0 open"); else `listRecords(db, { open: true, service, limit: 201 })` → count, "200+" when more than 200.
- Latency: lanes run in parallel; the e2e test asserts the brief returns under 15 s on its fixture.
- Baselined files never grow: `agents/_lib/brief-disclosures.ts` (no new disclosure there; any preamble disclosure lives in `agents/_lib/excellence-disclosures.ts`), `agents/_lib/reserved-sections.coverage.test.ts` (its new fixture is offset in the same file), `ipc/agents-rpc.test.ts` (new tests go in a new file), `gateway_bridge.rs` (untouched).

## Review Focus

1. **A declared service with no repos and no deploy binding** — change "no change data", DORA gaps shown, never ranked as 0 change. (Task 2.)
2. **`--team` matching a CODEOWNERS `@org/team` vs a Backstage `group:` owner** — matches whatever `filterServiceViews` matches; the brief names the owner string it filtered by. (Task 2.)
3. **An index with no incident data at all** — "could not be computed: no incident data", never "0 open". (Task 2.)
4. **A lane that throws** — the other lanes still render; the failed one says why. (Task 2.)
5. **External callers** (HTTP, ChatOps, MCP) get the same brief, param-validated by the shared validator. (Task 3.)

---

### Task 1: Brief type, renderer, contract

**Files:** Create `agents/_lib/excellence-types.ts` (`ExcellenceBrief`, kind `"excellence"`, lanes as discriminated `{ ok: true, ... } | { ok: false, reason }`), `agents/_lib/render/excellence.ts` (+ re-export in `render.ts`), and register the kind in `brief-kinds.ts`, `synthesize.ts` (the `switch(true)` arm), `brief-tool-names.ts` (`agents.excellence`), `reserved-sections.ts` (`[GAPS_HEADING]`), `brief-contract.ts` (`requiredPhrases` arm, delegated to a helper in `excellence-disclosures.ts` to keep Sonar S3776 under 15: the "could not be computed" lines and the DORA gap phrases must survive synthesis). `ExcellenceBrief` carries the standard fields (`agentVersion: 1`, `generatedAt`, `latencyMs`, `gaps: GapNote[]`).
- [ ] **Step 1: Failing tests** — the renderer for a full brief (top 3 table, DORA rows with value or gap, stale/not-judged flags, incidents per service) and for each lane's "could not be computed: <reason>"; the contract keeps those phrases; the existing total-map tests (`reserved-sections`, `brief-contract`, synthesize kinds) list `excellence`.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents/_lib`).
- [ ] **Step 5: Commit** — `feat(gateway): the excellence brief and its renderer (Phase 8 S6)`

### Task 2: The agent and its lanes

**Files:** Create `agents/excellence.ts` (`runExcellence(input, ctx)`, `emitExcellenceBrief`), `agents/_lib/excellence-queries.ts` (the per-lane pure functions, so D22(d) holds), tests beside them; export `prMerges` or use `computeStatsSeries` (no new SQL).
- [ ] **Step 1: Failing tests** (seeded index — the projected `nimbus`/`service` items too, since `buildServiceViews` reads them — two declared services, PRs, deployments, PagerDuty-derived incidents, LaunchDarkly flags): top 3 by change with ties by id; `--service` limits every lane; `--team` via owners; each Review Focus case; a thrown lane renders its reason while the others render; a measured DORA metric with a gap shows both; the three change cases (active with one null half, no recorded change, not measurable) each render their label and never 0; a synced LaunchDarkly plus an unsynced Statsig binding discloses the unsynced one; all-archived/not-applicable flags render the no-judgeable branch; an unmeasurable service is never ranked; a bound-but-unsynced flag service is "could not be computed"; exactly 200 open incidents is "200", 201 is "200+"; `--team` matching only catalog-only services renders the catalog and "declared services only" elsewhere.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents`).
- [ ] **Step 5: Commit** — `feat(gateway): nimbus excellence lanes (Phase 8 S6)`

### Task 3: IPC, catalog, CLI, MCP

**Files:** `ipc/agents-rpc.ts` (`AGENTS_RPC_HANDLERS`, `FLEET_ELIGIBILITY` deferred), `ipc/agents-rpc/handlers-core.ts` (`handleExcellence`, modelled on `handleOncall`, using `agentServiceConfigs` and `newSessionId` whose kind union grows), a params validator (`service?`, `team?` mutually exclusive, `windowDays?`), `ipc/agent-param-kinds.ts`, `catalog/agent-catalog.ts`, CLI `packages/cli/src/commands/excellence.ts` (`nimbus excellence [--service <id> | --team <owner>] [--window-days N] [--format markdown|slack|plain] [--json]`; `--since` is refused, not ignored; via `fetchAgentBrief`, `scanBriefCommandFlags`, `writeBriefOutput`) wired in `registry.ts`, `help.ts`, `commands/index.ts`, `src/index.ts`; MCP `DEFS` entry (tool `getServiceExcellence`, zod bounds mirroring the gateway's, the service/team exclusion in its description); ChatOps: verify the chatops agent-parameter mapping and add `service` / `team` / `windowDays` where it maps per-agent params. Update the enumerating tests (catalog counts 17→18, external 12→13, `KNOWN_EXTERNAL_TO_KIND`, MCP counts, `dispatchers.test.ts`, `catalog-rpc.test.ts`, `agent-http-e2e.test.ts`) and add `packages/gateway/test/e2e/scenarios/excellence.e2e.test.ts` (real gateway subprocess, < 15 s, and the zero-HITL structural check the agent pattern requires).
- [ ] **Step 1: Failing tests** — params validation (both service and team → refused; windowDays bounds; the validator signature on one line and `windowDays` validated inline so `audit:agent-param-kinds` passes); unknown and catalog-only `--service` refused with -32602 before any brief; the handler emits `excellence.briefReady`; CLI parse and output; the MCP tool; the e2e brief under 15 s.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/ipc packages/gateway/src/catalog packages/gateway/src/chatops packages/gateway/src/agent-runs packages/cli/src` and the e2e file).
- [ ] **Step 5: Commit** — `feat: nimbus excellence over IPC, CLI, HTTP, ChatOps and MCP (Phase 8 S6)`

### Task 4: Docs and preflight

`docs/architecture.md` (agent section), `docs/cli-reference.md`, `docs/roadmap.md` (the `nimbus excellence` row ✅ with the stated bounds: declared services only for metrics; fleet deferred), `docs/CHANGELOG.md`, `.claude/commands/nimbus-agent-patterns.md` (agent list and count), `.claude/commands/nimbus-file-map.md`, the user guide's agents page. `bun run preflight:fast` → PASS plus the wide suite (`security-invariants`, `agents`, `ipc`, `catalog`, `chatops`); PR `feat: nimbus excellence — how your services are doing, in one brief (Phase 8 S6)`, auto-merge.

## Review record

Antigravity round 1: six BINDING findings, all applied — DORA renders value AND gap (shared disclosure builder for I31); recent change ranks only measurable services and passes window lengths; flags load `stale_after_days` in the handler and distinguish unsynced / all-unjudged from 0 stale; incidents check `incident_record` presence and per-service bindings, `limit: 201` for "200+"; staged execution with lane-caught errors; unknown `--service` refused in the handler before the brief. Non-binding adopted: param-kinds audit shape, ChatOps mapping check, CLI `--format` and `--since` refusal, MCP tool naming and bounds, signature details, seeded projection rows, flag total counts, e2e path and zero-HITL check, contract helper, standard brief fields.

Antigravity round 2: three BINDING findings, all applied — change partitioned into active / no recorded change / not measurable with no 0 for an unknown half; change sums the integer counts (`sample`), never deploys per day; every 0-row flag provider is checked for freshness, and an all-archived/not-applicable set has its own line.
