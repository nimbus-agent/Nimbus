# Nimbus Architecture

**Version:** 1.0
**Runtime:** Bun v1.4+ / TypeScript 7.x (strict)
**Status + dated delivery log:** see [`CHANGELOG.md`](./CHANGELOG.md) (canonical) and [`roadmap.md`](./roadmap.md) (phases + acceptance criteria). Current invariants I1–I75 (I57 has sub-clauses (a) incident assembly, (b) engine-proposed remediation and (c) runbook interpolation); migration V126.

> **Authoring references for AI-assisted contributors:** the [`.claude/commands/nimbus-*.md`](../.claude/commands/) skill files are the load-bearing how-to references for every subsystem in this document. Treat this architecture doc as the *what + where* and the skills as the *how*. Pair them when adding new code:
>
> - [`nimbus-architecture`](../.claude/commands/nimbus-architecture.md) — non-negotiables, package layout, where to put new code
> - [`nimbus-agent-patterns`](../.claude/commands/nimbus-agent-patterns.md) — built-in agent contract (every Phase 5+ agent follows this)
> - [`nimbus-connector-authoring`](../.claude/commands/nimbus-connector-authoring.md) — first-party MCP connector contract (mandatory tool surface, manifest, sync handler)
> - [`nimbus-db-migrations`](../.claude/commands/nimbus-db-migrations.md) — migration runner contract, append-only schema rule, FTS5 / vec0 cautions
> - [`nimbus-ipc`](../.claude/commands/nimbus-ipc.md) — JSON-RPC 2.0 conventions, all method namespaces, the Tauri allowlist, error codes
> - [`nimbus-security-invariants`](../.claude/commands/nimbus-security-invariants.md) — invariant triple rule (production wiring + docs entry + enforcement test)
> - [`nimbus-tauri-allowlist`](../.claude/commands/nimbus-tauri-allowlist.md) — `ALLOWED_METHODS` editing protocol; chain C1 from B1 lives here
> - [`nimbus-testing`](../.claude/commands/nimbus-testing.md) — five-layer pyramid + coverage gates + ready-to-use patterns
> - [`nimbus-tool-output-envelope`](../.claude/commands/nimbus-tool-output-envelope.md) — `<tool_output>` envelope rules (invariant `I11`)

## How to read this document

New to the codebase? Read in this order — the first four give you the mental model in ~20 minutes; the rest is deep-dive reference you consult when you touch a subsystem.

1. **[Non-Negotiables](./CONTRIBUTING.md#non-negotiables)** (in `CONTRIBUTING.md`) — the seven load-bearing constraints. Everything else follows from these.
2. **[Overview](#overview)** + **[Data Flow Diagram](#data-flow-diagram)** — the four subsystems and how a request flows Client → IPC → Engine → HITL gate → connector.
3. **[Package Dependency Rules](#package-dependency-rules)** + **[Directory Structure](./architecture/directory-structure.md#directory-structure)** — what's allowed to import what, and where code lives.
4. **[Security Model](./architecture/security-model.md#security-model)** — the invariants you must not regress (full list in [`SECURITY-INVARIANTS.md`](./SECURITY-INVARIANTS.md)).

Then, when you start on a specific area, read its subsystem section **plus its `nimbus-*` skill** — the skill is the *how-to* (step-by-step authoring contract), this doc is the *what + where*:

| You're touching… | Read this section | …and this skill |
|---|---|---|
| The agent / HITL gate / planner | [Subsystem 1: Engine](./architecture/engine.md#subsystem-1-the-nimbus-engine) | [`nimbus-agent-patterns`](../.claude/commands/nimbus-agent-patterns.md), [`nimbus-tool-output-envelope`](../.claude/commands/nimbus-tool-output-envelope.md) |
| A connector / MCP server | [Subsystem 2: Connector Mesh](./architecture/connectors.md#subsystem-2-the-mcp-connector-mesh) | [`nimbus-connector-authoring`](../.claude/commands/nimbus-connector-authoring.md) |
| Credentials / OAuth | [Subsystem 3: Vault](./architecture/vault.md#subsystem-3-the-secure-vault) | [`nimbus-security-invariants`](../.claude/commands/nimbus-security-invariants.md) |
| Extensions / sandbox | [Subsystem 4: Extension Registry](./architecture/extensions.md#subsystem-4-the-extension-registry) | [`nimbus-connector-authoring`](../.claude/commands/nimbus-connector-authoring.md) |
| An IPC method | [IPC Protocol](./architecture/ipc.md#ipc-protocol) | [`nimbus-ipc`](../.claude/commands/nimbus-ipc.md), [`nimbus-tauri-allowlist`](../.claude/commands/nimbus-tauri-allowlist.md) |
| A DB table / migration | [Local Database Schema](./architecture/database.md#local-database-schema) → [`schema-reference.md`](./schema-reference.md) | [`nimbus-db-migrations`](../.claude/commands/nimbus-db-migrations.md) |
| A built-in agent (`expert` / `impact` / …) | [Built-in Agents Pattern](./architecture/built-in-agents.md#built-in-agents-pattern) | [`nimbus-agent-patterns`](../.claude/commands/nimbus-agent-patterns.md) |
| Writing a test | [Testing Architecture](./architecture/testing.md#testing-architecture) | [`nimbus-testing`](../.claude/commands/nimbus-testing.md) |

For "what does X mean / where does X live" lookups, the [`nimbus-file-map`](../.claude/commands/nimbus-file-map.md) skill is faster than scrolling. For *current vs planned*, this doc describes the system **as it is today**; forward-looking phases live in [`roadmap.md`](./roadmap.md).

## Pages

| Page | Sections |
| --- | --- |
| [Cross-Platform Architecture](./architecture/platforms.md) | [Platform Abstraction Layer (PAL)](./architecture/platforms.md#platform-abstraction-layer-pal) · [Platform Divergence Table](./architecture/platforms.md#platform-divergence-table) · [Platform Path API](./architecture/platforms.md#platform-path-api) |
| [Subsystem 1: The Nimbus Engine](./architecture/engine.md) | [Cognitive Loop](./architecture/engine.md#cognitive-loop) · [Agent Definition](./architecture/engine.md#agent-definition) · [Intent Classification](./architecture/engine.md#intent-classification) · [HITL Consent Gate — Implementation Contract](./architecture/engine.md#hitl-consent-gate--implementation-contract) · [The approval outcome and its source](./architecture/engine.md#the-approval-outcome-and-its-source-phase-10-sa1-2026-11-11) · [Script Execution Mode](./architecture/engine.md#script-execution-mode) · [Memory Layer](./architecture/engine.md#memory-layer) · [Agent System Prompt & Consent Guidance](./architecture/engine.md#agent-system-prompt--consent-guidance) · [Personalization](./architecture/engine.md#personalization-phase-10-2026-11-23-owner-ruling-or-s4-pers-i53-amended) · [Long-term episodic memory](./architecture/engine.md#long-term-episodic-memory-phase-10-owner-ruling-or-s4-mem-i61-static-d52-v107) |
| [Workflows and Standing Approvals](./architecture/workflows.md) | [Deterministic workflow steps and provenance](./architecture/workflows.md#deterministic-workflow-steps-and-provenance-phase-10-sa2-2026-11-11) · [Standing approval rules and the I55 check](./architecture/workflows.md#standing-approval-rules-and-the-i55-check-phase-10-sa3-2026-11-11) · [Scheduled workflows, the unattended executor and block-and-notify](./architecture/workflows.md#scheduled-workflows-the-unattended-executor-and-block-and-notify-phase-10-sa4-2026-11-11) · [Approval learning and standing-rule suggestions](./architecture/workflows.md#approval-learning-and-standing-rule-suggestions-phase-10-sa5-2026-11-11) · [Signed workflow import and export](./architecture/workflows.md#signed-workflow-import-and-export-s4-workflow-import-i59-2026-11-16) |
| [Connector Writes](./architecture/connector-writes.md) | [Typed preview of a connector write](./architecture/connector-writes.md#typed-preview-of-a-connector-write-phase-97-pr-a2-2026-11-04) · [Per-write coverage proof](./architecture/connector-writes.md#per-write-coverage-proof-phase-97-pr-a3-2026-11-04) · [Owner opt-in for model connector writes](./architecture/connector-writes.md#owner-opt-in-for-model-connector-writes-phase-97-pr-a4-2026-11-04) · [The model's connector-write door](./architecture/connector-writes.md#the-models-connector-write-door-phase-97-pr-a5b-2026-11-05-invariant-i53-static-d39) · [The Wave-2 framework](./architecture/connector-writes.md#the-wave-2-framework-phase-97-pr-b0a-2026-11-05-i53-extended-v84) · [The before-state reader](./architecture/connector-writes.md#the-before-state-reader-phase-97-pr-b0b-2026-11-05-i53-extended-static-d40) · [Bound writes and the prepare step](./architecture/connector-writes.md#bound-writes-and-the-prepare-step-phase-97-pr-d0b-2026-11-06-i54-static-d42) · [Typed confirmation over ChatOps](./architecture/connector-writes.md#typed-confirmation-over-chatops-phase-97-pr-d0c-2026-11-07-i20-i23-i29-static-d17) · [Remote content in model-written bodies (B3r, B3w)](./architecture/connector-writes.md#remote-content-in-model-written-bodies-b3r-b3w) |
| [Connector Write Rows, Wave by Wave](./architecture/connector-write-rows.md) | [Connectors 0.4.0's Wave-2 writes](./architecture/connector-write-rows.md#connectors-040s-wave-2-writes-phase-97-pr-b-x-2026-11-05) · [Connectors 0.6.0 and the eight Wave 3 file, pull request and incident rows](./architecture/connector-write-rows.md#connectors-060-and-the-eight-wave-3-file-pull-request-and-incident-rows-phase-97-pr-c1-2026-11-06) · [Wave 4 writes for the model](./architecture/connector-write-rows.md#wave-4-writes-for-the-model-phase-97-pr-d1-2026-11-07-i53-i26-i2) · [Messaging and comments, the first offered writes](./architecture/connector-write-rows.md#messaging-and-comments-the-first-offered-writes-phase-97-pr-b1-2026-11-05-i53-i28) · [Issues](./architecture/connector-write-rows.md#issues-phase-97-pr-b2-2026-11-05-i53-i28) · [Drafts and pages](./architecture/connector-write-rows.md#drafts-and-pages-phase-97-pr-b3-2026-11-05-i53-i28) · [Calendar events and Drive files](./architecture/connector-write-rows.md#calendar-events-and-drive-files-phase-97-pr-b4a-2026-11-05-i53-i28) · [Plan-bound infrastructure writes](./architecture/connector-write-rows.md#plan-bound-infrastructure-writes-phase-97-pr-d2-2026-11-08-i54-i15-i2-i50-i1-static-d42bh-d43-v85) · [Deploy triggers and mobile release](./architecture/connector-write-rows.md#deploy-triggers-and-mobile-release-phase-97-pr-d3b-2026-11-10-i53-i26-nimbus-devconnectors-0100-no-schema-change) · [The Obsidian daily-note append and its sandbox write grant](./architecture/connector-write-rows.md#the-obsidian-daily-note-append-and-its-sandbox-write-grant-phase-97-pr-b4b-2026-11-05-i15-i53) |
| <a id="on-call-pushed-brief-oncall-push-nimbus-oncall-pushed"></a>[Briefings and Shifts](./architecture/briefings-and-shifts.md) | [My open work snapshots and the briefing's data](./architecture/briefings-and-shifts.md#my-open-work-snapshots-and-the-briefings-data-phase-10-mb1-2026-11-11) · [On-call shifts](./architecture/briefings-and-shifts.md#on-call-shifts-phase-10-mb3-2026-11-11) · [On-call handoff brief](./architecture/briefings-and-shifts.md#on-call-handoff-brief-phase-17-2026-11-16) · [Calendar events](./architecture/briefings-and-shifts.md#calendar-events-phase-10-mb2b-2026-11-11) · [Slack read markers and unread threads](./architecture/briefings-and-shifts.md#slack-read-markers-and-unread-threads-phase-10-mb4-2026-11-11) · [Morning briefing](./architecture/briefings-and-shifts.md#morning-briefing-phase-10-mb5) · [On-call pushed brief (`oncall-push/`, `nimbus oncall pushed`)](./architecture/briefings-and-shifts.md#on-call-pushed-brief-oncall-push-nimbus-oncall-pushed) |
| <a id="feature-flag-reads-segments-experiments-environments-statsig-phase-8-s2b-2026-12-01"></a><a id="split-per-environment-state-phase-8-s2d-2026-12-01"></a>[Feature Flags](./architecture/feature-flags.md) | [Stale feature flags and `nimbus flags`](./architecture/feature-flags.md#stale-feature-flags-and-nimbus-flags-phase-8-s2a-2026-11-30) · [Feature-flag reads: segments, experiments, environments, Statsig](./architecture/feature-flags.md#feature-flag-reads-segments-experiments-environments-statsig-phase-8-s2b-2026-12-01) · [Split per-environment state](./architecture/feature-flags.md#split-per-environment-state-phase-8-s2d-2026-12-01) |
| [Cost and Carbon](./architecture/cost-and-carbon.md) | [FinOps cost items](./architecture/cost-and-carbon.md#finops-cost-items-phase-10-fo2-2026-11-12) · [Cost lines and allocation](./architecture/cost-and-carbon.md#cost-lines-and-allocation-phase-7-the-cost-pack-slice-1-2026-11-26) · [Cost platforms: CloudHealth (Phase 8 S5a-4a, 2026-12-02) and Flexera One (S5a-4b)](./architecture/cost-and-carbon.md#cost-platforms-cloudhealth-phase-8-s5a-4a-2026-12-02-and-flexera-one-s5a-4b) · [The carbon series: Cloud Carbon Footprint](./architecture/cost-and-carbon.md#the-carbon-series-cloud-carbon-footprint-phase-8-s5a-1-2026-12-02) · [Imported carbon: Watershed](./architecture/cost-and-carbon.md#imported-carbon-watershed-phase-8-s5a-3-2026-12-02) · [Spend-based carbon: Climatiq](./architecture/cost-and-carbon.md#spend-based-carbon-climatiq-phase-8-s5a-2-2026-12-02) · [Warehouse query attribution: Databricks](./architecture/cost-and-carbon.md#warehouse-query-attribution-databricks-phase-8-s4c-2026-12-01) · [Warehouse query attribution: Snowflake](./architecture/cost-and-carbon.md#warehouse-query-attribution-snowflake-phase-8-s4b-2026-12-01) · [Warehouse query attribution: BigQuery](./architecture/cost-and-carbon.md#warehouse-query-attribution-bigquery-phase-8-s4a-2026-12-01) |
| <a id="backstage-as-a-service-source-phase-8-s1c-2026-12-01"></a><a id="declared-services-as-items-phase-8-s1a-2026-11-30"></a><a id="who-owns-this-file-phase-8-s1d-2-2026-12-01"></a>[Services and Owners](./architecture/services-and-owners.md) | [Declared services as items](./architecture/services-and-owners.md#declared-services-as-items-phase-8-s1a-2026-11-30) · [Repository files: CODEOWNERS and catalog-info.yaml](./architecture/services-and-owners.md#repository-files-codeowners-and-catalog-infoyaml-phase-8-s1b-2026-11-30) · [The service view](./architecture/services-and-owners.md#the-service-view-phase-8-s1d-1-2026-11-30) · [Backstage as a service source](./architecture/services-and-owners.md#backstage-as-a-service-source-phase-8-s1c-2026-12-01) · [Who owns this file](./architecture/services-and-owners.md#who-owns-this-file-phase-8-s1d-2-2026-12-01) |
| [Reading the Index](./architecture/index-reads.md) | [A cursor on `index.queryItems`](./architecture/index-reads.md#a-cursor-on-indexqueryitems-phase-85-2026-12-04) · [A time window on index.searchRanked](./architecture/index-reads.md#a-time-window-on-indexsearchranked-phase-85-2026-12-04) · [Reviews you receive](./architecture/index-reads.md#reviews-you-receive-phase-85-2026-12-03) · [Consent history](./architecture/index-reads.md#consent-history-phase-85-2026-12-04) · [Session titles and pins](./architecture/index-reads.md#session-titles-and-pins-phase-85-2026-12-06) · [Item history and point-in-time queries](./architecture/index-reads.md#item-history-and-point-in-time-queries-phase-10-ic1) |
| [Security Findings](./architecture/security-findings.md) | [Security findings store](./architecture/security-findings.md#security-findings-store-phase-12-wave-1-2026-12-13) · [Trivy: sandboxed local repository scans](./architecture/security-findings.md#trivy-sandboxed-local-repository-scans-phase-12-wave-1-slice-3-2026-12-14) · [GitGuardian: secret incidents without the secret](./architecture/security-findings.md#gitguardian-secret-incidents-without-the-secret-phase-12-wave-1-slice-4-2026-12-14) · [GitHub's security alerts (2026-12-30)](./architecture/security-findings.md#githubs-security-alerts-2026-12-30) · [GuardDuty's threats (2026-12-30)](./architecture/security-findings.md#guarddutys-threats-2026-12-30) · [Security Hub's findings (2026-12-30)](./architecture/security-findings.md#security-hubs-findings-2026-12-30) · [Security triage: one finding, in its scanner, behind your approval](./architecture/security-findings.md#security-triage-one-finding-in-its-scanner-behind-your-approval-phase-12-slice-5-2026-12-15) |
| [Customer-data guard (Phase 12 Wave 5, slice 1, 2026-12-21)](./architecture/customer-data-guard.md) |  |
| [`nimbus panic`: the emergency revoke (Phase 12 Wave 5, 2026-12-21)](./architecture/panic.md) |  |
| [The Incident Engine](./architecture/incident-engine.md) | [Alert sources and bindings](./architecture/incident-engine.md#alert-sources-and-bindings-phase-10-ic2) · [Monitoring alerts (2026-12-29)](./architecture/incident-engine.md#monitoring-alerts-2026-12-29) · [Incident assembly](./architecture/incident-engine.md#incident-assembly-phase-10-ic3) · [One record per outage (2026-12-30)](./architecture/incident-engine.md#one-record-per-outage-2026-12-30) · [Timeline, cascade ranking, the incident link and replay](./architecture/incident-engine.md#timeline-cascade-ranking-the-incident-link-and-replay-phase-10-ic4) · [Handoff incident-record sections and `incident investigate`](./architecture/incident-engine.md#handoff-incident-record-sections-and-incident-investigate-phase-10-ic9a) · [Technical debt from incident evidence](./architecture/incident-engine.md#technical-debt-from-incident-evidence-phase-10-ic7b) · [Predictions: the expectation radar and the anomaly baseline](./architecture/incident-engine.md#predictions-the-expectation-radar-and-the-anomaly-baseline-phase-10-ic8) · [Runbooks](./architecture/incident-engine.md#runbooks-phase-10-ic6) · [Post-mortem draft and push](./architecture/incident-engine.md#post-mortem-draft-and-push-phase-10-ic7a) · [Incident update drafts, the send and the scribe](./architecture/incident-engine.md#incident-update-drafts-the-send-and-the-scribe-phase-10-ic9b) · [PR pre-review from merged history](./architecture/incident-engine.md#pr-pre-review-from-merged-history-phase-10-automated-pr-pre-review) |
| [LAN transport: Noise IK sessions and XXpsk0 pairing (Phase 10 FS1, FS2, FS3)](./architecture/lan-transport.md) |  |
| [Subsystem 2: The MCP Connector Mesh](./architecture/connectors.md) | [Credential Flow](./architecture/connectors.md#credential-flow) · [Connector Registry](./architecture/connectors.md#connector-registry) · [GitHub dependency-bot PRs and filesystem `code_import`](./architecture/connectors.md#github-dependency-bot-prs-and-filesystem-code_import-phase-12-slice-6-2026-12-15) · [Self-hosted GitHub (GitHub Enterprise Server, 2026-11-07)](./architecture/connectors.md#self-hosted-github-github-enterprise-server-2026-11-07) · [Connector Tool Contract](./architecture/connectors.md#connector-tool-contract) · [DevOps and Infrastructure Connectors](./architecture/connectors.md#devops-and-infrastructure-connectors) · [Delta Sync](./architecture/connectors.md#delta-sync) · [monday.com](./architecture/connectors.md#mondaycom) · [Connector migration](./architecture/connectors.md#connector-migration) |
| [Subsystem 3: The Secure Vault](./architecture/vault.md) | [Platform Implementations](./architecture/vault.md#platform-implementations) · [Sealed vault](./architecture/vault.md#sealed-vault) · [macOS recovery of unreadable items](./architecture/vault.md#macos-recovery-of-unreadable-items) · [Vault API](./architecture/vault.md#vault-api) · [OAuth PKCE Flow](./architecture/vault.md#oauth-pkce-flow) |
| [Subsystem 4: The Extension Registry](./architecture/extensions.md) | [Design Principles](./architecture/extensions.md#design-principles) · [Sandbox surface (T2 PR 1)](./architecture/extensions.md#sandbox-surface-t2-pr-1) · [Extension Manifest](./architecture/extensions.md#extension-manifest) · [User MCP Servers and Scaffold](./architecture/extensions.md#user-mcp-servers-and-scaffold) · [Extension Auto-Update (T2 PR 3)](./architecture/extensions.md#extension-auto-update-t2-pr-3) · [Extension Marketplace — Tauri UI](./architecture/extensions.md#extension-marketplace--tauri-ui) |
| [Running Extensions](./architecture/extension-runtime.md) | [Extension run grants](./architecture/extension-runtime.md#extension-run-grants) · [Extension runtime](./architecture/extension-runtime.md#extension-runtime) · [Extension sync](./architecture/extension-runtime.md#extension-sync) |
| [Extension Registry Client and Trust](./architecture/extension-registry.md) | [Extension registry client](./architecture/extension-registry.md#extension-registry-client) · [Trust layer](./architecture/extension-registry.md#trust-layer) |
| [Spine S3 Subsystems — Open Surface](./architecture/mcp-capture.md) | [MCP capture sink](./architecture/mcp-capture.md#mcp-capture-sink) |
| [Desktop App](./architecture/desktop.md) | [Tauri Desktop — UI behaviour notes](./architecture/desktop.md#tauri-desktop--ui-behaviour-notes) · [Desktop bundle](./architecture/desktop.md#desktop-bundle) · [Desktop supervisor and lifecycle](./architecture/desktop.md#desktop-supervisor-and-lifecycle) · [OS notifications](./architecture/desktop.md#os-notifications) |
| <a id="watchers"></a>[Phase 4 Subsystems](./architecture/local-models-and-watchers.md) | [Model Router (Local LLM)](./architecture/local-models-and-watchers.md#model-router-local-llm) · [Watchers](./architecture/local-models-and-watchers.md#watchers) |
| [Multi-Agent Runs, Voice and the Terminal App](./architecture/agents-and-interfaces.md) | [Multi-Agent Orchestration](./architecture/agents-and-interfaces.md#multi-agent-orchestration) · [Voice (not shipped) and Rich TUI](./architecture/agents-and-interfaces.md#voice-not-shipped-and-rich-tui) |
| [Built-in Agents Pattern](./architecture/built-in-agents.md) | [Built-in Agents Catalogue](./architecture/built-in-agents.md#built-in-agents-catalogue) · [Source kinds (decisions and glossary inputs)](./architecture/built-in-agents.md#source-kinds-decisions-and-glossary-inputs) |
| [Phase 6+ Subsystems](./architecture/team.md) |  |
| <a id="spine-s2-subsystems"></a>[Spine S2 Subsystems — Local Compute Fleet](./architecture/local-compute.md) | [The shared gate shape](./architecture/local-compute.md#the-shared-gate-shape) · [Sandboxed code execution (`exec/`, `nimbus exec`)](./architecture/local-compute.md#sandboxed-code-execution-exec-nimbus-exec) · [Computer use (`computer-use/`, `nimbus computer`)](./architecture/local-compute.md#computer-use-computer-use-nimbus-computer) · [Multimodal I/O (`multimodal/`, `nimbus media`)](./architecture/local-compute.md#multimodal-io-multimodal-nimbus-media) · [Runtime tool generation (`toolgen/`, `nimbus tool`)](./architecture/local-compute.md#runtime-tool-generation-toolgen-nimbus-tool) · [Overnight sub-agent fleets (`fleet/`, `nimbus fleet`)](./architecture/local-compute.md#overnight-sub-agent-fleets-fleet-nimbus-fleet) · [Bring-your-own-frontier-model routing (`llm/`)](./architecture/local-compute.md#bring-your-own-frontier-model-routing-llm) |
| [Nimbus Gateway: Process Lifecycle](./architecture/gateway-process.md) | [Startup Sequence and Failure Modes](./architecture/gateway-process.md#startup-sequence-and-failure-modes) · [Layered config](./architecture/gateway-process.md#layered-config) · [AbortController scope in `engine.cancelStream`](./architecture/gateway-process.md#abortcontroller-scope-in-enginecancelstream) · [Cancellation boundary in `workflow.cancel`](./architecture/gateway-process.md#cancellation-boundary-in-workflowcancel) |
| [IPC Protocol](./architecture/ipc.md) |  |
| [Local Database Schema](./architecture/database.md) | [Concurrency & Consistency Model](./architecture/database.md#concurrency--consistency-model) · [Scaling Limits](./architecture/database.md#scaling-limits) |
| [Testing Architecture](./architecture/testing.md) |  |
| [Security Model](./architecture/security-model.md) | [Defense-in-depth contracts](./architecture/security-model.md#defense-in-depth-contracts) · [Active invariants summary](./architecture/security-model.md#active-invariants-summary) · [Threat-to-mitigation table](./architecture/security-model.md#threat-to-mitigation-table) |
| [Directory Structure](./architecture/directory-structure.md) |  |

## Overview

Nimbus is a local-first AI agent for DevOps engineers, security practitioners, and senior developers who run systems in production. It is composed of four primary subsystems, all hosted inside a single headless **Nimbus Gateway** process. Clients — the CLI, the Tauri 2.0 desktop app, or the VS Code extension — communicate with the Gateway exclusively over a local IPC socket. No subsystem is directly accessible from the client tier.

| Subsystem | Responsibility |
|---|---|
| **Nimbus Engine** | Cognitive loop: intent routing, planning, execution, memory |
| **MCP Connector Mesh** | Integration surface: unified interface to all cloud and local services |
| **Secure Vault** | Secrets layer: OS-native credential storage, zero plaintext exposure |
| **Extension Registry** | Plugin layer: sandboxed third-party MCP connectors + local marketplace |
| **Observability Layer** | Health model, index metrics, query latency ring buffer, bench harness, Prometheus endpoint, HTTP read API |

Starting in Phase 5, Nimbus also serves as a unified metadata layer for the data stack — dbt models, orchestration DAGs, warehouse schemas, and BI dashboards are indexed as first-class items so lineage queries resolve from the local index without additional warehouse or BI API calls. Row data and binary extracts never cross the connector boundary.

## Package Dependency Rules

To maintain strict subsystem isolation and ensure cross-platform portability, Nimbus enforces the following import rules:

```text
gateway    ← no imports from cli or ui
cli        ← IPC-only communication with gateway (no source imports)
ui         ← IPC-only communication with gateway (no source imports)
sdk        ← no imports from gateway, cli, or ui
@nimbus-dev/connectors  ← the connectors, consumed from npm (own repo)
```

These rules ensure that the Gateway remains headless and that clients remain thin, communicating exclusively via JSON-RPC 2.0. Types shared between the Gateway and CLI (such as agent briefs) are slimly mirrored in the CLI to avoid violating the IPC-only constraint.

## Data Flow Diagram

The diagram below shows the full data flow including the credential path from the Vault to the MCP Connector Mesh. Credentials are injected at connector spawn time via environment variables — they are never present in Engine context, and cross IPC only on a proven connection.

```mermaid
flowchart TD
    subgraph CLIENT_TIER ["Client Tier"]
        CLI["nimbus CLI\n(Bun + @clack/prompts)"]
        UI["Tauri 2.0 Desktop\n(React WebView)"]
    end

    subgraph GATEWAY ["Nimbus Gateway — Headless Bun Process"]
        IPC["IPC Layer\n(JSON-RPC 2.0\nDomain Socket / Named Pipe)"]

        subgraph ENGINE ["Nimbus Engine (Mastra)"]
            ROUTER["Intent Router\n(LLM Classification)"]
            PLANNER["Task Planner\n(Step Decomposition)"]
            HITL["HITL Consent Gate\n(Structural — executor-level)"]
            EXECUTOR["Tool Executor\n(MCP Client Dispatch)"]
            MEMORY["Memory Layer\n(Hybrid RAG)"]
            COMPOSER["Response Composer\n(Stream to IPC)"]
        end

        subgraph VAULT ["Secure Vault (PAL)"]
            DPAPI["Windows DPAPI"]
            KEYCHAIN["macOS Keychain"]
            LIBSECRET["Linux libsecret"]
            VAULT_MGR["Vault Manager"]
        end

        subgraph INDEX ["Local Index (bun:sqlite + sqlite-vec)"]
            META["Metadata Store"]
            EMBED["Embedding Store\n(vector search)"]
        end

        subgraph EXT_REG ["Extension Registry"]
            MANIFEST_STORE["Manifest + Hash Store"]
            EXT_PROC["Extension Child Processes\n(MCP stdio — sandboxed)"]
        end
    end

    subgraph MCP_MESH ["MCP Connector Mesh"]
        FS["Local Filesystem"]
        GDRIVE["Google Drive"]
        GMAIL["Gmail"]
        ONEDRIVE["OneDrive"]
        OUTLOOK["Outlook"]
        GITHUB["GitHub / GitLab / Bitbucket"]
        CICD["Jenkins / GitHub Actions / CircleCI"]
        CLOUD_INFRA["AWS / Azure / GCP"]
        K8S["Kubernetes"]
        MONITORING["Datadog / Grafana / PagerDuty"]
        EXT_MCP["3rd-Party Extension MCPs"]
    end

    subgraph CLOUD ["Cloud APIs"]
        GOOGLE_API["Google APIs"]
        MS_GRAPH["Microsoft Graph"]
        GIT_APIS["GitHub / GitLab / Bitbucket APIs"]
        CICD_APIS["Jenkins / Actions / CircleCI APIs"]
        CLOUD_APIS["AWS / Azure / GCP APIs"]
        MONITOR_APIS["Datadog / Grafana / PagerDuty APIs"]
        THIRD_PARTY["3rd-Party APIs"]
    end

    CLI -->|"JSON-RPC"| IPC
    UI  -->|"JSON-RPC"| IPC
    IPC --> ROUTER
    ROUTER --> PLANNER
    PLANNER --> HITL
    HITL -->|"Approved / Not Required"| EXECUTOR
    HITL -->|"Consent request"| IPC
    IPC -->|"Consent response"| HITL
    HITL -->|"Rejected → abort + log"| COMPOSER
    EXECUTOR <--> MEMORY
    EXECUTOR --> COMPOSER
    COMPOSER --> IPC
    MEMORY <--> META
    MEMORY <--> EMBED
    EXECUTOR --> MCP_MESH
    VAULT_MGR --> DPAPI & KEYCHAIN & LIBSECRET
    VAULT_MGR -->|"Credentials injected at\nconnector spawn (env)"| MCP_MESH
    MCP_MESH --> CLOUD
    MCP_MESH <--> INDEX
    EXT_REG --> EXT_PROC
    MANIFEST_STORE -->|"SHA-256 verify on startup"| EXT_PROC
    EXT_PROC -->|"MCP stdio"| EXT_MCP
    EXT_MCP --> THIRD_PARTY
```
