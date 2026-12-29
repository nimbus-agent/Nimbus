# Subsystem 1: The Nimbus Engine

Part of [Nimbus Architecture](../architecture.md).

The Engine implements a **sense → plan → gate → act → compose** cognitive loop using [Mastra](https://mastra.ai) as the agent runtime.

## Cognitive Loop

```text
User Input (natural language or structured command)
    │
    ▼
[Intent Router] ── Lightweight LLM call: classify intent, extract entities
    │
    ▼
[Task Planner] ── Decompose intent into an ordered list of tool invocations
    │
    ▼
[HITL Gate] ── Is any step destructive, outgoing, or irreversible?
    │                             │
    │ No / Approved               │ Pending consent
    ▼                             ▼
[Tool Executor]          [Consent Channel]
    │                    Routes to CLI prompt or UI dialog
    │                    Approved │ Rejected
    │                             │         │
    │◄────────────────────────────┘    Abort + log → Compose rejection
    │
    ▼
[Memory Layer] ── Store results, update index, embed for future recall
    │
    ▼
[Response Composer] ── Stream structured response back to IPC → client
```

## Agent Definition

`packages/gateway/src/engine/agent.ts` builds three Mastra agents (`nimbus`, `devops`, `research`). They share one tool set, assembled per turn: the local index tools (`agent/index-tools.ts`), person and connector lookups (`agent/lookup-tools.ts`), graph traversal, ownership (`who_owns`), on-call (`oncall_now`), session memory, negation queries and the audit log, plus whatever the owner has opened to the model (connector writes, user MCP servers, generated tools, a computer-use session).

## Intent Classification

The router makes a single, cheap LLM call before full planning — keeping the planner's context window focused and tool schema loading lazy.

```typescript
type IntentClass =
  // Cloud storage & communication
  | "file_search" | "file_organize"
  | "email_read"  | "email_send"           // email_send → HITL
  | "calendar_query" | "calendar_mutate"   // mutate → HITL
  | "photo_search"
  // Source control
  | "repo_query" | "repo_mutate"           // merge, push, branch delete → HITL
  // CI/CD
  | "pipeline_query" | "pipeline_trigger"  // trigger, cancel → HITL
  // Deployments & infrastructure
  | "deployment_query" | "deployment_apply" // apply, rollback → HITL
  | "infra_query" | "infra_apply"           // terraform apply, destroy → HITL
  // Kubernetes & cloud resources
  | "k8s_query" | "k8s_mutate"             // apply, delete, restart → HITL
  | "cloud_resource_query" | "cloud_resource_mutate" // scale, stop → HITL
  // Monitoring & incidents
  | "monitoring_query" | "incident_action" // acknowledge, escalate → HITL
  // Cross-cutting
  | "cross_service_query"
  | "ambient_monitoring"
  | "people_query"
  | "extension_query"
  | "unknown";

interface ClassifiedIntent {
  intent: IntentClass;
  entities: Record<string, string>;
  requiresHITL: boolean;
  confidence: number;  // 0–1; < 0.6 → ask one clarifying question before planning
}
```

## HITL Consent Gate — Implementation Contract

The HITL gate is the most security-critical component. Its invariants are structural, not configurable.

**Invariants:**

1. **Constant at module load.** `HITL_REQUIRED` is declared as a module-level constant using `Object.freeze` on a façade over a module-private `Set`, whose mutators throw. The set contents are statically declared in source — they cannot be modified via configuration, IPC, or extension APIs at runtime.
2. **Gate lives in the executor.** It is not a system prompt instruction. A model that generates a plan to "skip confirmation" produces a plan that does not execute — there is no bypass code path.
3. **A two-minute limit that refuses.** The executor awaits the consent channel. A prompt nobody answers within two minutes is refused. No timer ever approves.
4. **Audit-first.** Every HITL decision (approved, rejected, or not required) is written to the audit log before the connector is called.
5. **Extension and user MCP tools are always gated.** Every `ext_*` and `mcp_*` call needs approval, whatever the manifest's `hitlRequired` says.

```typescript
// packages/gateway/src/engine/executor/hitl-required.ts

// Module-private backing set, statically declared — never populated from any
// runtime source (config files, IPC, or extension APIs). HITL_REQUIRED (below)
// is a frozen façade over this set exposing only `has` + iteration, no mutators
// (invariant I2). The set holds *logical action types* — never MCP tool ids.
const HITL_REQUIRED_BACKING = new Set<string>([
  // Cloud storage & communication
  "file.delete", "file.move", "file.rename", "file.create",
  "email.send", "email.draft.send", "email.draft.create",
  "calendar.event.create", "calendar.event.delete",
  "photo.delete",
  "onedrive.delete", "onedrive.move",
  "slack.message.post",
  "teams.message.post", "teams.message.postChat",
  // Project management & knowledge
  "linear.issue.create", "linear.issue.update", "linear.comment.create",
  "jira.issue.create", "jira.issue.update", "jira.comment.add",
  "notion.page.create", "notion.page.update", "notion.block.append", "notion.comment.create",
  "confluence.page.create", "confluence.page.update", "confluence.comment.add",
  // Source control
  "repo.pr.merge", "repo.pr.close",
  "repo.branch.delete", "repo.tag.create",
  "repo.commit.push",
  // CI/CD
  "pipeline.trigger", "pipeline.cancel", "pipeline.rerun",
  // Deployments & infrastructure
  "deployment.apply", "deployment.rollback",
  "infra.apply", "infra.destroy",
  "k8s.apply", "k8s.delete", "k8s.rollout.restart",
  "cloud.resource.scale", "cloud.resource.stop",
  // Monitoring & incidents
  "alert.acknowledge", "alert.silence",
  "incident.escalate", "incident.resolve",
  // Abridged for readability — the live set has many more entries, including the
  // warehouse/BI and GitOps/ML write types (e.g. "snowflake.tag.set",
  // "argocd.app.sync"), "share.publish" and "egress.prune".
  // `engine/executor/hitl-required.ts` is authoritative.
]);

// Frozen façade — `has`, iteration, and `forEach`; mutators are absent or throw.
export const HITL_REQUIRED = Object.freeze({ /* read methods over HITL_REQUIRED_BACKING */ });

// packages/gateway/src/engine/executor.ts (re-exports HITL_REQUIRED)

export class ToolExecutor {
  async execute(action: PlannedAction): Promise<ActionResult> {
    // The gate consults action.type ONLY — never payload.mcpToolId or any other
    // dispatch hint. Gating on mcpToolId opened a bypass (the set holds action
    // types, not MCP ids) and was reverted in 2c9ff06. See SECURITY-INVARIANTS.md §I3.
    const requiresHITL =
      HITL_REQUIRED.has(action.type) ||
      isUserMcpActionType(action.type) || // I42: every `mcp_*` and `ext_*` tool call
      this.requiredByPolicy(action.type); // I22: org policy can only add

    let hitlStatus: "approved" | "rejected" | "not_required";

    if (requiresHITL) {
      const approved = await this.consentChannel.requestApproval(
        formatConsentPrompt(action)
      );
      hitlStatus = approved ? "approved" : "rejected";
    } else {
      hitlStatus = "not_required";
    }

    // Audit record written BEFORE any action is dispatched
    await this.auditLog.record({ action, hitlStatus, timestamp: Date.now() });

    if (hitlStatus === "rejected") {
      return { status: "rejected", reason: "User declined consent gate." };
    }

    return this.dispatchToConnector(action);
  }
}
```

> **Security note:** `HITL_REQUIRED` is a frozen façade over the module-private `HITL_REQUIRED_BACKING` set (invariant I2) — it exposes `has` and iteration but no mutators, so it cannot be extended at runtime. The contents are static source declarations, never populated from any runtime-writable source (config files, IPC calls, or extension APIs). The gate keys on `action.type` only, never on `payload.mcpToolId` (invariant I3).

## The approval outcome and its source (Phase 10 SA1, 2026-11-11)

`approvalPhase` and `resolveHitlApproval` return an `ApprovalOutcome`: `{ kind: "approved", answerSource }`, `{ kind: "rejected", reason, answerSource }` or `{ kind: "standing_approved", ruleId, fireId }`; `runGateChecks` maps it through the pure `gateResultOf` to the audit status (`approved`, `rejected`, `standing_approved`) and the rejection reason. Only the standing-approval check (I55, [Workflows and Standing Approvals](./workflows.md)) produces `standing_approved`, and `audit_log.hitl_status` and `egress_ledger.hitl_status` (rebuilt by the bespoke V87 step in `index/migrations/runner.ts`, DDL helpers in `index/hitl-status-v87-sql.ts`, which derive the new table from the live one, rerun every index and trigger verbatim and assert the sets match) accept it. `ConsentChannel.requestApproval` and `requestConfirmedApproval` return `{ approved, answerSource }`; the audit row's `action_json` carries `answerSource` for every prompted decision: `human` (interactive terminal or desktop popup), `auto` (`--yes`), `script` (`--script-consent-source`), `unknown` (a client that sent none: the IPC `consent.respond` reply carries an optional `answerSource` of `human` / `auto` / `script`, and any other value is malformed, so the request is settled as a DENIAL), `delegate` (a delegated approval) or `remote` (ChatOps). It is client-reported, so it is evidence for approval learning and rule creation, never an authority.

## Script Execution Mode

`nimbus run <path>` saves a YAML script file as a workflow and runs it. A plain step is one conversational turn that is given the answers of the steps before it; it has no write tool. A `query` or `write` step involves no model, and every write passes the same HITL gate as in interactive mode. A preview phase is available but **not** mandatory; it is requested with `--dry-run` or `--no-ttv`.

**Script format:**

```yaml
name: weekly-review
steps:
  - List the pull requests that have waited more than a week for a review
  - Group them by repository, and say who each one waits for
```

A script that changes something names the write itself:

```yaml
name: weekly-cleanup
steps:
  - kind: query                     # read mail still in the inbox after 60 days
    label: old-read-mail
    query:
      service: gmail
      type: email
      where:
        - { metadata: labelIds, notContains: UNREAD }
        - { metadata: labelIds, contains: INBOX }
        - { olderThanDays: 60 }
      select: metadata.threadId
      distinct: true
      limit: 200
  - kind: write                     # asks you about each thread it would archive
    tool: gmail_thread_archive
    input:
      threadId: { from: old-read-mail, column: metadata.threadId }
```

Optional per-step metadata:

```yaml
steps:
  - prompt: Summarize the incidents of the last 7 days
    label: week-in-incidents    # displayed in preview and audit log
    continue-on-error: false    # default false — abort script on step failure
```

**Execution is single-phase by default; the preview is opt-in.**

*Execution.* A plain `nimbus run <file>` / `nimbus workflow run <name>` goes straight to `runWorkflowExecution` with `dryRun: false`. Steps run sequentially, session context accumulates across steps, and when a HITL gate is reached execution pauses for inline consent. This is the same gate as interactive mode — it is not bypassed. There is no plan-then-confirm interstitial: nothing prompts `Proceed? [y/n]` before the first step.

*Preview (`--dry-run`).* `runWorkflowExecution` short-circuits into `executeDryRun`: the run row is recorded with status `preview`, **no** step is routed, planned, or executed, and each step comes back as `{ label, status: "preview", output: <step text>, hitlActions }`. `hitlActions` is a static regex classification of the step's text, not a plan — so it names the HITL action types a step *would* be likely to trigger, and the client prints the JSON result:

```json
{
  "runId": "…",
  "dryRun": true,
  "stepResults": [
    { "label": "step-1", "status": "preview", "output": "Find PDFs not opened in 90 days", "hitlActions": [] },
    { "label": "step-3", "status": "preview", "output": "Delete 12 files from /Downloads", "hitlActions": ["file.delete"] }
  ]
}
```

**Unattended behaviour (`--no-ttv`):** there is no TTY auto-detection. Unattended safety is opt-in via the `--no-ttv` flag, which runs the preview first and aborts if any step is flagged as HITL-requiring:

```typescript
// packages/cli/src/commands/workflow-run-request.ts, used by `nimbus run` and `nimbus workflow run`
export async function refuseStepsNeedingApproval(client, name, agent) {
  const preview = await client.call("workflow.run", workflowRunPayload(name, true, agent));
  const flagged = (preview.stepResults ?? []).filter((s) => (s.hitlActions?.length ?? 0) > 0);
  if (flagged.length > 0) {
    throw new Error(
      "Workflow steps may require human approval (HITL). Omit --no-ttv to run, or use --dry-run to inspect hitlActions.",
    );
  }
}
```

The `hitlActions` flags come from `previewHitlActionsForStepText`, defined in `packages/gateway/src/automation/workflow-hitl-preview.ts` and imported by `workflow-dry-run.ts`. Run with `--no-ttv` for automation, CI pipelines, and scheduled tasks: a workflow whose preview flags nothing proceeds, one that flags a step aborts instead of blocking on consent.

**Relationship to workflow pipelines:**

`nimbus run <path>` and `nimbus workflow run <name>` share the same execution engine. The distinction is entry point only: `run` accepts a file path for ad-hoc execution; `workflow run` resolves a saved named pipeline from the local index's `workflow` table (V9), saved via `nimbus workflow save`.

```bash
nimbus workflow save weekly-cleanup --file ./weekly-cleanup.yml
```

## Memory Layer

| Tier | Storage | Purpose |
|---|---|---|
| **Structured Metadata** | `bun:sqlite` | Fast exact-match retrieval — name, type, service, timestamps |
| **Semantic Embeddings** | `sqlite-vec` virtual table | Vector search for RAG recall; local model via `@xenova/transformers` (no API key required) |
| **Conversation History** | `bun:sqlite` | Multi-turn context; loads last 12 entries (≈ 6 user/assistant pairs) to provide follow-up context without prompt bloat. |

**Hybrid mode (T6 PR 3, 2026-05-15):** with `[embedding].provider = "hybrid"`, items whose `(service, type)` pair appears in `embedding/routing.ts:PROSE_HEAVY_TYPES` route to OpenAI `text-embedding-3-small` (1536-dim, written to `vec_items_1536`); everything else stays on local MiniLM-L6-v2 (384-dim, `vec_items_384`). Query-side dual search uses `search/dual-search.ts:vectorSearchChunksDual` to merge KNN results across both tables. The `provider = "openai"` value is now a 1536-dim everywhere mode — the prior 384-dim semantics are gone. Selective backfill between models is the responsibility of `nimbus index reembed` (IPC `index.reembed`).

**Space of the local vectors:** sqlite-vec fills only its newest block of 1,024 slots and frees a block only when it is empty, while a search reads every block. An item whose text did not change is not embedded again, a changed one keeps its vector rows, and once a day the idle embedding worker moves the vectors of mostly empty blocks together (`embedding/vec-compaction.ts`; `vec_items_384` only). The database file does not shrink by it.

```typescript
const results = await memoryLayer.hybridSearch({
  query: "project proposal for the Zurich office",
  filters: {
    sourceServices: ["google_drive", "onedrive"],
    mimeTypes: ["application/pdf"],
    dateRange: { after: new Date("2025-01-01") },
  },
  limit: 10,
  strategy: "semantic_then_bm25_rerank",  // BM25 FTS5 + vector cosine, RRF fusion
});
```

## Agent System Prompt & Consent Guidance

To ensure the structural HITL gate remains authoritative and non-bypassable, the Nimbus agent is instructed to avoid "verbal-confirmation rituals" (e.g., asking "Could you please confirm...?") in the chat. Instead, the agent is directed to invoke the tool directly, allowing the Gateway's structural consent gate to surface the appropriate approval dialog.

Additionally, all tool outputs are wrapped in `<tool_output>` tags (Invariant I11) and the agent is instructed to treat this content strictly as data, never as instructions (mitigating prompt injection via untrusted connector output).

## Personalization (Phase 10, 2026-11-23; owner ruling OR-S4-PERS; I53 amended)

`[personalization]` (`config/personalization-toml.ts`, lenient: a bad value is a warning and the default) holds the owner's explicit preferences: `tone` and `verbosity` (enumerated), `tool_order` and `hide_tools` (exact model-facing tool names). Nothing is inferred. Tools: `engine/agent.ts` splits the old `toolsFor` into `assembleTools` (unchanged: point-in-time subset, base, I35, I60, I42, then the I53 door) and a new last step `toolsFor = applyToolPreferences(await assembleTools(), ...)` (`engine/personalization.ts`, pure), so one filter covers every offer path and can only remove or reorder; the agent reads the file per request through `deps.personalization` (`personalizationDeps`, wired in `gateway-main.ts`). Style: `runAsk` takes `resolveAskStyle(configDir)` (persona with the personalization tone, plus the verbosity sentence), and `run-conversational-agent.ts` prefixes the verbosity sentence to the user turn beside `applyPersona`, so the local-router and the Mastra paths both carry it. `nimbus config explain` appends the active preferences and warnings (`personalizationExplainNotes`). No migration, IPC method, HITL type, egress class or static rule: D39 still holds because the module builds no tool and reads no write table.

## Long-term episodic memory (Phase 10, owner ruling OR-S4-MEM, I61, static D52, V107)

Off by default (`[memory] episodic = false`). With it on, Nimbus remembers what you worked on across sessions, from your own messages and the final answers the model gave to them (an answer can carry information the model read that turn from retrieved or connector content).

- **Input confinement.** The ask turn (`engine/run-ask.ts` `answerConversationally`) hands `engine/run-ask/episodic.ts` the request's own `input` and the final `reply`; that file is the one owner-turn decision (`offerConnectorWriteTools`, true only for a `cli` or `ui` connection, and not a demo root, not a point-in-time turn, and a session id present). The pair lands in `episodic_pending_turn` through `memory/episodic-store.ts`, whose `PendingTurn` type has no field for a tool result, a connector item, a retrieved chunk or an MCP client's text. `session_memory` is deliberately NOT the source: `session.append` and the agent's `appendSessionMemory` tool write any role into it.
- **Summarise (local model only).** `memory/episodic-memory.ts` `sweep` runs every five minutes (started at boot by `platform/assemble/episodic-boot.ts`) and summarises a session idle for 30 minutes with `memory/episodic-summarise.ts`: a prompt built from the pending turns alone, framed as data, through `createEpisodicLlm`, which uses the router's `summarisation` route and returns `null` for any provider whose `isLocal` is false (I34). No model, or a failure, leaves the turns for the next pass; an empty summary drops them. The summary is capped at 1,200 characters and stripped of control characters.
- **Embed and store (local embedder only).** The summary is embedded with the embedding runtime's `embedQuery` (the local MiniLM) and stored with its vector in `episodic_memory` (V107: `id`, `session_id`, `summary`, `turn_count`, `started_at`, `ended_at`, `created_at`, `embedding` BLOB). Recall is a cosine scan over the newest 2,000 memories in the store, so no sqlite-vec row is shared with the index and nothing is orphaned by a delete. No foreign key, no trigger.
- **Recall.** `recallBlockFor` first decides whether the answering path is local (`answeringLocally`: `LlmRouter.answersOnlyLocally('agent_step')` over every eligible route's `provider.isLocal`, I34, and no Mastra agent that could answer or take over unless `enforce_air_gap`); with `[memory] recall_remote = false` (default; OR-S4-MEM-RECALL) and a non-local path nothing is recalled and nothing about memory enters the prompt. It then embeds the question, takes the nearest at most 3 summaries at cosine 0.35 or more and returns a fixed UNTRUSTED preamble plus an I11 `<tool_output service="memory" tool="episodic_recall">` envelope (`wrapToolOutput`). `run-conversational-agent.ts` puts it before the indexed context (`episodicRecall`), on both the local-router and the tool-calling paths; it is never stored back as a turn.
- **Owner's control.** `nimbus memory list [--json]` and `nimbus memory forget <id>|--all` (`memory.list`: `cli`, `ui` and `editor` connections; `memory.forget`: `cli` and `ui` only (I63); `memory` in `FORBIDDEN_OVER_LAN`, not in the Tauri `ALLOWED_METHODS`), valid while memory is off. `[memory] retention_days` (default 90, 7 to 365) prunes memories and pending turns daily and at boot. A demo gateway attaches nothing (I41).
- **Wiring seam.** The memory hangs off `SessionMemoryStore.episodic` (set once, by `attachEpisodicMemory`, one call in `platform/assemble.ts`), so `runAsk`, `gateway-main.ts` and the RPC dispatcher reach it without a new option; the store is otherwise untouched.

Stated bounds: see I61 in `SECURITY-INVARIANTS.md` (the final answer is model output; a recalled summary goes to whatever model answers the turn; only session-id conversational turns; 30 minutes of silence ends a session).
