# Phase 3 — Intelligence ✅

Part of the [Nimbus Roadmap](../roadmap.md).

**Goal:** Make Nimbus semantically aware and proactively useful. Extend into CI/CD, cloud infrastructure, observability MCPs, workflows, watchers, extensions, and specialized agents.

**Status:** **Complete** on `main` (closed 2026-04). This section is the authoritative post-closure summary (the long-form Phase 3 plan doc was retired when the phase closed). **Phase 3.5** owns observability, conversational E2E harnesses, and remaining polish.

## Dependencies (met)

- Phase 2 unified metadata index
- Extension SDK + Registry v1 for safe third-party MCP / `nimbus connector add --mcp`

## Delivered

### Semantic layer

- [x] **Embedding pipeline** — Bun worker; `@xenova/transformers` local default; `sqlite-vec` (`vec_items_384`); OpenAI opt-in; provider/model switch + resumable backfill; `MINIMUM_MODEL_VERSION` in `embedding/model.ts`
- [x] **Hybrid search** — BM25 + vector RRF; chunk dedupe / parent chunk context where implemented; `nimbus search --semantic`; quality gate: `packages/gateway/test/benchmark/search-quality.test.ts` (made-up vectors); measured with the real model by `bun run bench:search-quality` (since 2026-12-23)
- [x] **RAG session memory** — per-session embedded chunks; IPC `session.*`; hourly prune; isolation tests in `session-memory-store.test.ts`

### Extension ecosystem

- [x] **Extension Registry v1** — `nimbus.extension.json`; manifest **and** entry-point SHA-256 on startup; scaffold + install/list/enable/disable/remove; tarball / URL / local path; see `docs/contributors/extension-author-walkthrough.md`
- [x] **Extension sandbox hardening** — full syscall/network isolation; **shipped in Phase 5 T2 as invariant I15** (per-OS sandbox runner under `packages/gateway/src/platform/sandbox/`, wired via `wrapServerSpec`)
- [x] **Extension Marketplace** — **shipped in Phase 4** as the WS5-D Marketplace panel (list / install-from-directory / enable / disable / remove); see the Desktop Application section under Phase 4

### CI/CD and infrastructure MCP connectors

- [x] Jenkins, GitHub Actions, CircleCI, GitLab CI (pipelines/jobs + HITL)
- [x] AWS, Azure, GCP (CLI-backed tools + sync + HITL mutations)
- [x] **IaC** — Terraform / CloudFormation via MCP (the Pulumi preview was dropped on 2026-12-29: it never returned a preview and could not run from the gateway; a Pulumi up is always refused); sync heartbeat + **drift hints** (`nimbus status --drift`, `gateway.ping` `includeDrift`) — not full Terraform-state vs live reconciliation (later phase)
- [x] Kubernetes, Datadog, Grafana, Sentry, PagerDuty, New Relic

### Automation and graph

- [x] **Workflows** — `workflow-runner` / store; `nimbus workflow`; script files `nimbus run`; dry-run / `--no-ttv` HITL safety
- [x] **Watchers** — post-sync evaluation; rate limiting + cycle detection; cron gating; startup catch-up; unit coverage in `watcher-engine.test.ts` / `watcher-store.test.ts`
- [x] **Relationship graph** — `graph_entity` / `graph_relation`; `traverseGraph`; indexed incident correlation substrate: `packages/gateway/test/e2e/scenarios/incident-correlation-indexed.e2e.test.ts`
- [x] **Filesystem intelligence (v2 scope shipped)** — `[[filesystem.roots]]`, `code_symbol`, git/deps metadata; semantic recall via shared embedding + hybrid search. Deeper vision (blame UX, multi-manifest parsers, etc.) → later phases

### Agents and CLI

- [x] **DevOps** and **Research** agents — domain-tuned prompts and tool scoping in Gateway engine
- [x] **Session CLI** — TTY REPL (`nimbus` no args); headless bundle defaults to bundled MiniLM (`scripts/package-headless-bundle.ts`)

### Security and quality

- [x] **Phase 3 HITL action ids** in `packages/gateway/src/engine/executor.ts` — exercised by `packages/gateway/test/e2e/scenarios/hitl-write-ops.test.ts`
- [x] **Coverage gates** — embedding ≥80%, workflow ≥80%, watcher ≥80%, extensions ≥85% (see root `package.json` + `.github/workflows/_test-suite.yml`)
- [x] **Three-platform CI** — push matrix in `.github/workflows/ci.yml`

## Intentionally incomplete (follow-ups)

| Topic | Where it lands |
|---|---|
| Full IaC drift (Terraform state vs live resource diff) | Later phase; hints only in Phase 3 → re-homed to [S7](../roadmap.md#carried-into-s7) (2026-10-10) |
| Proactive anomaly **user** notify (beyond log stub) | Phase 3.5+ → re-homed to [S4](./carried-into-s4.md#carried-into-s4) (2026-10-10) |
| Deterministic TTY E2E for `nimbus ask` / anaphoric session turns | Phase 3.5 |
| Extension syscall sandbox | Phase 5 |

## Acceptance criteria (all met for Phase 3 closure)

- **Indexed** cross-service incident correlation (PagerDuty, GitHub PR, Jenkins, Slack, AWS-style alert) via search + graph — `incident-correlation-indexed.e2e.test.ts`; conversational `nimbus ask` on same data = manual smoke
- Contributor path documented — `docs/contributors/extension-author-walkthrough.md`
- Watcher fires within a sync cycle; downtime catch-up on restart — covered by watcher engine/store tests and gateway E2E where applicable
- `terraform plan` → HITL → `apply` — mock Terraform in `packages/mcp-connectors/iac/terraform-mock.integration.test.ts`
- `bun audit --audit-level high` clean for Phase 3 packages; `sqlite-vec` on all CI OS runners
