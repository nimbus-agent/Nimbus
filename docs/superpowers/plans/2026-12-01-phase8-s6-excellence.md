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
- **Scope:** `--service <id>` (one declared service), `--team <owner>` (declared services whose service-view owners match, `filterServiceViews({ownedBy})`), or neither (every declared service). Only declared services have a `ServiceConfig`, so a catalog-only service is listed in the catalog lane but its other lanes say "declared services only" (spec Q9). An unknown `--service` is the existing `-32602` refusal; a `--team` matching nothing is an empty brief with a gap, not an error.
- **Window:** `windowDays` 1..90, default 30.
- **Lanes (each independent; a lane that throws or has no data renders "could not be computed: <reason>", never zero):**
  1. Catalog — the services in scope with owners and sources (`buildServiceViews`).
  2. Recent change — per declared service in scope: merged PRs (`computeStatsSeries(db, cfg, "pr-merges", now, window, window)`) + deploys (`deploymentFrequency(...).sample`); top 3 by their sum, ties by id. A service with no repos and no deploy binding counts as "no change data", not 0.
  3. DORA — `computeDoraMetrics(db, cfg, now, window)` for each of the top 3 (or the one `--service`); each metric shown with its value or its `DoraGap`, never 0 for null.
  4. Flags — `selectFlagRows({ bindings: union of scoped services' featureFlags })` → `buildFlagsReport` with `[flags] stale_after_days`; stale count plus "not judged" count; no bindings → "no feature flags are bound".
  5. Incidents — open `incident_record` count per scoped service (`listRecords({ open: true, service, limit: 200 })`, the count says "200+" at the cap); `serviceFreshness` distinguishes "none open" from "no incident data".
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

**Files:** Create `agents/_lib/excellence-types.ts` (`ExcellenceBrief`, kind `"excellence"`, lanes as discriminated `{ ok: true, ... } | { ok: false, reason }`), `agents/_lib/render/excellence.ts` (+ re-export in `render.ts`), and register the kind in `brief-kinds.ts`, `synthesize.ts` (the `switch(true)` arm), `brief-tool-names.ts` (`agents.excellence`), `reserved-sections.ts` (`[GAPS_HEADING]`), `brief-contract.ts` (`requiredPhrases` arm: the "could not be computed" lines and the DORA gap words must survive synthesis).
- [ ] **Step 1: Failing tests** — the renderer for a full brief (top 3 table, DORA rows with value or gap, stale/not-judged flags, incidents per service) and for each lane's "could not be computed: <reason>"; the contract keeps those phrases; the existing total-map tests (`reserved-sections`, `brief-contract`, synthesize kinds) list `excellence`.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents/_lib`).
- [ ] **Step 5: Commit** — `feat(gateway): the excellence brief and its renderer (Phase 8 S6)`

### Task 2: The agent and its lanes

**Files:** Create `agents/excellence.ts` (`runExcellence(input, ctx)`, `emitExcellenceBrief`), `agents/_lib/excellence-queries.ts` (the per-lane pure functions, so D22(d) holds), tests beside them; export `prMerges` or use `computeStatsSeries` (no new SQL).
- [ ] **Step 1: Failing tests** (seeded index: two declared services, PRs, deployments, PagerDuty-derived incidents, LaunchDarkly flags): top 3 by change with ties by id; `--service` limits every lane; `--team` via owners; each Review Focus case; a thrown lane renders its reason while the others render.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/agents`).
- [ ] **Step 5: Commit** — `feat(gateway): nimbus excellence lanes (Phase 8 S6)`

### Task 3: IPC, catalog, CLI, MCP

**Files:** `ipc/agents-rpc.ts` (`AGENTS_RPC_HANDLERS`, `FLEET_ELIGIBILITY` deferred), `ipc/agents-rpc/handlers-core.ts` (`handleExcellence`, modelled on `handleOncall`, using `agentServiceConfigs` and `newSessionId` whose kind union grows), a params validator (`service?`, `team?` mutually exclusive, `windowDays?`), `ipc/agent-param-kinds.ts`, `catalog/agent-catalog.ts`, CLI `packages/cli/src/commands/excellence.ts` (`nimbus excellence [--service <id> | --team <owner>] [--window-days N] [--json]`, via `fetchAgentBrief`, `scanBriefCommandFlags`, `writeBriefOutput`) wired in `registry.ts`, `help.ts`, `commands/index.ts`, `src/index.ts`; MCP `DEFS` entry. Update the enumerating tests (catalog counts 17→18, external 12→13, `KNOWN_EXTERNAL_TO_KIND`, MCP counts, `dispatchers.test.ts`, `catalog-rpc.test.ts`, `agent-http-e2e.test.ts`) and add `test/e2e/scenarios/excellence.e2e.test.ts` (real gateway subprocess, < 15 s).
- [ ] **Step 1: Failing tests** — params validation (both service and team → refused; windowDays bounds); the handler emits `excellence.briefReady`; CLI parse and output; the MCP tool; the e2e brief under 15 s.
- [ ] **Steps 2–4:** RED, implement, GREEN (`bun test packages/gateway/src/ipc packages/gateway/src/catalog packages/gateway/src/chatops packages/gateway/src/agent-runs packages/cli/src` and the e2e file).
- [ ] **Step 5: Commit** — `feat: nimbus excellence over IPC, CLI, HTTP, ChatOps and MCP (Phase 8 S6)`

### Task 4: Docs and preflight

`docs/architecture.md` (agent section), `docs/cli-reference.md`, `docs/roadmap.md` (the `nimbus excellence` row ✅ with the stated bounds: declared services only for metrics; fleet deferred), `docs/CHANGELOG.md`, `.claude/commands/nimbus-agent-patterns.md` (agent list and count), `.claude/commands/nimbus-file-map.md`, the user guide's agents page. `bun run preflight:fast` → PASS plus the wide suite (`security-invariants`, `agents`, `ipc`, `catalog`, `chatops`); PR `feat: nimbus excellence — how your services are doing, in one brief (Phase 8 S6)`, auto-merge.
