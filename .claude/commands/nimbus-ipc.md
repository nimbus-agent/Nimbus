---
name: nimbus-ipc
description: >
  Complete reference for the Nimbus Gateway IPC layer: JSON-RPC 2.0 conventions, all
  method namespaces, notification + streaming patterns, the Tauri allowlist, error codes,
  and the checklist for adding a new method. Use when adding an IPC method, designing a
  notification, wiring an IPC call from CLI/UI, choosing a method name/namespace, deciding
  notification-vs-response or how to stream, checking Tauri-frontend exposure safety, or
  debugging an IPC contract. Consult before any code that touches packages/gateway/src/ipc/.
---

# Nimbus IPC Reference

## Transport

JSON-RPC 2.0 over a **local-only** domain socket (macOS/Linux) or named pipe (Windows). There is no TCP surface — the Gateway is never reachable over the network except via the opt-in encrypted LAN server (`packages/gateway/src/ipc/lan-server.ts`).

| Platform | Socket path |
|---|---|
| Windows 10+ | `\\.\pipe\nimbus-gateway` |
| macOS 13+ | `$TMPDIR/nimbus-gateway.sock` (defaults to `/tmp/nimbus-<uid>/nimbus-gateway.sock`, a private `0700` folder) |
| Ubuntu 22.04+ | `$XDG_RUNTIME_DIR/nimbus-gateway.sock` (defaults to `<tmpdir>/nimbus-<uid>/nimbus-gateway.sock`, a private `0700` folder, if `XDG_RUNTIME_DIR` is unset or empty) |

Use `PlatformServices` to resolve the path — never hardcode it.

---

## Method Naming Convention

```
namespace.methodName
```

- **namespace** — lowercase, matches the subsystem (e.g. `engine`, `llm`, `connector`)
- **methodName** — camelCase (e.g. `listModels`, `askStream`)
- **Notifications** follow the same pattern but are sent server→client with no `id` and no response expected

❌ Wrong: `getConnectorList`, `LLM_LIST_MODELS`, `nimbus/connector/list`
✅ Right: `connector.listStatus`, `llm.listModels`

---

## Requests vs Notifications

| Type | Has `id` | Expects response | Direction | Use for |
|---|---|---|---|---|
| **Request** | yes | yes | client→server | Queries, commands, one-shot fetches |
| **Response** | yes (matching) | — | server→client | Reply to a request |
| **Notification** | no | no | server→client | Async events, progress streams, health changes |

When a method needs to stream results, it returns a handle immediately and emits notifications:

```
→ engine.askStream({ input })           request  →  { streamId }
← engine.streamToken { streamId, token }           notification (×N)
← engine.streamDone  { streamId, result }          notification (×1)
← engine.streamError { streamId, error }           notification (on failure)
```

---

## Complete Method Registry

### `engine.*` — Agent queries

| Method | Type | Params | Returns / Emits |
|---|---|---|---|
| `engine.askStream` | request | `{ input, sessionId?, agent? }` | `{ streamId }` → see streaming notifications below |
| `engine.cancelStream` | request | `{ streamId }` | cancels an in-flight stream |
| `engine.getSessionTranscript` | request | `{ sessionId }` | session transcript rows (requires a configured local index) |

**Streaming notifications (engine):**

| Notification | Payload |
|---|---|
| `engine.streamToken` | `{ streamId, token }` |
| `engine.streamDone` | `{ streamId, result }` |
| `engine.streamError` | `{ streamId, error }` |

---

### `agent.*` — `agent.invoke` and its stream

| Method / notification | Type | Description |
|---|---|---|
| `agent.invoke` | request | One turn through the shared `runAsk` pipeline (`{ input, stream?, sessionId? }`) — the pipeline `nimbus ask` and the ChatOps read path also use |
| `agent.chunk` | notification | `{ streamId?, text }`, sent while `agent.invoke` or `workflow.run` runs with `stream: true` |
| `agent.gasLimitReached` | notification | `{ limit: "steps", cap, used, streamId? }`, UNICAST to the session that called `agent.invoke` (streaming or not) when the `NIMBUS_ASK_MAX_STEPS` step budget stopped the turn while the model still wanted tools. Never broadcast, not a `gateway.event` kind, not classified in the Tauri bridge. The reply carries the same fact as a deterministic disclosure line, which is all ChatOps / `workflow.run` / `engine.askStream` get |

**Not emitted: `agent.subTaskProgress`, `agent.hitlBatch`.** Older text documented these (and a
broadcast `agent.gasLimitReached`) as the multi-agent orchestration events, with a `HitlAction`
payload, but nothing in `packages/gateway/src` emits the first two. A depth or tool-call limit makes
`AgentCoordinator.run` throw a typed `AgentLimitError` (message prefix `ERR_AGENT_LIMIT_REACHED:`,
surfacing as `<agent>.briefError` — no notification and no JSON-RPC error code), and consent
reaches the acting client as a unicast `consent.request` (with the `streamId` when an `engine.askStream`
run raised it), answered with `consent.respond` (in the TUI by
`packages/cli/src/tui/use-consent.ts`).

---

### `llm.*` — Local model management

| Method | Type | Description |
|---|---|---|
| `llm.listModels` | request | The models each server lists (one listing per server, however many routes it has); `loaded` says whether a model is in memory now, where the server can tell (Ollama) |
| `llm.getStatus` | request | `{ available }` — for each provider id, whether it answers |
| `llm.status` | request | Every registered route with its own availability (`getRouteStatuses`) — a richer, per-route successor to `llm.getRouterStatus`, not a drop-in replacement; the two payload shapes have diverged |
| `llm.pullModel` | request | Triggers Ollama pull; streams `llm.pullProgress` notifications |
| `llm.cancelPull` | request | Cancels an in-flight `llm.pullModel` by `pullId` |
| `llm.loadModel` | request | Puts an Ollama model into memory; refused for every other provider. Answers after 20 s at the latest: `isLoaded: false` means still loading, and `llm.modelLoaded` or `llm.modelLoadFailed` tells the end |
| `llm.unloadModel` | request | Takes an Ollama model out of memory, and answers once Ollama no longer lists it; refused for every other provider, and an error while Ollama is still using the model |
| `llm.setDefault` | request | Pins a task type to a model in `[llm.tasks]`, like `llm.use` |
| `llm.getRouterStatus` | request | Current routing decision per task type (pre-route-list; kept for backwards compatibility) |
| `llm.use` | request | Pins a task type to a specific route id, persisting the pin to `[llm.tasks]` in `nimbus.toml` |

**Notifications (llm):**

| Notification | Payload |
|---|---|
| `llm.pullProgress` | `{ pullId, provider, modelName, status, completedBytes?, totalBytes? }` |
| `llm.pullCompleted` / `llm.pullFailed` | `{ pullId, provider, modelName }`, a failure with `error` |
| `llm.modelLoaded` / `llm.modelUnloaded` | `{ provider, modelName }` |
| `llm.modelLoadFailed` | `{ provider, modelName, error }`, only for a load that failed after `llm.loadModel` had answered |

---

### `connector.*` — Connector health and management

| Method | Type | Description |
|---|---|---|
| `connector.listStatus` | request | All connectors with current sync + health state |
| `connector.healthHistory` | request | Recent health transitions |

Also registered: `connector.status`, `connector.sync`, `connector.pause`, `connector.resume`,
`connector.remove`, `connector.reindex` (HITL-gated), `connector.setConfig`, `connector.setInterval`,
`connector.auth`, `connector.addMcp`, `connector.detectLocalAuth` and `connector.adoptLocalAuth`
(`auth`, `addMcp`, `detectLocalAuth` and `adoptLocalAuth` are LAN-forbidden; `auth` is also
secret-carrying, so I62 refuses it on an unproven local connection). Derive the live set from
`ipc/connector-rpc.ts` before relying on this list.

**Notifications (connector):**

| Notification | Payload |
|---|---|
| `connector.healthChanged` | `{ name, health, degradationReason?, fromState, reason, occurredAt }` |
| `connector.configChanged` | emitted after a connector's config changes |

Health states: `healthy` \| `not_configured` \| `degraded` \| `error` \| `rate_limited` \| `unauthenticated` \| `paused`

---

### `watcher.*` — Watcher CRUD

| Method | Type | Description |
|---|---|---|
| `watcher.list` | request | All watchers with enabled state + last-fired time |
| `watcher.create` | request | Create a new watcher |
| `watcher.delete` | request | Delete a watcher |
| `watcher.pause` / `watcher.resume` | request | Disable / re-enable a watcher by `id` |
| `watcher.listHistory` | request | Past fire events for a watcher (`{ watcherId, limit }`) |
| `watcher.listCandidateRelations` | request | Graph relations to offer for a new watcher: those it can fire with |
| `watcher.validateCondition` | request | Check a graph predicate before saving it, and count the items since `sinceMs` that satisfy it; with `conditionType`, only the items that condition looks at |

There is no `watcher.update` handler (the LAN `WRITE_METHODS` set still names one). A firing is
broadcast as `watcher.fired` on the `gateway.event` envelope.

---

### `workflow.*` — Pipeline management

| Method | Type | Description |
|---|---|---|
| `workflow.list` | request | All saved workflow pipelines |
| `workflow.save` | request | Create or replace a pipeline |
| `workflow.delete` | request | Delete a pipeline |
| `workflow.run` | request | Execute a pipeline (supports `dryRun: true`; streams `agent.chunk` with `stream: true`) |
| `workflow.cancel` | request | Abort a run by its client-chosen `streamId`; honoured at the next step boundary |
| `workflow.listRuns` | request | Run history with per-step status |
| `workflow.scheduleList` | request | Scheduled workflows: cron, zone, next and last fire, last run status, any blocked run (Phase 10 SA4; renderer-safe read) |
| `workflow.unschedule` | request | Clear a workflow's schedule (LAN write method; not on the renderer allowlist) |
| `workflow.resume` | request | Continue a run blocked on an approval, `{ runId, discard? }`; local `cli`/`ui` only, LAN-forbidden (Phase 10 SA4) |
| `workflow.export` | request | `{ name, author? }` -> `{ bundle, fingerprint, stepsSha256, issuedAt }`: sign a saved workflow with the share key (I59). `cli`/`ui` only (a write, I63: never `editor`), LAN-forbidden, demo-refused, not on the renderer allowlist |
| `workflow.import` | request | `{ bundle, replace?, acceptSignerChange?, signer?, schedule?, scheduleTz?, dryRun? }`: import a signed workflow bundle after the owner's human approval of the verbatim steps (I59, HITL type `workflow.import`, never delegable, never an MCP proposal). `cli`/`ui` only, LAN-forbidden, demo-refused, not on the renderer allowlist; `workflow.list` adds `source` for those kinds only |

---

### `index.*` — Read-only index queries (plus CLI-only reembed)

Read methods never mutate data. The LAN allowlist admits them (except `index.demoSymbol`, which is LAN-forbidden; I5), but a paired peer cannot call them: the LAN server dispatches only federation methods (`federation-server.ts` `onMessage` → `dispatchFederationRpc`). The `index.reembed*` write methods are **CLI-only** — NOT in the Tauri renderer allowlist (I7), and listed by full method name in `FORBIDDEN_OVER_LAN` (I5).

| Method | Type | Description |
|---|---|---|
| `index.queryItems` | request | Structured filter query over indexed items (`nimbus query`). Params: `services`, `types`, `sinceMs`, `untilMs`, `limit`, `notTouching`, `noDownstreamIncident`, `explain`, `at`, `cursor` (`{ modifiedAt, indexPrimaryKey }`). Order `modified_at DESC, id DESC`. The plain path returns `hasMore` and `nextCursor` (`{ modifiedAt, indexPrimaryKey }`, or `null` on the last page); `cursor` is refused with `-32602` alongside `at` or the negations. A pass is a position, not a snapshot: a row that moves newer than the cursor, into the part already read, is missed; one that moves older can appear twice (see `docs/architecture.md`) |
| `index.querySql` | request | Guarded read-only SQL (`nimbus query --sql`); kept OFF the Tauri allowlist |
| `index.searchRanked` | request | Ranked hybrid BM25 + vector search. Params: `name`, `service`, `itemType`, `limit`, `semantic`, `contextChunks`, `envelope`, `at`, `sinceMs`, `untilMs`. The window is inclusive on `modified_at`, applied before ranking, `null` or absent is unbounded, and `at` alongside it is `-32602` |
| `index.metrics` | request | Per-service item counts and one global embedding-coverage figure (the only method in this table on the Tauri allowlist) |
| `index.health` | request | Index QUALITY — per-connector embedding coverage, staleness, a 0-100 score (`nimbus index health`) |
| `index.regraph` | request | Re-run the graph populator over existing rows (`nimbus index regraph`). CLI-only; `FORBIDDEN_OVER_LAN` (I5), like the other write-class index methods |
| `gateway.restartCheck` | request | `nimbus init`'s question before a restart: folder loaded, approvals waiting, tasks running, desktop app connected; `cli`/`ui` only, LAN-forbidden |
| `gateway.stop` | request | `nimbus stop`: the gateway ends in order. Params: `pid` (must be this gateway's), `force`. Returns `{ stopping, changes: [{ what, startedAt }] }`; refused (`stopping: false`) while an approved infrastructure change runs, unless `force`; `cli`/`ui` only, LAN-forbidden, not on the Tauri allowlist |
| `index.demoSymbol` | request | `nimbus init`'s `file:line` hint from this machine's index; LAN-forbidden |
| `index.reembed` | request | Selectively re-embed items to a target model. Returns `{ jobId }`; emits `index.reembedProgress` / `index.reembedDone` / `index.reembedError` notifications. CLI-only — NOT in Tauri allowlist; NOT LAN-callable (T6 PR 3). |
| `index.reembedCancel` | request | Cancel an in-flight reembed job by `{ jobId }`. Returns `{ cancelled: boolean }`. |

**Notifications (index):**

| Notification | Payload |
|---|---|
| `index.reembedProgress` | `{ jobId, done, total, skipped }` per batch (T6 PR 3) |
| `index.reembedDone` | `{ jobId, succeeded, skipped, durationMs }` on completion (also fires for dry-runs with `dryRun: true` + `planned`) |
| `index.reembedError` | `{ jobId, code, message }` on fatal abort (vault key missing, unknown model, auth failure) |

---

### Health and diagnostics (read-only)

There is no `status.*` namespace.

| Method | Type | Description |
|---|---|---|
| `gateway.ping` | request | Gateway uptime |
| `diag.snapshot` | request | Version, connector health, index metrics |
| `connector.listStatus` | request | All connectors with health and last sync |

---

### `session.*` — RAG session memory

| Method | Type | Description |
|---|---|---|
| `session.append` | request | Add a turn to a session |
| `session.recall` | request | Recall a session's related chunks |
| `session.clear` | request | Clear session chunks |
| `session.list` | request | Active sessions |

---

### `updater.*` — Auto-update (Phase 4)

Gateway-side, for headless installs. Not renderer-callable since Phase 9 slice 4a: the desktop app updates itself (gateway and CLI included) through its own `desktop_update_*` Tauri commands, and a desktop gateway defers every update to it.

| Method | Type | Description |
|---|---|---|
| `updater.requestDesktopCheck` | request | `{}` → `{ delivered }`: `nimbus update` in a desktop install asks the connected app to check now. Answered even with no updater configured (a desktop install has none); LAN-forbidden with the namespace; not on the Tauri allowlist |
| `updater.applyUpdate` | request | User-initiated; verifies Ed25519 signature before applying. Refuses with `ERR_UPDATER_INSTALL_UNSUPPORTED` (-32000) before any download while no platform installer is wired — today, every platform |

**Notifications (updater):**

| Notification | Payload |
|---|---|
| `updater.updateAvailable` | `{ version, notes }` — emitted on Gateway startup if newer version found |
| `updater.desktopCheckRequested` | `{}` — sent ONLY to connections that declared `ui` (the desktop app) when `updater.requestDesktopCheck` runs; the app checks its own release manifest (Phase 9 slice 4c-1) |
| `updater.rolledBack` | `{ reason }` — emitted if corrupted binary triggers rollback |

---

### `voice.*` — Voice interface (Phase 4) — NOT WIRED

No production code constructs a `VoiceService` (`ctx.options.voiceService` is set only in tests), so every `voice.*` call falls through to `Method not found`. Do not document or build on these as a live surface.

| Method | Type | Description |
|---|---|---|
| `voice.startListening` | request | Begin STT capture |
| `voice.stopListening` | request | End capture and return transcript |
| `voice.speak` | request | TTS playback of a string |

---

### `extension.*` — Extension management

| Method | Type | Description |
|---|---|---|
| `extension.list` | request | All installed extensions |
| `extension.install` | request | Install from URL, tarball, or local path |
| `extension.enable` | request | Enable a disabled extension |
| `extension.disable` | request | Disable without removing |
| `extension.remove` | request | Uninstall (also stops a running extension) |
| `extension.info` | request | One extension's detail, incl. `runState` (`disabled`/`no_grant`/`grant_stale`/`ready`/`running`, `extensions/run-state.ts`) and `model: yes\|no` |
| `extension.rehash` | request | Adopt the on-disk tree digest as trusted (HITL-gated like an install; CLI-only, LAN-forbidden) |
| `extension.checkForUpdates` / `extension.update` | request | Registry poll / apply a cached bump (HITL `extension.autoUpdate`/`extension.downgrade`) |
| `extension.approveRun` | request | Record a run grant under the `extension.run` HITL action (V70 `extension_run_grant`); `model: true` also offers its tools to the engine agent (I42/I43). CLI-only, LAN-forbidden, not on the Tauri allowlist |
| `extension.revokeRun` | request | Withdraw the run grant (stops it if running). CLI-only, LAN-forbidden |
| `extension.credentialSet` | request | `{ id, name, value }` → `{ name, set: true }`: store a credential the run grant declares, at the Vault key the GRANT names (never caller-supplied), behind ONE `vault.set` HITL prompt over `{ extensionId, name }`; value/key never in payload, audit, response or error. CLI-only, LAN-forbidden, demo-refused, not on the Tauri allowlist |
| `extension.credentialStatus` | request | `{ id }` → `{ credentials: [{ name, set }] }` (set = non-blank in the Vault). CLI-only, LAN-forbidden, not on the Tauri allowlist |
| `extension.eval` | request | `{ ids }` (1 to 50) → `{ results: [{ id, version, ok: true, report } \| { id, version, ok: false, error: { code, message } }] }`, one per requested id in request order; a repeated id is verified, approved and evaluated ONCE and its result repeated at each position. Every id is verified before ONE never-delegable `extension.eval` HITL prompt; each is then re-verified and evaluated in the sandbox with no network and no credentials, granting no run grant (I49). Denied → `-32603` `ERR_EXTENSION_EVAL_NOT_APPROVED`, nothing run. CLI-only, LAN-forbidden, demo-refused, not on the Tauri allowlist |
| `extension.audit` | request | `{ id? }` → `{ extensions: [...] }`, one entry per installed extension (only `id`'s when given): `{ id, version, os?, networkObserved, runs, observedDays, firstSeen?, lastSeen?, declared, used, notSeen, refused, unmatched, dropped, stopped, findings, findingCount }` (`findings` is `{ kind, count, destinations? }` or `null`, `destinations` on Linux only), read from V81 for the installed version only; `declared` is normalised `host:port` (-32602 `Extension not found` for an unknown id). Local observation; LAN-forbidden (`FORBIDDEN_OVER_LAN`), not on the Tauri allowlist |
| `extension.verifyProvenance` | request | `{ id }` → `{ id, version, status, note?, instance?, reason? }`: re-runs the offline Sigstore verifier (`extensions/registry/provenance-verify.ts`) over the provenance bundle a registry install kept for the INSTALLED version (V105, `installed-provenance.ts`); `status` is `verified`, `unverified`, `no_bundle` (provenance recorded, no bundle kept) or `none`. No network, no write; evidence only (I51). CLI-only: LAN-forbidden, not on the Tauri allowlist. `-32602` for an unknown id. |
| `extension.stateChanged` | notification | Rides the `gateway.event` envelope (`nimbus tail --filter extension`) |

An approved extension runs as a lazy, sandboxed MCP stdio server (`mesh:ext:<serviceId>`, service id `ext_` + the lowercased id with every non-alphanumeric as `_`, `extensions/extension-service-id.ts`), started on first use from a verified per-spawn copy — never at boot. The owner calls its tools through `connector.userMcpTools` / `connector.userMcpCall` (`nimbus connector tools|call <serviceId>`, passing the full `ext_…` service id `approve` prints), each call behind the I42 prompt. `[extensions] runtime = false` (read once at boot) runs none. Invariant I43; `extensions/extension-runtime.ts`.

---

### `diag.*` — Diagnostics (read-only; not reachable from a paired LAN peer, which dispatches only federation methods)

| Method | Type | Description |
|---|---|---|
| `diag.snapshot` | request | Full diagnostic snapshot (index metrics, latency percentiles, connector health). Its `auditLogTail` is the newest 10 audit rows as `{ id, actionType, hitlStatus, timestamp }` only, never `actionJson`, for every caller (I63) |
| `diag.slowQueries` | request | Recent slow queries from ring buffer |

---

### `agents.*` — Built-in read-only agents (Phase 5 T3 → Spine S1)

**Twenty-five methods are registered** — the twenty-four built-in agents plus `agents.whyPeek` — not three. `AGENTS_RPC_HANDLERS` in `packages/gateway/src/ipc/agents-rpc.ts` is the authoritative list; re-read it before assuming an agent is missing. Each returns immediately and emits a `<agent>.briefReady { sessionId, brief }` notification with a Markdown brief (note the prefix is the **agent** name, not `agents.` — `expert.briefReady`, not `agents.expert.briefReady`). All are read-only apart from the bounded exceptions their rows name (`janitor`'s `--cleanup` proposal and `preflight`'s per-owner approvals sit behind HITL gates; `premortem` writes disabled watcher proposals). `agents.whyPeek` is the one exception to the notification contract: it answers synchronously in the response. Thirteen of the twenty-four are named by the external surfaces (HTTP, ChatOps; the MCP server's agent tools are a fixed list): `EXTERNAL_EXCLUDED_AGENT_METHODS` withholds `preflight`, `premortem`, `negotiate`, `changelog`, `standup`, `security`, `posture`, `securityIncident`, `supplyChain`, `accessReview`, `depsUpdate` and `whyPeek` from them. That is a per-surface exclusion, not a caller-kind gate: the socket dispatches the other six to a connection of any declared kind. `agents.security`, `agents.posture`, `agents.securityIncident`, `agents.supplyChain`, `agents.accessReview` and `agents.depsUpdate` are the exceptions: each handler serves only a `cli` or `ui` connection (`ERR_AGENT_FORBIDDEN_CLIENT` for every other kind, before any work), each is refused over LAN, and their notifications go to the calling session alone (`UNICAST_AGENT_METHODS`; a context with no per-client send drops them, never broadcasts). `agents.depsUpdate` is also the one agent that reads outside the index: at most five `github.deps.read` searches per run (I66), none with `offline: true` or on a demo gateway.

| Method | Type | Description |
|---|---|---|
| `agents.expert` | request | "Who has the most context on this?" — ranked contributors + evidence |
| `agents.impact` | request | Reverse-dependency blast radius across five categories |
| `agents.catchup` | request | Personalized retrospective digest weighted by your involvement |
| `agents.ghost` | request | Slice 6a — paired teammates whose recent items name a file, ranked by `federation.expertise` |
| `agents.conflicts` | request | Slice 6a — teammates' recent PRs, tickets and commits that name a file, before editing it |
| `agents.huddle` | request | Slice 6a — team-scoped morning briefing across paired peers |
| `briefing.latest` / `list` / `get` / `status` | request | Phase 10 MB5 — the morning briefing runs the gateway stored. Renderer-callable (I7); the whole `briefing` namespace is LAN-forbidden (I5); served on a demo gateway. |
| `incident.timeline` | request | Phase 10 IC4 — one record version's timeline (`{ id, version? }`), events with their clock. Same owner-kind rule, LAN-forbidden by the `incident` namespace entry and renderer-callable since IC10a (Tauri allowlist 132 -> 135 with `incident.list` and `incident.get`; the renderer declares kind `ui`). `incident.get` also answers a live `cascade`; `incident.list { cascade: true }` also answers `groups`. |
| `items.resolve` | request | Phase 8.5 — look up an indexed item without searching. Params (exactly one form): `{ url }` (the `item.resolve_key` ladder; an ambiguous URL answers with candidates, and `fetchable` says whether a miss could be fetched); `{ type?: "pr"\|"ci_run", repo, branch, service? }` (`service` required for `pr`; a leading `refs/heads/` is stripped); `{ service, repo, number }` (pull requests only). Open to every connection kind (metadata-only local read). `ipc/items-rpc.ts`. |
| `items.fetch` | request | Phase 8.5 — index one item on demand (what `POST /v1/items/fetch` does): `{ url }` -> `{ status }`, one of six outcomes: `indexed` (`itemId`), `not_found` (`reason`), `unsupported_url`, `no_targeted_fetch` (`service`), `not_configured` (`service?`), `rate_limited`. Owner read kinds only (`cli`/`ui`/`editor`, I63, checked before params; others get -32000 `ERR_ITEMS_FETCH_FORBIDDEN_CLIENT`); -32001 `ERR_ITEMS_FETCH_UNAVAILABLE` when the seam is not wired. Appends one `sync` egress row labelled `ipc:<kind>` before the request (I29, fail-closed). Refused in demo mode; the `items` namespace is in `FORBIDDEN_OVER_LAN`; NOT on the Tauri allowlist. |
| `items.reviews` | request | Phase 8.5 — the reviews and comments the index holds for one pull request: `{ id }` (the pr's item id as `items.resolve` returns it) -> `{ found: false }` or `{ found: true, pr: { id, service, title, url }, reviews, reviewsTruncated, comments, truncated }`. `reviews` is the newest 100 `review` / `reviewer_state` children, oldest first, `reviewsTruncated` when more exist; `comments` is the newest 500 `review_comment` children, oldest first, `truncated` when more exist. Each entry: `id`, `authorId`, `authorName`, `state` (`approved`/`changes_requested`/`commented`/`dismissed`, else null; null on comments), `kind`, `path`, `line`, `inReplyTo`, `body`, `url`, `modifiedAt`. Owner read kinds only (`cli`/`ui`/`editor`, I63, checked before params; others get -32000 `ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT`). Local index read: no model, no forge, no egress row. The `items` namespace is in `FORBIDDEN_OVER_LAN`; NOT on the Tauri allowlist. |
| `prreview.run` | request | Phase 10 *Automated PR pre-review* — `nimbus pre-review <pr-url>`: `{ url }` -> `{ markdown, brief }`, a read-only brief from co-change in the repository's merged PRs and the owner's own past GitHub reviews. `ipc/prreview-rpc.ts`; owner read kinds (`cli`/`ui`/`editor`, I63) checked first; no model. The `prreview` namespace is in `FORBIDDEN_OVER_LAN`; NOT on the Tauri allowlist. |
| `incident.postmortem` / `incident.postmortemPush` | request | Phase 10 IC7a — `nimbus incident postmortem <id>`: the draft (`{ id, template?, synthesize? }` -> `{ recordId, version, markdown, synthesis }`; `synthesize` is the only way a model is reached) and the owner's HITL-gated push of the edited file to Notion or Confluence through the existing page-create rows (`{ id, target, parent?, space?, title?, markdown }` -> an outcome value: `pushed`, `refused`, `denied`, `partial`, `unavailable`). `ipc/postmortem-rpc.ts`; `requireOwnerKind` first in both, the push asks THIS connection's consent channel on an executor from `buildOwnerPushExecutor`. LAN-forbidden by the `incident` namespace, NOT on the Tauri allowlist (the count stays 132). |
| `incident.investigateSynthesize` | request | Phase 10 IC9a — `nimbus incident investigate <id> --synthesize`: `{ id }` → `{ recordId, version, markdown, synthesis, joinedFrom? }` (`joinedFrom`: the alert that was asked for, when its record is the one it joined; `incident.investigate` and `investigateLive` answer it too). Owner kinds only (`requireOwnerKind` first), off the LAN (whole `incident` namespace), not renderer-callable. Runs the existing `incident.investigate` handler, then offers the investigation to `synthesize()` as the `incident_investigation` brief (reserved: Deployments that may matter, What Nimbus did, Leads, Gaps, Data freshness; I31). The only model path for an investigation; `synthesis.attempted` is `false` with no usable model. |
| `incident.investigateLive` | request | Owner ruling 9 — `nimbus incident investigate <id> --live`: `{ id, budgetSeconds? }` → `{ investigation, markdown }` (`investigation.live` holds the correlated live Sentry issues; never stored). Owner kinds first (`requireOwnerKind`), then `cli` ONLY (`requireLiveKind`; the desktop is refused), off the LAN (whole `incident` namespace), not renderer-callable. Each read is a `<service>.investigate.read` action through the remediation executor factory (audited, I29-ledgered, incident-linked); `incident.investigateSynthesize` also takes `live: true` and `budgetSeconds`, and is then the only way live rows reach a model (inside the I11 envelope). Static D46(h), I57 (a). |
| `incident.updateSynthesize` | request | Phase 10 IC9b (OR-S4-SCRIBE) — `nimbus incident update <id> --synthesize`: `{ id, audience?, version? }` → `{ recordId, version, currentVersion, audience, text, lead, synthesis }`. Owner kinds only (`requireOwnerKind` first), off the LAN, not renderer-callable. Offers the deterministic update to `synthesize()` as the `incident_update` brief (reserved: Update text, Gaps; I31) and returns the model's lead paragraph plus the facts verbatim; posts nothing (`incident.updateSend` is the only post). `synthesis.attempted` is `false` with no usable model. |
| `incident.dryRun` | request | Phase 17 — the remediation dry run (`ipc/incident-rpc.ts`, owner kinds only, off the LAN, NEVER renderer-callable). `dryRun { id, proposalId }` runs the stored proposal's before-state reads ONLY (`ToolExecutor.readBeforeOnly` on a remediation executor built for it; gated, audited, ledgered, incident-linked) and returns `{ proposalId, toolId, before, prediction, label }`: the reader's display fields and an outcome predicted from the captured values (`connectors/connector-writes/dry-run-predict.ts`), which are never returned. Nothing is claimed, prompted for or dispatched; refused in advisory mode first, and `ERR_PROPOSAL_BUSY` / `_EXPIRED` / `_STALE` like `remediate`. |
| `incident.proposals` / `remediate` / `undo` / `advisory` / `advisorySet` | request | Phase 10 IC5a — the incident engine's remediation (`ipc/incident-rpc.ts`, owner kinds only, off the LAN; `remediate`, `undo`, `advisory` and `advisorySet` are NEVER renderer-callable: the renderer can answer a consent prompt, so it must not also start an action). `proposals { id }` derives, stores and lists; `remediate { id, proposalId }` runs ONE stored proposal and `undo { actionId }` its declared inverse, both on the asking connection with a human-only consent channel and refused in advisory mode first; `advisory {}` / `advisorySet { on }` read and set the switch. `incident.proposals` is renderer-callable since IC10b (Tauri allowlist 135 -> 137 with `incident.findings`); from a `ui` connection it stores new proposals but revives none, and a `cli` caller can opt out of reviving with `proposals { id, revive: false }` (only `false` is accepted; the CLI's `--dry-run` sends it, so a dry run reopens no proposal and renews no TTL). |
| `incident.causeSet` / `incident.causes` | request | The marked cause (V130, `ipc/incident-rpc/cause.ts`, `scans.ts`). `causeSet { id, version, cause }`, `cause` being `{ deploymentId }`, `"none"` or `"unsure"` (removes the mark) → `{ recordId, mark }`; only a closed record at the version the owner saw, only a deployment that is listed; one audit line. `causes { sinceDays? }` (1 to 3650, default 365) → counts per kind of truth, no title and no id. `cli` and `ui` only (`requireOwnerKind`), LAN-forbidden with the namespace, NOT on the Tauri allowlist. |
| `incident.debt` | request | Phase 10 IC7b — code symbols in files incidents keep pointing at that nobody has touched (`{ since?, untouched?, minIncidents?, limit? }`, strict integer ranges). Same owner-kind rule, LAN-forbidden by the `incident` namespace entry, NOT on the Tauri allowlist. Runs `git` only through `debt/git-history.ts` (never from `incident/`). |
| `iac.driftCheck` | request | Phase 10 IaC drift D2 — runs the read-only Terraform drift check now (`{ workdir? }`: one approved workdir, its exact stored spelling, or each in turn) and returns `{ findings }`. No prompt, no apply (I54, static D42(i)). Answered only to a connection that declared `cli` (`ERR_IAC_DRIFT_CLI_ONLY`); the whole `iac` namespace is LAN-forbidden; NOT on the Tauri allowlist; refused on a demo gateway (`ERR_IAC_DRIFT_UNAVAILABLE`). |
| `iac.driftLatest` | request | Phase 10 IaC drift D2 — the stored latest finding per workdir (`{ findings }`). Answers `cli`, `ui` and `editor` (I63); LAN-forbidden; the one `iac.` method on the Tauri allowlist (`driftCheck` stays CLI-only and off it). |
| `incident.findings` | request | Phase 10 IC8 — the radar's and the anomaly baseline's findings (`{ all?, limit? }`, `limit` 1..500, default 50) -> `{ findings: [{ id, kind, key, service, detail, openedAtMs, lastSeenAtMs, clearedAtMs }] }`, open first. Read only. Same owner-kind rule, LAN-forbidden by the `incident` namespace entry, renderer-callable since IC10b. A pass also emits the `incident.finding` gateway event `{ opened, cleared }`. |
| `incident.runbooks` / `incident.runbookRun` / `incident.runbookDone` | request | Phase 10 IC6 (`ipc/incident-rpc.ts`) — the owner's runbooks (`<configDir>/runbooks/*.toml`) for a record: `runbooks { id, runbook? }` -> `{ recordId, version, advisory, runbooks, errors }` (without `runbook`: the runbooks that match the record; with it: that ONE runbook whether or not it matches, its `matched` flag saying which, or `ERR_RUNBOOK_NOT_FOUND`; each step with its state; refused files by name); `runbookRun { id, runbook, step }` runs ONE read or action step on THIS connection through the remediation executor (human-only consent, no delegation, no standing rule; the prompt names `Proposed by: runbook <name>, step N`) -> `{ runbook, step, kind, actionId, status, reason?, nonHuman, result? }`; `runbookDone { id, runbook, step }` marks a check done. Owner kinds only (`requireOwnerKind` first), LAN-forbidden by the `incident` root, NOT renderer-callable. Parameters interpolate typed record fields only (I57 (c)). |
| `incident.update` / `incident.updateSend` / `incident.updateQueue` | request | Phase 10 IC9b (`ipc/incident-update-rpc.ts`) — the update draft (`{ id, audience?, version? }`), the owner's incident-linked Slack or Teams channel post (`{ id, platform, channel? \| teamId? + channelId?, text }`, the B1 messaging refusals first, then one `execute()` on `buildOwnerPushExecutor` on THIS connection) and the scribe's metadata queue. Same owner-kind rule, LAN-forbidden by the `incident` namespace entry, NOT on the Tauri allowlist (the Rust test names all three). The scribe's gateway event is `incident.updateDrafted` (`{ recordId, version, queued }`, never text). |
| `audit.replay` | request | Phase 10 IC4 — `nimbus audit replay <incident-id>`: a record's versions, its linked actions with the prompt shown to the owner, and both chains verified over the range read. `requireProofCaller` first (cli, ui or editor only, I63), LAN-forbidden with the whole `audit` namespace, never renderer-callable. |
| `incident.list` / `get` / `assemble` | request | Phase 10 IC3 — the incident records the engine assembled. The record of a security threat (`guardduty`, I75) only for `cli` and `ui`; `get` then also answers `related`, and every other `incident.*` method refuses it with `ERR_INCIDENT_IS_A_THREAT`. `list` and `get` are served ONLY to a connection that declared `cli`, `ui` or `editor`; `assemble` (it runs the engine) ONLY to `cli` or `ui`, so an `editor` is refused it (I63) (`ERR_INCIDENT_FORBIDDEN_CLIENT` otherwise, before any query; the kind is the connection's, never a param); the whole `incident` namespace is LAN-forbidden (I5) `list` and `get` renderer-callable since IC10a (the allowlist is 135), `assemble` never; served on a demo gateway. `incident.assembled` is a `gateway.event` kind carrying `{ recordId, version, status }`. |
| `briefing.runNow` | request | Composes a briefing now (CLI-only: not on the Tauri allowlist), `-32000 ERR_BRIEFING_BUSY` while one runs. |
| `agents.janitor` | request | Slice 6b — idle cloud-resource verdict; a `--cleanup` proposal is HITL-gated at the executor (`I24`) |
| `agents.preflight` | request | Slice 6b — blast-radius preflight over a peer namespace; each downstream owner approves behind their own gate (`I24`/`D18`) |
| `agents.why` | request | S1 — six-lane provenance brief; one cached root-fenced local `git blame`, not a connector dispatch |
| `agents.whyPeek` | request | S1 — **synchronous** sub-300 ms one-liner; emits no notification |
| `agents.glossary` | request | S1 — read over the materialized `glossary_term` table (V45/V46) |
| `agents.decisions` | request | S1 — read over the materialized `decision_record` table (V47) |
| `agents.ownership` | request | S1 — read over the git-blame-derived ownership graph (V51); `nimbus owners` |
| `agents.premortem` | request | S1 — risk brief for a Jira epic, Linear project, monday.com parent item or Azure DevOps ticket with children from comparable past ones; writes only disabled `watcher` proposals and their tombstones, never fires HITL |
| `agents.negotiate` | request | S1 — cited contribution brief for one person over a window; externally excluded, since `--person` makes it a dossier-builder |
| `agents.changelog` | request | v0.1.1 — Markdown changelog assembled from the local index over a window |
| `agents.standup` | request | v0.1.1 — the owner's own activity over a window (default `24h`); owner-scoped, so externally excluded |
| `agents.security` | request | Phase 12 — ranked open scanner findings of a service, repo, team or the index; local socket only (externally excluded, refused over LAN); emits `security.briefReady` |
| `agents.posture` | request | Phase 12 — ranked open cloud, runtime and IaC risks of a declared target, cloud account or cluster; params `{ target?, minSeverity?, limit? }`; local socket only, as `agents.security`; emits `posture.briefReady` |
| `agents.supplyChain` | request | Phase 12 (I70) — what a listed repository ships and who vouches for it; params `{ target }`; local socket only, as `agents.security`; never rewritten by a model; emits `supplyChain.briefReady` |
| `agents.accessReview` | request | Phase 12 (I72) — which AWS permissions nobody used; params `{ target? }` (a policy, user, role or group by name or ARN); local socket only, as `agents.security`; never rewritten by a model; emits `accessReview.briefReady` |
| `agents.securityIncident` | request | Phase 12 (I73) — what is known around one security incident; params `{ id, sinceMs? }` (a FireHydrant, PagerDuty, Jira Service Management, Wiz, GuardDuty or GitGuardian id, a record id, or an Okta event; 1 hour to 90 days); local socket only, as `agents.security`; never given to a model; emits `securityIncident.briefReady` |
| `agents.depsUpdate` | request | Phase 12 slice 7 — each open dependency-bot PR scored, with at most five `github.deps.read` upstream searches (I66); params `{ pkg?, service?, offline? }`; `cli`/`ui` callers only, local socket only (externally excluded, refused over LAN, unicast), fleet `excluded_side_effects`; emits `depsUpdate.briefReady` / `depsUpdate.briefError` |
| `agents.oncall` | request | v0.1.1 — one incident and the change around it; an external caller must name `--incident` or `--service` |

**The read agent is not the whole surface.** `glossary` and `decisions` each own a *second*, write-class namespace that drives their extraction pass — see below. Do not add a pass-driving method to `agents.*`; that namespace is renderer-exposed and read-only by construction.

---

### `glossary.*` / `decisions.*` — Implicit-knowledge extraction passes (S1)

Write-class companions to the read-only `agents.glossary` / `agents.decisions` briefs. Both are **`FORBIDDEN_OVER_LAN` at the whole-namespace level** (`lan-rpc.ts`; the denylist is default-allow, so omitting the namespace would leave a paired peer able to wipe the store) and **neither is in Tauri's `ALLOWED_METHODS`** (`I7`) — local/CLI-only. Both use `LongRunningJobRegistry`: they return `{ jobId }` and report via notifications.

| Method | Type | Description |
|---|---|---|
| `glossary.refresh` | request | On-demand incremental pass. Emits `glossary.passProgress` / `passDone` / `passError`. Fails fast with `ERR_GLOSSARY_PASS_RUNNING` (shares the single-flight guard with the debounced post-sync trigger) |
| `glossary.rebuild` | request | Truncates `glossary_term` + `glossary_pass_state`, deletes projected items, re-mines from the first item |
| `decisions.refresh` | request | On-demand pass. Emits `decisions.passDone` / `passError` — **no meaningful `passProgress`**: `DecisionRefresher.run()` carries no `onProgress` hook |
| `decisions.rebuild` | request | Clears `decision_record` / `decision_evidence` / the pass state — **vetoes included** — and re-mines |

**One asymmetry that bites:** glossary checks "already running" *synchronously* before `registry.start()`, so a busy gateway never returns a jobId. Decisions enforces it *inside* the async `run()`, so a caller gets `{ jobId }` and then an immediate `decisions.passError`. Both namespaces exist only when their `[glossary]` / `[decisions]` config block is enabled; otherwise the refresher is never constructed and the method surfaces as "Method not found".

---

### `index.rebody` — Connector body re-index (S1)

Registered in `packages/gateway/src/ipc/index-rebody-rpc.ts`, catalogued in `docs/architecture/ipc.md`. Listed separately from `index.*` because its LAN posture is stricter.

| Method | Type | Description |
|---|---|---|
| `index.rebody` | request | Long-running re-index of connector bodies at the configured depth (V48/V49). Returns `{ jobId }` |
| `index.rebodyCancel` | request | Paired cancel for the running job |

**A stronger LAN case than `index.reembed`.** Reembed only recomputes local embeddings (pure local CPU). `rebody` clears a connector's sync watermark and drives an **outbound re-sync** against the owner's third-party services — potentially tens of thousands of API requests spent against the owner's own credentials and rate-limit quota. Both methods are fully `FORBIDDEN_OVER_LAN`. Pair with the `nimbus-index-body-depth` skill before touching either.

---

### `tribal.*` — Tribal-knowledge capture (Phase 6 Slice 6c)

| Method | Type | Description |
|---|---|---|
| `tribal.status` / `tribal.list` | request | Detector status and repeat-question clusters. **Renderer-callable** |
| `tribal.start` / `tribal.stop` / `tribal.dismiss` / `tribal.scan` | request | Detector lifecycle + cluster triage. NOT in the Tauri allowlist (`I7`) |
| `tribal.capture` | request | **Deliberately NOT in the `tribal-rpc.ts` handler table** — it needs a per-call HITL consent channel bound to the initiating client, which only the dispatcher has (`tryDispatchTribalRpc`). Writes only to the config-pinned KB destination (`I25` / `D19`) |

`tribal.capture` is the pattern to copy whenever a method needs the *caller's own* consent channel: register it in the dispatcher, not the static handler map.

---

### `policy.*` — Signed org policy (Phase 6 Slice 4)

| Method | Type | Description |
|---|---|---|
| `policy.show` | request | Current `PolicyState`. **Renderer-callable** |
| `policy.verify` | request | Signature + anchor-pin verification |
| `policy.sign` / `policy.trust` / `policy.refetch` | request | Sign a policy file / pin a publisher pubkey / re-fetch from the peer. NOT in the Tauri allowlist (`I7`); refused over LAN (the whole `policy` namespace is in `FORBIDDEN_OVER_LAN`) |
| `policy.freeze` | request | Freeze the pinned anchor (V118): the last valid policy stays, every update is refused until a NEW key is pinned; audited. Owner-write kinds (`cli`, `ui`), `FORBIDDEN_OVER_LAN`, not in the Tauri allowlist (`ipc/policy-freeze-rpc.ts`) |
| `team.purge` | request | GDPR right-to-erasure orchestration — registered in `policy-rpc.ts` despite the `team.` prefix |

Enforcement always reads the resolved `EnforcedPolicy` from `policy-gate.ts`, never raw policy TOML (`I22` / `D16`).

---

### `panic.*` and `team.revokePeer` — the emergency revoke (Phase 12 Wave 5)

| Method | Type | Description |
|---|---|---|
| `panic.plan` | request | `{}` → the panic card (`PanicInventory`: per-step counts, peers, `policyAnchor`, `selfFingerprint`, rotation list). Changes nothing, writes no audit row |
| `panic.run` | request | `{ confirm: "panic" }` → `PanicResult` (run id, eight step outcomes, counts, peers, `anyFailed`, `summaryAudited`, restore, rotation, notes). Audits `panic.<step>` and `panic.run`. Single-flight (`ERR_PANIC_RUNNING`); `DEMO_REFUSED_METHODS` |
| `team.revokePeer` | request | `{ peer: fingerprint\|name }` → `{ peerId, name, grantsRevoked, teamVaultGrantsRevoked, delegationsRevoked, pairingRemoved, policyAnchorPinned }`; one transaction, then a `team.revokePeer` audit row. `DEMO_REFUSED_METHODS` |

All three serve only owner-write kinds (`isOwnerWriteKind`: `cli`, `ui`) on the connection's declared kind, checked first (`editor` is refused even `panic.plan`, which names every credential and peer). The `panic` namespace and `team.*` are in `FORBIDDEN_OVER_LAN`; none is in the Tauri `ALLOWED_METHODS`, on HTTP, or a model/agent tool. Routed by `ipc/server/dispatchers/panic-rpcs.ts`.

---

### `chatops.*` — Slack / Teams `@nimbus` bot (Phase 6 Slice 5)

| Method | Type | Description |
|---|---|---|
| `chatops.status` | request | Transport + binding status. **Renderer-callable** |
| `chatops.start` / `chatops.stop` / `chatops.test` | request | Lifecycle + parser dry-run. NOT in the Tauri allowlist (`I7`) |

Operational (non-HITL) posts go only through `chatops/reply-dispatcher.ts` to a **server-derived** `ReplyTarget` — the destination is never caller-supplied (`I23` / `D17`).

---

### `teamvault.*` — Team-scoped credential store (Phase 6 Slice 2)

| Method | Type | Description |
|---|---|---|
| `teamvault.list` | request | Entry + grant metadata (never secret values). **Renderer-callable** |
| `teamvault.put` / `teamvault.delete` | request | Entry lifecycle; `cli`/`ui` connections only (I63). NOT in the Tauri allowlist (`I7`) |
| `teamvault.grant` / `teamvault.revoke` | request | Per-peer, per-tool-id grants; `cli`/`ui` connections only (I63) |

Team-vault secrets are **consumed** only via `federation/invoke-gate.ts` `answerFederatedInvoke` (reached by `federation.invoke`), which mints an ephemeral team-credentialed connector and returns a leak-proof result, fail-closed on a missing secret (`I19` / `D15`). The gate refuses connector writes and code-executing tools first (`I26`), and a connector the org policy's allowlist blocks after the grant check (`I22`). Never read a team secret from an RPC handler directly.

---

### Research briefs — HTTP-only, no JSON-RPC namespace (S1)

`packages/gateway/src/briefs/` has **no `briefs.*` IPC namespace**. Its surface is four routes on the HTTP write allowlist (`POST /v1/briefs`, `/v1/briefs/{id}/sources`, `/v1/briefs/{id}/run`, `/v1/briefs/{id}/save`) plus a bearer-gated `GET /v1/briefs/{id}`, all default-off behind `[briefs]` in `nimbus.toml` (absent config ⇒ every route 404s). Run state is in-memory only (`BriefRunController`) — a restart drops in-flight runs. Adding to it is an `I13` question, not an IPC one: use the `nimbus-http-write-surface` skill.

---

### `metrics.*` / `deploy.*` / `deployment.*` — CI/CD data layer (Phase 5 T4)

| Method | Type | Description |
|---|---|---|
| `metrics.dora` | request | Four DORA metrics for a service from the local index |
| `metrics.stats` | request | Bucketed time series for one metric over the local index — one value per disjoint bucket. Params `{ service, metric, window_ms, bucket_ms }` (resolved integers; the CLI parses the durations). Rejects an unknown metric / non-integer duration / `bucket > window` with `-32602`, rather than returning `metrics.dora`'s soft envelope |
| `deploy.preflight` | request | Pre-deploy check: active P1 incidents, failing CI, open PR conflicts |
| `deployment.annotate` | request | Internal post-deploy annotation. **NOT** in the Tauri allowlist; also reachable via the `POST /v1/deployments` HTTP write surface (`I13`) |

---

### `security.*` — Credential-hygiene scan (Phase 5) and triage (Phase 12 slice 5)

| Method | Type | Description |
|---|---|---|
| `security.scan` | request | Local secret scan over already-indexed content. CLI-only — `FORBIDDEN_OVER_LAN` (`I5`), NOT in the Tauri allowlist (`I7`), not on the HTTP API |
| `access.draft` | request | Phase 12 (`ipc/access-rpc.ts`, I72 (f)). Params `{ policy, only? }` (strict) → `{ outcome: "opened", … }` or `{ outcome: "stopped", reason, repo, branch }`; `cli`/`ui` only, refused over LAN and on a demo gateway, not on the Tauri allowlist. Waits on three owner prompts, so call it with the batch timeout |
| `cost.ownerWrite` | request | `ipc/cost-owner-write-rpc.ts`. Params, strict, `{ change: "budget.create", service, input }` or `{ change: "anomaly.answer", anomalyId, answer }` → `{ outcome, actionType, target, reason?, created? }`; the owner's door to the nine never-offered budget creates and the CloudHealth anomaly feedback; `input` may hold only keys of the row's preview and no `null`; `cli`/`ui` only, refused over LAN and on a demo gateway, not on the Tauri allowlist; the triage executor (human answer only) |
| `security.respond` | request | Phase 12 Wave 3 (`ipc/security-respond-rpc.ts`). Params `{ change, target, login? }` (strict) → `{ outcome, target, actionType, reason?, status?, note? }`; the one door to the four never-offered incident writes; `cli`/`ui` only, refused over LAN and on a demo gateway, not on the Tauri allowlist; the triage executor (human answer only) |
| `security.triage` | request | Phase 12 slice 5 (`ipc/security-triage-rpc.ts`, routed by `tryDispatchSecurityTriageRpc` in `ipc/server/dispatchers/core-rpcs.ts` with the connection id). Params `{ finding, verb, reason?, resolution?, revoked?, note? }` (strict; unknown keys -32602) → `{ outcome: executed\|rejected\|refused, finding, actionType, reason?, partial? }`. Resolves the finding from the index, maps the verb to one of the four triage rows' exact input, and runs it through the owner-only security triage executor (before-read in the prompt; a person's yes on THIS connection; no delegate, no standing rule). `cli`/`ui` only (`ERR_SECURITY_FORBIDDEN_CLIENT`, I63); `ERR_SECURITY_TRIAGE_UNAVAILABLE` while the executor is unbound; `ERR_SECURITY_TRIAGE_FAILED` for a tool error. LAN-forbidden (namespace, I5), `DEMO_REFUSED_METHODS` (I41), not Tauri (I7), HTTP or MCP |
| `deps.auditHistory` | request | Phase 12 slice 8 (`ipc/deps-rpc.ts`, routed by `tryDispatchDepsRpc` in `ipc/server/dispatchers/deps-rpcs.ts` via `PHASE4_PLATFORM_DISPATCHERS`). Params `{ pkg: string (1..214 after trim), service? }` (unknown or ambiguous service -32602) → the typed history plus `markdown` (rendered in the gateway). A read of the local index: each version of a package per repository from merged bump PRs and the local manifest's `item_history`, with incidents within 7 days after each arrival. Owner kinds only (I63), LAN-forbidden (the `deps` namespace, I5), not Tauri (I7), HTTP or MCP; served on a demo gateway |

---

### `federation.*` — Team federation (Phase 6 Slice 1)

Consent-scoped peer-to-peer federated query over the E2EE LAN channel. Over-the-wire answering goes through the `query-gate.ts` leak-proof gate (`I17`). A colleague may call `query`, `expertise`, `auditExport`, `probe`, `policy`, `preflight`, `invoke`, `quorumRespond`, `requestApproval`, `purge`, `shareReceive` and `freeBusy` over the LAN, nothing else (`I5`); `federation.pair` is CLI-only (out-of-band pairing code, same class as `lan.pair`).

**Who may call on this computer's socket** is one table, `LOCAL_CALLER_BY_METHOD` in `ipc/federation-rpc/callers.ts`, checked before a parameter is read: `any` program; `owner` = a connection that declared `cli` or `ui` (what pairs, grants or answers; else `ERR_FEDERATION_FORBIDDEN_CLIENT`); `peer` = nobody here, because only a colleague calls it and their name would be whatever the program wrote (`ERR_FEDERATION_PEER_ONLY`). A new handler does not compile without its entry. `teamvault.put` / `delete` / `grant` / `revoke`, `hitl.delegate` / `revokeDelegation` / `pendingQueue` and `lan.openPairingWindow` serve the same two kinds (I63).

| Method | Type | Description |
|---|---|---|
| `federation.query` | request | **Over-the-wire** — answer an inbound federated query; grant + role + consent + namespace-filter scoped (`I17`). Answering `peerId` is forced from the authenticated session, never the request body (I17/R1) |
| `federation.expertise` | request | **Over-the-wire** — content-free expertise ranking ("who knows `auth.ts`?"); returns ranks only, never item bodies |
| `federation.ask` / `federation.askExpertise` | request | **Outbound** — send a federated query / expertise request to a paired peer |
| `federation.discover` | request | Discover peers (mDNS + manual fallback). Renderer-callable |
| `federation.peers` | request | List paired peers. Renderer-callable |
| `federation.namespace.grant` / `.publish` / `.revoke` | request | Per-peer namespace RBAC grants. Renderer-callable |
| `federation.freeBusy` | request | **Over-the-wire** — a peer asks for free/busy blocks over a window (Phase 10, OR-S4-SCHED, `I17` (b)): answered only by `federation/free-busy-gate.ts` after THIS owner approves that request; the reply is `{ fromMs, blockMs, blocks }` (30-minute blocks) and nothing else. Admitted over LAN |
| `scheduling.ask` / `scheduling.respond` | request | Owner's own request to a peer (intersects the peer's blocks with the owner's) and the owner's answer to the prompt; the WHOLE `scheduling` namespace is LAN-forbidden, `cli`/`ui` connections only (never `editor`, I63), not on the Tauri allowlist. `federation.scheduleRequest` is the prompt notification |
| `federation.consentRespond` / `.preflightRespond` / `.quorumRespond` / `.approvalRespond` | request | The local owner's answer, `{ requestId, approved }` -> `{ matched }`, to `federation.consentRequest` / `.preflightRequest` / `.quorumRequest` / `.approvalRequest`. Those notifications and `.scheduleRequest` go to `cli` and `ui` connections only, and only these may answer (I63); `hitl.pendingQueue` lists the open ones. Only `quorumRespond` is also admitted over LAN |
| `federation.pair` | request | Mutual-approval peer pairing. **CLI-only** — transmits an out-of-band pairing code |

---

### `identity.*` — SSO / OIDC identity (Phase 6 Slice 3)

OIDC device-code SSO; tokens validated only in `identity/verifier.ts`, raw tokens Vault-only (`I18`). The four read+login methods are renderer-callable; the credential-mutating `identity.bind` / `identity.unbind` are **CLI-only**.

| Method | Type | Description |
|---|---|---|
| `identity.login` | request | Begin OIDC device-code login |
| `identity.status` | request | Current identity / session status |
| `identity.logout` | request | Clear the local identity session |
| `identity.listBindings` | request | List operator ↔ identity bindings |
| `identity.bind` / `identity.unbind` | request | Bind/unbind an operator identity. **CLI-only** — not in the Tauri allowlist; tokens Vault-only (`I18`) |

---

### `scim.*` — SCIM provisioning (Phase 6 Slice 3)

SCIM v2 user-provisioning admin surface. The two read methods are renderer-callable; `scim.setToken` / `scim.deprovision` are **CLI-only**. (Inbound SCIM writes arrive over the HTTP `/scim/v2/Users` routes on the `I13` write allowlist — not these IPC methods.)

| Method | Type | Description |
|---|---|---|
| `scim.status` | request | SCIM provisioning status |
| `scim.listUsers` | request | List SCIM-provisioned users |
| `scim.setToken` | request | Set the SCIM bearer token (Vault). **CLI-only** |
| `scim.deprovision` | request | Deprovision a user. **CLI-only** |

---

### `share.*` — Outbound share (Phase 6 Slice 8)

The one deliberate outbound-share path — invariant `I27`. `share.create` is the sole `createShare()` emit path (redact → owner-HITL `share.publish` → sign → persist → emit); emit-class methods are kept off the Tauri allowlist, read verbs are renderer-callable. See the `nimbus-share-virality` skill.

| Method | Type | Description |
|---|---|---|
| `share.create` | request | Create a redacted, signed share (CLI-only; `FORBIDDEN_OVER_LAN`) |
| `share.list` / `share.get` | request | List / fetch share records (read; renderer-exposed) |
| `share.pubkey` | request | Gateway share-signing pubkey (read; renderer-exposed) |
| `share.verify` | request | Verify a share file/URL signature (read; renderer-exposed); a URL is read after its `share` egress row, one per redirect hop (I29) |
| `share.replay` | request | Re-run a share's read-only tool calls locally; divergence report (8c); one `share` egress row before each step, `-32603 ERR_SHARE_NOT_LEDGERED` when it cannot be written (I29) |
| `share.inbox` | request | List inbound forwarded shares from `share_inbox` (read; renderer-exposed; 8d) |
| `share.prune` | request | Prune expired share records (CLI-only) |
| `share.approvalRespond` | request | Owner HITL response for `share.publish` |
| `federation.shareForward` / `federation.shareReceive` | request | Forward to a peer (local-only) / receive inbound (LAN-answerable; 8d) |

---

### `egress.*` — Egress ledger (provable locality, Phase 6 / S1)

The append-only, BLAKE3-chained egress ledger — invariant `I29` / static `D22`. Four read verbs are renderer-callable; `egress.prune` is the sole mutation (HITL-gated, CLI-only). See the `nimbus-egress` skill.

| Method | Type | Description |
|---|---|---|
| `egress.head` | request | Ledger head hash + row count (read; renderer-exposed) |
| `egress.list` | request | List ledger rows, clamped (read; renderer-exposed) |
| `egress.verify` | request | Offline BLAKE3-chain verify, timing-safe (I10) (read; renderer-exposed) |
| `egress.proveWindow` | request | Rows + completeness tier for `nimbus prove` (read; renderer-exposed) |
| `egress.prune` | request | Sole mutation: HITL-gated continuing tombstone (I2). **CLI-only** |

`egress.appended` is a `gateway.event` kind, not a method: `{ headId, rowCount }` (the newest committed row's `id` and the ledger's row count, nothing else), broadcast to every local connection after rows commit, coalesced to at most one per 250 ms (Phase 8.5, I29). Not carried over LAN; a client reads the new rows with `egress.list` (`since` is a timestamp, so it detects a missed row by an id gap above its previous maximum, or its largest id staying below `headId`, then re-reads with an earlier `since`).

---

### `clip.*` — Web clipper (Phase 6 / Slice 9)

Owner-side management of the browser web clipper — invariant `I30` (fail-closed pairing window). The browser extension itself never speaks JSON-RPC; it talks to the HTTP write surface (`POST /v1/clips`, `POST /v1/clips/pair/confirm`) and the bearer-authed read route `POST /v1/clips/related`. These methods are the local owner's control plane over that surface. All five are **CLI-only** (not on the Tauri renderer allowlist — `clip.pair` mints a credential).

| Method | Type | Description |
|---|---|---|
| `clip.pair` | request | Open the single-use, expiring pairing window and return the 6-digit code (I30). **CLI-only** |
| `clip.status` | request | List minted clip tokens by label (never the token bytes). **CLI-only** |
| `clip.revoke` | request | Revoke one label or all clip tokens. **CLI-only** |
| `clip.list` | request | List indexed `nimbus:web_clip` items (`--tag` / `--limit`). **CLI-only** |
| `clip.delete` | request | Delete clips by id / URL, or all. **CLI-only** |

Handlers: `packages/gateway/src/ipc/clip-rpc.ts`. CLI: `nimbus clip pair|status|revoke|list|delete`.

---

### `tour.*` / `locality.*` — `nimbus wow` guided tour (2026-09-21)

A guided tour of the real local index, closing on an honesty panel. Both namespaces are **CLI-only** — `FORBIDDEN_OVER_LAN` (I5) and absent from the Tauri `ALLOWED_METHODS` (I7). Read-only, no HITL, no new egress class (the panel's proof line reuses `egress.proveWindow` above).

| Method | Type | Description |
|---|---|---|
| `tour.plan` | request | Plans up to `params.steps` (1..6, default 3, refused — never clamped — outside that range) of six deterministic per-kind selectors (`oncall`/`why`/`owners`/`standup`/`decisions`/`glossary`) against the real index. Returns `{ steps, more, skipped, t0 }` — `t0` is the gateway's own clock, the LEFT edge of the tour's proof window |
| `locality.report` | request | The closing panel's data: `{ listeners, inventory, db, t1 }` — which listeners (`locality/listener-registry.ts`) are open RIGHT NOW (probed fresh, never cached), per-service item counts, on-disk index size, and `t1`, the RIGHT edge of the proof window |

The six selectors live under `agents/_lib/tour-*.ts`, not `agents/wow.ts` — static rule D22(d) forbids any file outside `ipc/agents-rpc.ts` from importing an `agents/<name>.ts` emitter or sibling query module (the `ipc/agents-rpc/` folder beside it counts as part of that door), and a selector needs exactly those query modules (`agents/standup-queries.ts`, and `agents/oncall-queries.ts` — since moved to `agents/_lib/oncall-queries.ts`, 2026-10-02). `locality/` (`listener-registry.ts` + `locality-report.ts`) is a top-level directory, not under `ipc/`, because the registry is a plain module every real listen site imports directly, including `ipc/lan-server.ts` and `ipc/http-server.ts` themselves — sitting inside `ipc/` would be an import cycle. See static rule **D31** (every non-test gateway file opening a listening socket must name a `registerListener(` call) in `docs/SECURITY-INVARIANTS.md` and `CLAUDE.md`'s "Static complement" paragraph.

Handlers: `packages/gateway/src/ipc/{tour-rpc,locality-rpc}.ts`. CLI: `nimbus wow [--steps 1..6] [--no-proof] [--json]`.

---

### Namespaces added since Spine S2 — LAN-forbidden (oncall's three reads and fleet's `briefs`/`show` are on the Tauri allowlist)

Every namespace below is in `FORBIDDEN_OVER_LAN` (`ipc/lan-rpc.ts`) as a whole, and none is on
`ALLOWED_METHODS` except where its row says so. Design detail lives in `docs/architecture/local-compute.md`; each handler
file is the authority for its method set.

| Namespace | Methods | Handler | Notes |
|---|---|---|---|
| `exec.*` | `run`, `approvalRespond` | `ipc/exec-rpc.ts` | sandboxed code execution (I33); the prompt goes to `cli` and `ui` connections only, and `approvalRespond` refuses every other kind with -32000 `ERR_EXEC_FORBIDDEN_CLIENT` (I63) |
| `computer.*` | `sessionOpen`, `act`, `sessionStatus`, `sessionClose`, `approvalRespond` | `ipc/computer-rpc.ts` | computer-use lanes (I35); the whole namespace serves `cli` connections only, `ERR_COMPUTER_CLI_ONLY` |
| `media.*` | `understand`, `allowRemote`, `grants.list`, `grants.revoke` | `ipc/media-rpc.ts` | multimodal pass and remote-vision grants (I37) |
| `fleet.*` | `status`, `list`, `briefs`, `show`, `runNow`, `digest` | `ipc/fleet-rpc.ts` | overnight fleets (I38); only `briefs`/`show` are on the Tauri `ALLOWED_METHODS` (stored-brief reads) |
| `toolgen.*` | `create`, `approvalRespond`, `save`, `saveApprovalRespond`, `list`, `invoke`, `revoke`, `credentialSet` | `ipc/toolgen-rpc.ts` | runtime tool generation (I39/I40); both prompts and both `…Respond` methods follow `exec.*`'s rule, `ERR_TOOLGEN_FORBIDDEN_CLIENT` (I63) |
| `ask.*` | `explainLast` | `ipc/diagnostics-rpc.ts` | `nimbus explain last`; also needs its entry in `tryDispatchDiagnosticsRpc`'s outer match |
| `oncall.*` | `now`, `handoff`, `pushedList`, `pushedGet`, `pushedRetry` | `ipc/oncall-now-rpc.ts` (`now`: who is on call from the indexed shifts, own dispatcher, no push runtime needed, served in a demo gateway), `handoff`: the shift handoff brief from the local index, `ipc/oncall-handoff-rpc.ts`, read-only, no HITL, on the Tauri allowlist), `ipc/oncall-push-rpc.ts` | the on-call pushed brief, default-off `[oncall.push]`; `now`, `pushedList` and `pushedGet` ARE on the Tauri `ALLOWED_METHODS` (desktop On-call page), `pushedRetry` is CLI-only |
| `standing.*` | `list`, `show`, `fires`, `pause`, `revoke`, `suggestions`, `dismissSuggestion` (renderer-readable), `create`, `resume`, `rule.create`, `rule.resume`, `suggestion.dismiss` | `ipc/standing-rpc.ts` | standing approvals (I55, Phase 10 SA3/SA5); creating or resuming a rule is the local owner's `cli` approval, human answers only |
| `approvals.*` | `list`, `get`, `approve`, `decline` | `ipc/approvals-rpc.ts` | the owner's queue of outside-agent proposals (Phase 28 AD2); `cli`/`ui` connections only (`approvals.list` and `get` also `editor`, I63); the renderer may call `list`, `get` and `decline`, and `approve` comes only from the shell's `approve_proposal` (I7) |
| `capture.*` / `captures.*` | `capture.submit`, `status`, `state`, `mine`, `describe`; `captures.list`, `get`, `accept`, `reject`, `revoke`, `purge` | `ipc/capture-rpc.ts` | the MCP capture sink and agent door (I28/I58); an `editor` connection gets `captures.list` and `get` only, never `accept`/`reject`/`revoke`/`purge` (I63); see `nimbus-mcp-sink` |
| `memory.*` | `list`, `forget` | `ipc/memory-rpc.ts` | long-term episodic memory (I61) |
| `cost.*` | `anomalies`, `waste`, `import`, `importRemove`, `products`, `internal`, `why`, `rulesCheck`, `reportList`, `reportRender`, `reportSchedule` | `ipc/cost-rpc.ts` (+ `cost-import-rpc.ts`, `cost-views-rpc.ts`, `cost-why-rpc.ts`, `cost-report-rpc.ts`, `cost-report-schedule-rpc.ts`) | Cost reads from the local index (and FOCUS imports); `import`/`importRemove`/`reportSchedule` serve `cli` only (and refuse in a demo), the owner views (`products`, `internal`, `carbon`, `why`, `rulesCheck`, `reportList`, `reportRender`) `cli`/`ui`/`editor` (I63); the namespace is LAN-forbidden |
| `statuspage.*` | `model` | `ipc/statuspage-rpc.ts` | `nimbus statuspage draft` data; CLI only |
| `services.*` | `list`, `show` | `ipc/services-rpc.ts` | `nimbus services` (Phase 8 S1d-1); read-only service view; CLI only, LAN-forbidden |
| `flags.*` | `list`, `show` | `ipc/flags-rpc.ts` | `nimbus flags` (Phase 8 S2a): indexed flags + the stale rule; CLI only, LAN-forbidden |
| `scheduling.*` | `ask`, `respond` | `ipc/scheduling-rpc.ts` | federated free/busy scheduling (I17 (b)); `respond` is the local owner approving a peer's request |
| `trust.*` | `status`, `refresh` | `ipc/trust-rpc.ts` | the Nimbus trust feed snapshot |
| `demo.*` | `seed`, `firePage` | `ipc/demo-rpc.ts` | claimed only by a demo-rooted gateway (I41) |
| `notifications.*` | `status`, `test` | `ipc/notifications-rpc.ts` | OS toasts (pre-S3 E). `status` awaits the backend probe; `test` sends one fixed-text toast through the real service (rate limit + `title_only` apply) and returns `{ delivered: true, status }` or `{ delivered: false, reason, status }` — an undelivered toast is a result, never a JSON-RPC error. `nimbus notifications`, `nimbus doctor` |

**`gateway.event`** is the single notification envelope behind `nimbus tail`: `{ kind, ts, payload }`,
where `kind` is one of `watcher.fired`, `sync.completed`, `extension.stateChanged`, `hitl.requested`,
`hitl.resolved`, `oncall.briefPushed`, `briefing.ready`, `incident.assembled`, `incident.finding`, `incident.updateDrafted` and `egress.appended` (`GatewayEventKind` in `ipc/gateway-events.ts`).
`connector.healthChanged` keeps its own method name because the Tauri bridge matches on names. The
two HITL kinds carry `{ requestId, actionType }` only, never the rendered prompt.

---

### `audit.*` — Audit log (read-only; payload reads served to `cli` / `ui` / `editor` only)

| Method | Type | Description |
|---|---|---|
| `audit.verify` | request | Verify the BLAKE3 chain integrity of the audit log. Open to every kind (no payload) |
| `audit.list` | request | `{ limit? }` (a non-number is 100; floored, clamped to 1-1000) -> the newest audit rows with `actionJson`; `[]` with no index. Served to `cli`/`ui`/`editor` connections; a declared non-owner kind gets `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` before any query (I63). An undeclared connection is still served and logs a deprecation warning once per connection per method (step 1; step 2 will refuse it). |
| `audit.exportAll` | request | Export the audit log (up to 10,000 rows, with chain hashes) as a JSON array. Served to `cli`/`ui`/`editor` connections; a declared non-owner kind gets `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` before any query (I63). An undeclared connection is still served and logs a deprecation warning once per connection per method (step 1; step 2 will refuse it). |
| `audit.export` | request | Alias of `audit.exportAll`, used by the desktop's audit panel. Same gate |
| `audit.getSummary` | request | Aggregate audit summary. Open to every kind (counts only, no payload) |
| `audit.toolCalls` | request | Forensic `tool_call_log` read surface (V29; complement to `I11`): each call's params and result envelope. Served to `cli`/`ui`/`editor` connections; a declared non-owner kind gets `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` before any query (I63). An undeclared connection is still served and logs a deprecation warning once per connection per method (step 1; step 2 will refuse it). NOT LAN-callable, NOT in the Tauri allowlist |
| `audit.proveByProposer` | request | `{ sinceMs?, untilMs?, proposer? }` -> outside-agent actions grouped by the client's own (UNVERIFIED) label, with a completeness check of the audit log against the egress ledger (Phase 28 AD4). `cli`/`ui`/`editor` connections only (-32001 otherwise); LAN-forbidden, NOT in the Tauri allowlist |
| `audit.listByDoor` | request | `{ door, proposer?, sinceMs?, untilMs?, limit? }` -> audit rows through one door (`agent`/`model`/`workflow`/`other`), newest first, with `scanCut`. Same caller rule |
| `audit.consentHistory` | request | `{ cursor?: { id }, limit? (1-100, default 100), sinceMs?, untilMs?, decision? ('approved' \| 'rejected' \| 'standing_approved') }` -> `{ decisions: [{ auditId, actionType, decision, answerSource, timestamp }], hasMore, nextCursor }`, the owner's recorded consent decisions newest first, metadata only (never `action_json`; Phase 8.5). `cli`/`ui`/`editor` connections only: every other kind, an undeclared one included, gets `-32000 ERR_AUDIT_FORBIDDEN_CLIENT` before any query (I63). LAN-forbidden, NOT in the Tauri allowlist; no side effects |

---

### `vault.*` ⛔ — Credential store (Gateway-internal only)

**NOT in the Tauri UI `ALLOWED_METHODS` list.** Never callable from the frontend.

| Method | Description |
|---|---|
| `vault.set` | Write a credential |
| `vault.get` | Read a credential |
| `vault.delete` | Remove a credential |
| `vault.listKeys` | List key names only (never values) |

---

### `db.*` ⛔ — Database internals (Gateway-internal only)

**NOT in the Tauri UI `ALLOWED_METHODS` list.**

| Method | Description |
|---|---|
| `db.verify` | Check database integrity |
| `db.repair` | Attempt repair |
| `db.snapshot.take` | Write a backup snapshot |

---

## Error Codes

| Code | Constant | Meaning |
|---|---|---|
| -32700 | `PARSE_ERROR` | Invalid JSON |
| -32600 | `INVALID_REQUEST` | Not a valid JSON-RPC object |
| -32601 | `METHOD_NOT_FOUND` | Method does not exist |
| -32602 | `INVALID_PARAMS` | Missing or invalid parameters |
| -32603 | `INTERNAL_ERROR` | Unhandled server error |
| -32000 | `ERR_METHOD_NOT_ALLOWED` | Method exists but blocked by Tauri allowlist |
| -32001 | `ERR_HITL_REJECTED` | User rejected a HITL action |
| -32003 | `ERR_VAULT_LOCKED` | Vault unavailable (e.g. screen locked on macOS) |
| -32004 | `ERR_CONNECTOR_UNAVAILABLE` | Connector not running or unauthenticated |
| -32005 | `ERR_AIR_GAP` | *Reserved, not implemented.* Air-gap refusal on the `ask` path surfaces as a `GatewayAgentUnavailableError` with `reason: "air_gap"`, not as this code. |
| -32021 | `EMBEDDING_WARMING_RPC_CODE` | The local embedding model is still loading, so a semantic request cannot be answered YET. Carries `data.code = "embedding_warming"` + `data.readiness` (state / elapsedMs / model / dims / download progress / reason). Raised by `index.searchRanked` when `semantic` is not `false`; retry, or pass `semantic: false` for keyword-only results. Transient by definition — `disabled`/`unavailable` are served normally. |


**Four of the codes above are RESERVED, not implemented** — verified by grepping
`packages/gateway/src` and `packages/cli/src` for each name: `ERR_HITL_REJECTED`,
`ERR_VAULT_LOCKED`, `ERR_CONNECTOR_UNAVAILABLE` and `ERR_AIR_GAP`
appear in no production file. (An `ERR_GAS_LIMIT` -32002 row was removed 2026-10-10: nothing
ever raised it, -32002 is in use elsewhere, and a coordinator limit is the string-coded `AgentLimitError`.) Only `ERR_METHOD_NOT_ALLOWED` and
`EMBEDDING_WARMING_RPC_CODE` are wired. Do not write a client branch against a reserved
code expecting it to fire; check the condition you actually care about instead. If you
implement one, delete its "reserved" mention here in the same commit.
---

## Tauri UI Allowlist

`packages/ui/src-tauri/src/gateway_bridge.rs` maintains `ALLOWED_METHODS: &[&str]` at compile time. Any `rpc_call` for a method not in this set returns `ERR_METHOD_NOT_ALLOWED` before the request reaches the Gateway socket.

**Blocked from the UI (never add these):**
- `vault.*` — credential values must never be readable from the webview
- `db.*` — raw database operations are internal-only

**When adding a new UI-facing method:**
1. Add it to `ALLOWED_METHODS` in `gateway_bridge.rs`
2. Consider: is this read-only or write? Write methods need HITL in the executor
3. Is it sensitive (touches credentials or raw DB)? If yes, keep it Gateway-internal

---

## Checklist: Adding a New IPC Method

1. **Choose the namespace** — match the subsystem (`engine`, `llm`, `connector`, etc.)
2. **Name it** — `namespace.camelCaseMethod`
3. **Decide the type** — request/response, or notification-only?
4. **Streaming?** — return `{ streamId }` immediately; emit `namespace.eventName { streamId, ... }` notifications
5. **Write the handler** — `packages/gateway/src/ipc/handlers/<namespace>.ts`
6. **Register it** — in the IPC server (handler map)
6b. **Route it** — `ipc/server/dispatchers/*.ts` (`dispatchers.ts` is the facade) decides which methods reach each sub-dispatcher (the OUTER order is in `ipc/server/server.ts`, which calls `tryDispatchDiagnosticsRpc` and the other non-phase-4 wrappers before `tryDispatchPhase4Rpc`, whose own order is in `dispatchers/phase4-router.ts`), and
   some of those predicates are **explicit per-method allow-lists**, not prefix matches.
   `tryDispatchDiagnosticsRpc` is the one that bites: `db.*` and `diag.*` match by prefix, but
   `index.*` is enumerated one method at a time (deliberately minimum-necessary). **Adding a `case`
   to the sub-dispatcher is not enough** — without the routing entry the method returns
   `Method not found` over a real socket while every unit test passes, because a test that calls
   `dispatchDiagnosticsRpc(...)` directly never crosses this gate. `index.health` shipped exactly
   that way in 2026-09 and was caught only by running the CLI against a live gateway. If you add a
   test for it, assert against the `diagnosticsRpcSkipped` sentinel — `expect(out).toBeDefined()`
   passes on the skip.
7. **Tauri-accessible?** — add to `ALLOWED_METHODS` in `gateway_bridge.rs`
8. **HITL-required?** — if it triggers a write/destructive action, add the action type to `HITL_REQUIRED_BACKING` in `engine/executor/hitl-required.ts`
9. **Write the unit test** — `packages/gateway/test/unit/ipc/<namespace>-<method>.test.ts`
10. **Update `@nimbus-dev/client`** — add a typed wrapper in the standalone [nimbus-agent/nimbus-client](https://github.com/nimbus-agent/nimbus-client) repo so CLI and extensions can call it without raw JSON-RPC

---

## @nimbus-dev/client Usage

The published `@nimbus-dev/client` package wraps raw IPC with typed methods. Always use it in the CLI and extensions — never construct raw JSON-RPC in application code.

```ts
import { NimbusClient } from '@nimbus-dev/client';

const client = new NimbusClient();
const result = await client.engine.ask({ prompt: 'summarize my week' });

// For testing — use MockClient, never a real socket
import { MockClient } from '@nimbus-dev/client';
const mock = new MockClient();
mock.connector.listStatus.mockResolvedValue([...]);
```
