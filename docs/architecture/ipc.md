# IPC Protocol

Part of [Nimbus Architecture](../architecture.md).

All client ↔ Gateway communication uses JSON-RPC 2.0. The protocol is language-agnostic — a VS Code extension, browser extension, or mobile app over LAN can connect to the same Gateway without protocol changes.

**No frame over the wire limit (since 2026-12-21).** The wire spec caps a frame at 1048576 UTF-8 octets, its LF not counted (the nimbus-sdk wire spec, framing §6), and a reader that sees a bigger one must close the stream for good (§7). `ClientSession.writeOutbound` encodes every outbound message through `encodeWithinLimit` in `packages/gateway/src/ipc/jsonrpc.ts`: a reply (success or error) over the cap is replaced by a `-32603` error for the same id whose `data` is `{ code: "ERR_REPLY_TOO_LARGE", bytes, limit }`, so the call fails and the connection lives; a notification over it has no id to answer, so it is not sent, and `packages/gateway/src/ipc/server/server.ts` writes its method name (never its content) to stderr. That error echoes the request's id, so a string id whose encoding is over `MAX_ID_BYTES` (1024 bytes) is refused before dispatch with `-32600` (Invalid Request), answered by that same id so a client matching replies by id gets it; only an id too long to echo inside the frame limit is answered with a `null` id. Before this an oversized reply was written anyway, and a conformant client lost its connection over one answer.

```typescript
// Streaming agent invocation (Phase 4) — returns streamId immediately;
// Gateway emits engine.streamToken / engine.streamDone / engine.streamError notifications
const streamReq: JSONRPCRequest = {
  jsonrpc: "2.0",
  id: crypto.randomUUID(),
  method: "engine.askStream",
  params: { input: "Find all PDFs I received by email last month" },
};
// Response: { streamId: string }
// Notification: { method: "agent.chunk", params: { text } }
// Notification: { method: "engine.streamToken", params: { streamId, text, meta: { modelUsed, isLocal, provider } } }
// Notification: { method: "engine.streamDone",  params: { streamId, meta } }
// Notification: { method: "engine.streamError", params: { streamId, error } }

// Streaming workflow run — `workflow.run({ stream: true })` reuses the SAME
// `agent.chunk` notification as `engine.askStream`; there is no workflow-specific
// chunk method. Emitted per step from `ipc/server/inline-handlers.ts`
// (`sendAgentChunkIfStreaming`), which is a no-op when `stream` is falsy.
// workflow.run(params: {
//   name: string, triggeredBy?: string, dryRun?: boolean,
//   stream?: boolean,                          // opt in to agent.chunk
//   sessionId?: string, agent?: string,
//   streamId?: string,                         // optional — see below
//   paramsOverride?: Record<string, Record<string, unknown>>  // keyed by step label; kept in the run
//     history and the audit row, but no step reads it yet, so no client offers it
// }) -> WorkflowRunResult { runId, status, dryRun, stepResults }
// Notification: { method: "agent.chunk", params: { text: string } }
//
// `agent.invoke` accepts the same optional `streamId` param and echoes it the
// same way. Without a streamId, `agent.chunk` params are `{ text }` exactly as
// before — fully backward compatible. WITH one, every `agent.chunk` this call
// produces carries it: { method: "agent.chunk", params: { streamId, text } }.
// That is also what lets a client that runs a workflow and an ask concurrently
// on ONE connection attribute chunks to either — supply a streamId on both
// calls and each chunk arrives tagged with the id that produced it.
//
// Devil's-advocate mode: BOTH `agent.invoke` and `engine.askStream` accept an
// optional `devil?: boolean` (`nimbus ask --devil`), read with `=== true` so a
// truthy non-boolean cannot flip an answer's whole posture. It must be accepted on
// both, not one: they are separate dispatchers resolving the same agent handler,
// and `engine.askStream` is the path the desktop UI and the editor extension use,
// so wiring one leaves the mode inert on every surface but the terminal. Setting it
// makes the agent argue AGAINST the question's plan and forces the conversational
// route (plan dispatch has no argument to make). See `engine/devil-advocate.ts`.
//
// Point-in-time mode (Phase 10 IC1): `agent.invoke` also accepts an optional `at: string` (`nimbus
// ask --at`), parsed in the gateway zone and refused with -32602 (before the agent runs) when
// present but unusable or in the future. The result echoes `asOfMs` when it was honoured; a client
// that sent `at` and gets no echo is talking to a gateway that ignored it. `engine.askStream` does
// not read `at`. `index.queryItems` and `index.searchRanked` take the same `at` (see
// "Item history and point-in-time queries").
//
// `status` on the result is one of "preview" (dry run) | "done" | "error" |
// "cancelled" — it is the ONLY way an IPC caller can tell a workflow that was
// cancelled after one step apart from one that simply finished in one step;
// callers cannot read the `workflow_run` table directly.
//
// A streamId also registers the run so it can be cancelled — see
// `workflow.cancel` immediately below. Reusing a streamId that is already
// live for the SAME client is rejected with -32602 at workflow.run time.

// Cancel a running workflow — a DISTINCT method from `engine.cancelStream`
// (below): `engine.cancelStream` cannot cancel a workflow run, even though
// both share the same underlying stream registry internally. A workflow run
// is registered under `clientId + SEP + streamId` (SEP is a byte that cannot
// appear in a client-supplied id — both workflow.run and engine.cancelStream
// reject any streamId containing it), so a bare id passed to
// engine.cancelStream can never match a workflow's composite key, however it
// is chosen. A `streamId` is also scoped to the CALLING CLIENT — two
// different clients may use the same id at the same time without
// interfering, and one client cannot cancel another client's run.
// workflow.cancel(params: { streamId: string }) -> { cancelled: boolean }
// `cancelled: false` means no live run of YOUR OWN client held that id
// (already finished, never started, or belongs to another client).
//
// Cancellation takes effect at the NEXT STEP BOUNDARY, not immediately: the
// step already running always completes. A workflow whose current step is a
// long model call will NOT stop early.

// Connector config mutations — emitted from `ipc/connector-rpc-handlers/lifecycle.ts`
// (`emitConfigChanged`) after setConfig / pause / resume / setInterval. Carries the
// full post-mutation snapshot, so a client can reconcile a row without re-reading
// `connector.listStatus`. Suppressed when the session registered no notify sink, or
// when the service has no persisted status row yet.
// Notification: { method: "connector.configChanged", params: {
//   service: string, intervalMs: number,
//   depth: "metadata_only" | "summary" | "full", enabled: boolean
// } }

// Local-auth reuse (`nimbus connector detect`, `connectors/local-auth/`) — read gh/aws/kubectl/
// gcloud's own CLI-managed login state and, on approval, point Nimbus at it instead of minting a
// token.
// connector.detectLocalAuth(params: { sources?: LocalAuthSource[] }) -> LocalAuthFinding[]
//   Read-only: reads gh's hosts.yml, runs `aws configure list-profiles`, `kubectl config …`, and
//   `gcloud config list --format json`; makes no network request. CLI-only — NOT renderer-exposed
//   (I7) and FORBIDDEN_OVER_LAN (I5, this machine's local CLI logins are not a peer's business).
//   `parseSources` validates before any host access, so an unknown source refuses before touching
//   the filesystem. gcloud's finding can report `needs_project` (an active login with no default
//   project) as well as `available` — the one non-`available` status `adoptLocalAuth` still offers.
// connector.adoptLocalAuth(params: { source, account?, profile?, context?, project?, replace? })
//   -> AdoptSuccess | { status: "rejected", reason }
//   HITL-gated (`connector.adoptLocalAuth`, I2 frozen set — one action type covers all four
//   sources per I3, since the gate reads action.type only) via the same ToolExecutor gate every
//   connector action uses; re-runs detection (read-only) before the gate, and only the gh source's
//   post-approval step contacts the network (a `GET api.github.com/user` token check, ledgered by
//   the `connector.credentialProbe` sync-class I29 appender — see § I29 above); gcloud's
//   post-approval step (`connector.auth gcp`'s gcloud arm) writes Vault keys only, so it makes no
//   request and appends no egress row. CLI-only — NOT renderer-exposed (I7) and FORBIDDEN_OVER_LAN
//   (I5, same reasoning as detect, doubled since this one writes Vault credentials). Refused under
//   `--demo` (I41's `dispatchMethod` gate refuses every `connector.*` method outside its read
//   allow-list). gh stores a COPY of the token (as `github.pat`) so a later `gh auth logout` does
//   not disconnect Nimbus; aws/kubectl/gcloud store only a profile name / kubeconfig context /
//   account+project reference the CLI resolves at each sync, so they track the underlying login
//   automatically. `--replace` is the recovery path after a gh re-login.
//
//   gcloud mode writes `gcp.auth_source = "gcloud"` and `gcp.project_id`, and — unconditionally —
//   deletes any stored `gcp.credentials_json_path` (`connectors/_lib/gcp-auth.ts`'s
//   `resolveGcpAuth`: a configured key path always wins over `auth_source`, so leaving one in
//   place would make adopting gcloud mode silently do nothing). The consent payload discloses that
//   clear, but only when a key path is actually on file. `connector auth gcp
//   --gcp-credentials-json` is the reverse direction: it writes `gcp.credentials_json_path` and
//   deletes `gcp.auth_source`.

// Session rehydration (Phase 4 WS6)
// engine.getSessionTranscript(params: { sessionId, limit? }) -> { sessionId, turns: { role, text, timestamp }[], hasMore }  (owner read kinds only, I63; ERR_TRANSCRIPT_FORBIDDEN_CLIENT otherwise)
//   Read from `session_memory` (the `user` and `assistant` rows `runAsk` saves; `tool` notes are left out). With more
//   turns than `limit` (default 100, at most 500) the most recent are returned, oldest first, and `hasMore` is true.
// The getAuditLog agent tool is offered only on an owner read kind's turn (AUDIT_LOG_TOOL_OFFER_BY_KIND, I63).
// engine.cancelStream(params: { streamId }) -> { ok: true }
//   (cannot cancel a workflow run — see workflow.cancel above)

// Audit & Integrity (Phase 4 WS3)
// audit.verify(params: { full? }) -> { ok, verifiedRows, lastVerifiedId, firstBreakAtId?, gaps?: number[], reason? }
//   (`gaps`: `db.repair` rows written without their hashes up to 12.27.0. The walk begins a new chain behind each, as the writer did; `ok` stays false.)
// audit.exportAll({ afterId }) -> { rows: Array<AuditEntry & { rowHash, prevHash }>, nextAfterId: number | null }  (one page, oldest first, at most 1,000 rows and about 512 KB; afterId 0 to begin; the same read as audit.export. Without afterId: a bare array of the whole log, refused above 10,000 rows)
// audit.consentHistory(params?: { cursor?: { id }, limit? 1..100, sinceMs?, untilMs?, decision? 'approved'|'rejected'|'standing_approved' }) -> { decisions: { auditId, actionType, decision, answerSource, timestamp }[], hasMore, nextCursor: { id } | null }
//   (Phase 8.5. Metadata only; decided rows, newest first. Answers only cli, ui or editor, -32000 ERR_AUDIT_FORBIDDEN_CLIENT otherwise, an undeclared connection included (I63).)
//   (audit.list, audit.export, audit.exportAll and audit.toolCalls: the same error for a declared non-owner kind; an undeclared connection included, since step 2 on 2026-12-06.)
// audit.proveByProposer(params: { sinceMs?, untilMs?, proposer? }) -> { labelsVerified: false, groups, totalGroups, scanCut, scanCutSides, completeness }
// audit.listByDoor(params: { door: 'agent'|'model'|'workflow'|'other', proposer?, sinceMs?, untilMs?, limit? 1..1000 }) -> { labelsVerified: false, rows, scanCut }
//   (Phase 28 AD4. Both answer only a connection that declared cli, ui or editor (I63), -32001 otherwise; LAN-forbidden
//   with the whole audit namespace; NOT in the Tauri ALLOWED_METHODS. Labels are the client's own claim.)

// Tool-call audit read surface (Phase 5 T6 PR 2 — V29 tool_call_log)
// IPC-only — NOT LAN-callable (I5), NOT in Tauri ALLOWED_METHODS (I7),
// NOT exposed via the read-only HTTP API. Same exfiltration-class posture as vault.*.
// audit.toolCalls(params: {
//   sessionId?: string,                     // '' = ONLY rows with NULL session_id; non-empty = exact match
//   toolId?: string, status?: 'ok'|'error',
//   since?: number, until?: number,         // unix ms inclusive bounds
//   limit?: number,                         // 1..1000, default 100
//   cursor?: { calledAt: number, id: number } // composite (calledAt, id) resumption cursor
// }) -> { toolCalls: ToolCallLogReadEntry[], hasMore: boolean, nextCursor: { calledAt, id } | null }

// Consent gate — Gateway emits a consent request; client surfaces it to the user
// Gateway → Client: { method: "consent.request", params: { requestId, prompt, details?, actionType?, confirmText?, streamId? } }
//   (`actionType` is the HITL action type, e.g. "data.delete"; absent from an older gateway. A client keys
//   its preview and default focus on it, and fails safe when it is absent.)
//   (`streamId` is the `engine.askStream` run the prompt interrupts, so a client can show that answer as waiting. Sent only
//   to the connection that started the stream, never in `hitl.requested`: `engine.cancelStream` takes a bare id from any caller.
//   Absent for every other call, `agent.invoke` and `workflow.run` included, and from an older gateway.)
//   (`confirmText` is present only for a Wave 4 connector write, `<service>/<verb> <target>` such as `github/merge acme/api#42`: the owner approves only by typing it exactly, and the
//   prompt also ends with the fixed line `To approve, type exactly: <text>` so a client that ignores the field still shows it.)
// Client → Gateway: { method: "consent.respond", params: { requestId, approved: true, typed? } }
//   (`typed`, a string of at most 512 characters, else -32602, is the owner's answer to a `confirmText`; the executor alone
//   compares it, strictly: no trim, no case fold. A missing `typed` on a confirm request, as from an older client, is a
//   mismatch, i.e. a denial. `hitl.requested` carries neither field.)

// Phase 5 surfaces (full signatures in the nimbus-ipc skill registry):
// agents.expert / agents.impact / agents.catchup — read-only built-in agents; emit <agent>.briefReady
// agents.ghost / agents.conflicts / agents.huddle — read-only cross-colleague agents (Phase 6 Slice 6a);
//   fan out federated queries via federation/peer-fanout.ts across paired peers; emit <agent>.briefReady
// metrics.dora        — four DORA calculators from the local index (ipc/metrics-rpc.ts)
// metrics.stats       — bucketed time series over the local index, one value per disjoint bucket
//   (metrics/stats.ts + metrics/stats-buckets.ts); same handler file as metrics.dora
// deploy.preflight    — pre-deploy index check (ipc/preflight-rpc.ts)
// deployment.annotate — internal post-deploy annotation; NOT in the renderer allowlist (ipc/deployment-rpc.ts)
// security.scan { service?, extended?, root? } / security.scanCancel { jobId } — long-running credential-hygiene
//   scan job: replies {jobId} before scanning anything, then scans in ~25 ms slices (keyset pages of 500
//   rows), so other requests and a cancel are served meanwhile; one scan at a time per index (-32000
//   ERR_SECURITY_SCAN_RUNNING); a connection that goes away has its scans cancelled; `root` (absolute folder or file; -32602 otherwise) keeps only filesystem
//   items whose repoRoot + file lie inside it, and the result echoes it; a cancelled scan's result says
//   `cancelled: true` and is audited as security.scan_cancelled; each finding carries `line` (its
//   absolute file line, or null). The full result rides in security.scanDone; a result past the 1 MiB
//   notification limit is dropped, a known limit (a follow-up caps it);
//   emits security.scanProgress / security.scanDone / security.scanError to the STARTING connection only (never
//   broadcast: the result carries each finding's context snippet); cli/ui/editor only (I63,
//   ERR_SECURITY_FORBIDDEN_CLIENT), and only the starting connection may cancel its job; not Tauri (I7),
//   FORBIDDEN_OVER_LAN (ipc/security-rpc.ts, ipc/server/dispatchers/security-scan-owner.ts)
// access.draft { policy, only? } -> { outcome: "opened", policy, repo, branch, pullRequest, removed } | { outcome: "stopped", reason, repo, branch }
// cost.ownerWrite { change: "budget.create", service, input } | { change: "anomaly.answer", anomalyId, answer }
//   -> { outcome, actionType, target, reason?, created? }
//   (ipc/cost-owner-write-rpc.ts) — a new budget at one of nine cost vendors, or the answer to a CloudHealth cost anomaly;
//   security.respond's twin: cli/ui only, off LAN, the Tauri allowlist and the demo gateway, on the same executor
// security.respond { change, target, login? } -> { outcome, target, actionType, reason?, status?, note? }
//   (Phase 12 Wave 3, ipc/security-respond-rpc.ts) — an Okta suspend or unsuspend, or a FireHydrant resolve or close,
//   on security.triage's executor and terms; status "unconfirmed" = sent, and no read afterwards showed it
// security.triage { finding, verb, reason?, resolution?, revoked?, note? } -> { outcome, finding, actionType, reason?, partial? }
//   (Phase 12 slice 5, ipc/security-triage-rpc.ts) — one Semgrep / SonarQube / GitGuardian triage write, built from
//   the indexed finding (security/triage/) and run through the owner's security triage executor (before-read in the
//   prompt, a person's yes on THIS connection only, no delegate). cli/ui only (I63, ERR_SECURITY_FORBIDDEN_CLIENT);
//   FORBIDDEN_OVER_LAN via the security namespace (I5); not Tauri (I7), HTTP or MCP; DEMO_REFUSED_METHODS (I41)
// deps.auditHistory { pkg: string (1..214 after trim), service? } -> DepsAuditHistory & { markdown }
//   (Phase 12 slice 8, ipc/deps-rpc.ts) — a package's version history per repository from the local index (merged bump
//   PRs + the local manifest's item_history), with incidents within 7 days after each arrival. Owner kinds only (I63);
//   FORBIDDEN_OVER_LAN via the deps namespace (I5); not Tauri (I7), HTTP or MCP; served on a demo gateway
// index.reembed / index.reembedCancel — long-running re-embed job; CLI-only (I5/I7);
//   emits index.reembedProgress / index.reembedDone / index.reembedError (ipc/index-reembed-rpc.ts)
// index.rebody / index.rebodyCancel — long-running body backfill for the V48 full-body store:
//   clears a connector's sync watermark so the next sync re-fetches bodies for already-indexed
//   items. Params { service?, dryRun? }; a dry run reports per-service pending-body counts plus
//   the services it CANNOT improve (a connector below `full` depth, or one that never declared a
//   body, stays pending by design). CLI-only — not renderer-exposed (I7) and FORBIDDEN_OVER_LAN
//   (I5, a strictly stronger case than reembed: reembed only recomputes local embeddings, whereas
//   rebody drives real outbound third-party API traffic on the owner's quota);
//   emits index.rebodyProgress / index.rebodyDone / index.rebodyError (ipc/index-rebody-rpc.ts)
// filesystem.ensureRoot — register a local git repo as a blame/index root; CLI-only,
//   FORBIDDEN_OVER_LAN (I5); persists to registered-roots.json, effective next start (ipc/filesystem-rpc.ts)
// filesystem.rootsStatus — read-only: per configured folder, missing / nothing / found / not_scanned, from the
//   counts each folder pass keeps with its sync cursor. Local owner kinds only (undeclared included, outside
//   agents refused), FORBIDDEN_OVER_LAN (I5), not Tauri (I7) or HTTP; never part of diag.snapshot or gateway.ping
// gateway.restartCheck — read-only: what `nimbus init` asks before it offers to restart this gateway. Params { root };
//   returns { rootLoaded, pendingApprovals, runningTasks, desktopApp }. cli/ui connections only; NOT
//   renderer-exposed (I7) and FORBIDDEN_OVER_LAN (I5) (ipc/restart-check-rpc.ts)
// gateway.stop — `nimbus stop`: ends this gateway in order. Params { pid, force? }; returns { stopping, changes: [{ what,
//   startedAt }] }; `stopping: false` while an approved infrastructure change runs and `force` is not set. cli/ui
//   connections only; NOT renderer-exposed (I7) and FORBIDDEN_OVER_LAN (I5) (ipc/stop-rpc.ts)
// index.demoSymbol  — read-only: one indexed symbol under a repo root, so `nimbus init` can print a
//   real file:line instead of a placeholder. Returns DemoSymbol | null (null = nothing indexed yet).
//   CLI-only: NOT renderer-exposed (I7 — no renderer consumer) and FORBIDDEN_OVER_LAN (I5 — a peer
//   has no use for this machine's onboarding hint) (ipc/index-demo-symbol-rpc.ts)
//
// Phase 6 surfaces (Team; full signatures in the nimbus-ipc skill registry):
// federation.* — consent-scoped peer federation; LAN admits read-only answers (query / expertise / policy /
//   auditExport / purge-via-HITL) through query-gate.ts (I17); management methods local/Tauri-only (I5), federation.pair CLI-only
// identity.*   — OIDC device-code SSO; identity.{login,status,logout,listBindings} renderer-callable,
//   identity.bind / identity.unbind CLI-only; raw tokens Vault-only (I18)
// scim.*       — SCIM provisioning; scim.{status,listUsers} renderer-callable, scim.{setToken,deprovision} CLI-only;
//   inbound SCIM writes arrive via the /scim/v2/Users routes on the I13 write allowlist
//
// Phase 6 Slice 4 surfaces — org policy + admin console + observability + GDPR purge:
// policy.show       — resolved EnforcedPolicy snapshot (read; renderer-exposed)
// policy.sign       — sign nimbus.policy.toml over canonical bytes (privileged; NOT renderer-exposed)
// policy.trust      — pin/rotate the policy publisher pubkey (`nimbus policy trust`; privileged)
// policy.refetch    — pull the latest signed policy from the org anchor peer (privileged)
// team.purge        — orchestrate a GDPR subject purge across the team (privileged; HITL-gated)
// team.auditMerged  — merged team audit-log view (read; renderer-exposed)
// policy.freeze     — freeze the pinned anchor (V118 `policy_anchor_pin.frozen`): the last valid policy stays in
//   force and every update is refused until a re-pin; audited `policy.freeze`. Owner-write kinds only (cli/ui, I63);
//   FORBIDDEN_OVER_LAN with the whole policy namespace (I5); not Tauri (I7) or HTTP (ipc/policy-freeze-rpc.ts, Phase 12 Wave 5)
//
// Phase 12 Wave 5 — `nimbus panic` (ipc/panic-rpc.ts, ipc/team-revoke-peer-rpc.ts, routed by
// ipc/server/dispatchers/panic-rpcs.ts; runner in panic/):
// panic.plan {} -> PanicInventory { counts, peers, policyAnchor (pin == own anchor key), selfFingerprint, rotation } — the panic card; changes
//   nothing, writes no audit row. Owner-WRITE kinds (isOwnerWriteKind: cli, ui) because it names every credential
//   and peer; refused to editor/mcp/http/chatops/undeclared (-32000 ERR_PANIC_FORBIDDEN_CLIENT)
// panic.run { confirm: "panic" } -> PanicResult { runId, steps, counts, peers, selfFingerprint (this machine's OLD
//   identity fingerprint, from the pre-run inventory), anyFailed, summaryAudited, restore, rotation,
//   shareOldFingerprint?, notes } — the eight fixed steps (lan_stop, chatops_stop, http_bearers, delegations,
//   federation_grants, lan_pairings, identity_key, signing_keys), each audited `panic.<step>` {runId, step, outcome,
//   count} then `panic.run` {runId, outcome, failedSteps}; hitl_status "not_required" (the typed confirm is the CLI's).
//   Same kinds as panic.plan; single-flight (ERR_PANIC_RUNNING); any other confirm -32602 ERR_PANIC_CONFIRM_REQUIRED;
//   DEMO_REFUSED_METHODS (I41)
// team.revokePeer { peer: fingerprint|name } -> { peerId, name, grantsRevoked, teamVaultGrantsRevoked,
//   delegationsRevoked, pairingRemoved, policyAnchorPinned } — revoke every grant of one peer and remove its LAN
//   pairing in one transaction, then audit `team.revokePeer`; fingerprint case-insensitive, name exact (one match,
//   else ambiguous_peer listing fingerprints); owner-write kinds (cli, ui); DEMO_REFUSED_METHODS (I41)
// All three: the whole `panic` namespace and `team.*` are in FORBIDDEN_OVER_LAN (I5); none is in the Tauri
//   ALLOWED_METHODS (I7: `ui` is admitted by kind, but the renderer cannot reach them), on HTTP, or a model/agent tool
// admin.status      — GatewayStatus snapshot for the admin console (read; renderer-exposed)
// config.explain    — where one config value (or every value) came from across the layers (read; CLI-only, LAN-forbidden,
//   absent from the Tauri allowlist; params {path?}); diag.snapshot also gains a `configLayers` field (profile + layer list)
// catalog.list      — the built-in agents (with visible) and every connector on the install (read; CLI-callable,
//   LAN-forbidden, on the Tauri allowlist since role packs P4; no params). Since role packs P5 the result also
//   carries `suggestedConnectors` (the active packs' suggestions in pack then manifest order, or the neutral six
//   google_drive/slack/notion/gmail/github/linear when no pack suggests any; ids not on the install dropped)
//   and each built-in connector's `signIn` (`browser` | `atlassian` | `token` | `terminal` | `local`, derived from
//   the same table `connector.auth` dispatches on, `connectorSignInKind` in `ipc/connector-rpc-handlers/auth.ts`;
//   `local` = a source on this machine that `connector.auth` refuses, nothing to sign in to)
// Federation wire (peer ↔ peer over LanServer): federation.policy (serve signed policy),
//   federation.auditExport (audit-log shipper), federation.purge (HITL-gated serve + signed deletion record)
//
// Phase 6 Slice 2 surfaces — Team Vault + Quorum HITL:
// teamvault.{put,delete,grant,revoke,list} — team-scoped credentials (put/delete HITL-gated, grant/revoke/list; I19); local-only (I5);
//   all but list for `cli` and `ui` connections only (I63)
// federation.{invoke, askInvoke, quorumRespond, approvalRespond, requestApproval} — federated invoke + HITL (I20, I21)
// hitl.{delegate, revokeDelegation, listDelegations, pendingQueue} — quorum/delegation management (local-only; I5); all but
//   listDelegations for `cli` and `ui` only (I63). pendingQueue -> { requests: [{ method, params }] }: every question below
//   that is still open, the one that ends first at the front
//
// What a colleague asks the person here (since 2026-12-29 to `cli` and `ui` connections only, I63; `nimbus team listen`).
// Every one carries requestId and expiresAtMs, and takes { requestId, approved } -> { matched }; matched false = nothing waits:
//   federation.consentRequest   { peerId, namespace, purpose, role } -> federation.consentRespond (role `purge`: an erase request)
//   federation.preflightRequest { peerId, namespace, ref, changedSurface, changedCount, purpose, command, cwd } -> federation.preflightRespond
//   federation.scheduleRequest  { peerId, fromMs, toMs } -> scheduling.respond, also with answerSource `human`
//   federation.quorumRequest    { peerId, entry, toolId, purpose, inputs, approversNeeded } -> federation.quorumRespond
//   federation.approvalRequest  { source: `delegated`, peerId, actionType } or { source: `chat`, prompt } -> federation.approvalRespond
// Who may call each federation.* method on this computer's socket: LOCAL_CALLER_BY_METHOD, `ipc/federation-rpc/callers.ts`.
//   What only a colleague calls (query, invoke, preflight, …) is refused there: ERR_FEDERATION_PEER_ONLY (I17)
//
// Phase 6 Slice 5 surfaces — ChatOps (Slack/Teams bot):
// chatops.{status, start, stop, test} — bidirectional `@nimbus` bot (I23; CLI-only for start/stop/test; status only renderer-readable)
//
// Phase 6 Slice 6a surfaces — cross-colleague read-only agents:
// agents.ghost / agents.conflicts / agents.huddle — fan out over paired peers via federation/peer-fanout.ts;
//   renderer-exposed (read-only briefs, Tauri count 99); emit <agent>.briefReady notifications
//
// Phase 6 Slice 8 surfaces — Share & Virality (Waves 8a–8d):
// share.create       — I27 gate: redact → owner-HITL → sign → persist → emit (CLI-only; FORBIDDEN_OVER_LAN)
// share.verify       — verify a share file or URL signature (read; renderer-exposed)
// share.list         — list share records (read; renderer-exposed)
// share.get          — retrieve a single share record (read; renderer-exposed)
// share.pubkey       — return the gateway's share signing pubkey (read; renderer-exposed)
// share.prune        — prune expired share records (CLI-only; FORBIDDEN_OVER_LAN)
// share.approvalRespond — owner HITL response for share.publish (local/CLI-only; FORBIDDEN_OVER_LAN, NOT in Tauri ALLOWED_METHODS)
// share.replay       — re-run a share's read-only tool calls locally; divergence report (8c)
//   share.create to a web address, share.verify and share.replay from one, and each replayed step: one `share` egress
//   row before every request, and no request without it (I29, `share/share-fetch.ts`; ERR_SHARE_NOT_LEDGERED)
// share.inbox        — list inbound forwarded shares from share_inbox (read; renderer-exposed; 8d)
// federation.shareForward  — asker-side trigger to forward a share to a peer (local-only; FORBIDDEN_OVER_LAN; 8d)
//   Builds the forwarding hop (signs contentHash ++ prior-chain with the local Ed25519 share key),
//   appends to forwarding.hops, and sends the forwarding envelope to the target peer via the LAN channel.
// federation.shareReceive  — answerable over the LAN wire; stores the inbound share in share_inbox (NOT FORBIDDEN; 8d)
//   The inbound forwarded share is stored inert (no auto-index, no auto-execute) — a tested property.
//   Receiving needs no HITL; the local owner reviews via share.inbox.
//
// Connection handshake:
// session.declareKind — declare what KIND of client owns this connection ("cli" | "mcp" | "ui" | "editor");
//   returns { kind } with the effective value. Answered in `ipc/server/server.ts` `dispatchMethod`
//   ahead of every namespace dispatcher, and stored in the `ClientKindStore` keyed by connection id.
//   FIRST DECLARATION WINS and it is immutable for the connection's lifetime; an unrecognised value
//   collapses to "unknown" rather than being rejected. This is an honesty-of-record mechanism, NOT
//   an authorization one — every client on this socket is a local process the owner started — and it
//   is what makes `ctx.caller.kind` server-derived, so the I29 MCP-brief append can never be
//   triggered (or suppressed) by a caller-supplied param.
//   NOT renderer-exposed: it is deliberately absent from the Tauri `ALLOWED_METHODS` (I7) — the
//   desktop UI's connection kind is a property of the bridge, not something the renderer should be
//   able to restate. Unreachable over LAN by construction: the LAN path routes only to
//   `dispatchFederationRpc`, which never sees this method.
//   Client side: `packages/cli/src/mcp/adapter.ts` calls it once per connection; a gateway that
//   rejects it as an unsupported method makes the MCP adapter withhold its twelve agent tools
//   (fail-closed — see I29 in docs/SECURITY-INVARIANTS.md), while a disconnect-class failure is
//   treated as a dead transport and changes nothing.
//
// Chat sessions (session memory, V10; labels V115):
// session.list → { sessions: { sessionId, lastWriteAt, chunkCount, title, pinned, pinnedAt }[] }
//   pinned first (newest pin first), then lastWriteAt DESC; at most 500.
// session.clear { sessionId? } → { ok, cleared } — with no id, deletes every UNPINNED session and
//   returns { ok, cleared: "all", keptPinned }.
// session.setTitle { sessionId, title: string | null } → { ok, sessionId, title }
// session.setPinned { sessionId, pinned: boolean } → { ok, sessionId, pinned, pinnedAt }
//   Phase 8.5. Served to cli/ui/editor (SESSION_LABEL_BY_KIND, I63); -32000 ERR_SESSION_FORBIDDEN_CLIENT
//   otherwise, -32602 ERR_SESSION_NOT_FOUND for a session with no chunks. A pin also keeps the session past
//   the [session] memory_ttl_hours prune. LAN-forbidden; not renderer-callable.
//
// session.prove { clientNonce } → { serverNonce, serverProof }
// session.proveClient { clientProof } → { proven: true }
//   The proven local channel (IPC secrets slice S1, 2026-12-02): before a client sends or receives
//   a secret it proves that the process on the socket is the real gateway of the same user. The
//   gateway writes a fresh 32-byte key to `<dataDir>/ipc-proof-<id>.key` (owner-only: mode 0600 on
//   POSIX, a protected owner-only DACL on Windows) under a temp name BEFORE it binds and renames it into
//   place right after the bind (a second gateway that loses the bind never touches the live key);
//   both proofs are HMAC-SHA256
//   over `label ‖ 0x00 ‖ clientNonce ‖ serverNonce`. Per-connection state none → challenged →
//   proven | failed (one attempt per challenge; failed is final). Errors are the fixed
//   `ERR_PROOF_UNAVAILABLE` / `ERR_PROOF_REFUSED`, never an echo of params. Answered in
//   `packages/gateway/src/ipc/server/server.ts` beside session.declareKind through
//   `packages/gateway/src/ipc/proof/ipc-proof-server.ts`.
//   The key file's OS-specific create/verify is the PAL module
//   `packages/gateway/src/platform/owner-only-file.ts`
//   (Windows: `packages/gateway/src/platform/win32-owner-only-file.ts`, and for the named pipe itself, right
//   after the listen, `packages/gateway/src/platform/win32-owner-only-pipe.ts` + the pure SDDL check
//   `packages/gateway/src/platform/owner-only-sddl.ts`, which also
//   accepts a well-known account's alias such as SY or LA); `packages/gateway/src/ipc/proof/` never branches on the OS.
//   Forbidden over LAN; not renderer-exposed. Client side: every CLI connection is a
//   `ProvingIpcClient` (`packages/cli/src/lib/ipc-proof/`), which holds the
//   `SECRET_IPC_METHODS` until the connection is proven. The gateway refuses them, and all of
//   `honeytoken.*`, on an unproven connection (I62). Design: the 2026-12-02 IPC secret channel design (branch
//   dev/asaf/ipc-secrets-design; specs never land on main).
//
// Phase 6 S1 surfaces — Egress Ledger (provable locality; I29 / static D22, V44 `egress_ledger`):
// egress.head        — ledger head hash + row count (read; renderer-exposed)
// egress.list        — list egress_ledger rows, clamped (read; renderer-exposed)
// egress.verify      — offline BLAKE3-chain verify, timing-safe (I10); a degraded chain reports `indeterminate`, never a false 0 (read; renderer-exposed)
// egress.proveWindow — rows + completeness (coverage, count, `indeterminate`) backing `nimbus prove` and `nimbus egress` (read; renderer-exposed);
//                      `completeness.firstBootMarkerAt` is set only when an explicit `since` precedes the ledger's first boot marker
// egress.prune       — the SOLE ledger mutation: HITL-gated continuing tombstone (I2 frozen set; CLI/owner-only, NOT renderer-exposed)
// egress.appended    — `gateway.event` kind, not a method: { headId, rowCount }, sent to every local connection when ledger rows commit; coalesced to 250 ms, never over LAN (I29)
//
// Spine S2 slice 1 — sandboxed code execution (invariant I33 / static D23):
// exec.run             — the ONLY transport to `exec/exec-gate.ts` runExecution(). Refuses (before any
//   prompt) when disabled by `[code_execution] enabled` or by EnforcedPolicy.capabilitiesDisabled;
//   resolves the runtime from a registry, never a caller argv; builds a SandboxPolicy with an empty
//   network set; then blocks on the LOCAL owner's approval of the verbatim body. `cwd` is REQUIRED —
//   never defaulted, since the gateway's cwd is not the caller's. RCE-class: NOT renderer-exposed (I7).
// exec.approvalRespond — the owner's answer to exec.approvalRequest, which goes to every `cli` and `ui`
//   connection and to no other. An answer from any other kind is refused with -32000
//   ERR_EXEC_FORBIDDEN_CLIENT and the prompt stays open (I63); the prompts of toolgen.create and
//   toolgen.save work the same way (ERR_TOOLGEN_FORBIDDEN_CLIENT).
//   The WHOLE `exec` namespace is FORBIDDEN_OVER_LAN (I5), not just exec.run: admitting the respond
//   verb would let a paired peer APPROVE code running on the owner's machine, defeating I33 without
//   ever calling exec.run over the wire. Namespace-level, so a future exec.* verb is forbidden by
//   default rather than by memory.
//
// Phase 6 S1 surfaces — why agent (six-lane provenance brief over the 1a graph edges; why-lens step 1b):
// agents.why      — full six-lane brief (authorship/pull_request/ticket/discussion/driver/downstream);
//   async, returns { sessionId } immediately, emits why.briefReady / why.briefError; renderer-exposed (Tauri count 101)
// agents.whyPeek  — synchronous sub-300ms one-liner (author · sha · date · subject · PR # · ticket); renderer-exposed (Tauri count 101)
//   Both read-only, never HITL; an unblamed line triggers one cached, root-fenced local `git blame` subprocess
//   (not a connector dispatch, no I29 row) via `ensureBlameLine` / `git_blame_line`.
//
// Phase 6 S1 surfaces — glossary agent (implicit-knowledge terminology; V45 `glossary_term` / `glossary_pass_state`,
// widened by V46 to allow definition_source='manual' — manual term authoring):
// agents.glossary   — async, returns { sessionId } immediately, emits glossary.briefReady / glossary.briefError;
//   renderer-exposed (Tauri count 102). Reads only `term` / `limit` from params.
//   Read-only, never HITL, never `connectors.dispatch` — zero `egress_ledger` rows.
// glossary.refresh  — drives an on-demand extraction pass now (`nimbus glossary --refresh`); long-running job
//   via LongRunningJobRegistry, returns { jobId } and emits glossary.passProgress / glossary.passDone /
//   glossary.passError. Fails fast with ERR_GLOSSARY_PASS_RUNNING if a pass (scheduled or on-demand) is
//   already in flight — shares the single-flight guard with the debounced post-sync trigger.
// glossary.rebuild  — same job shape as glossary.refresh, but truncates `glossary_term` +
//   `glossary_pass_state`, deletes every projected item, and re-mines from the first item
//   (`nimbus glossary --rebuild [--yes]`; the CLI previews the delete count without `--yes`).
//   Both glossary.refresh / glossary.rebuild: write-class (rebuild is destructive), so the whole
//   `glossary` namespace is LAN-forbidden (I5) and NEITHER is in Tauri's ALLOWED_METHODS (I7) —
//   local/CLI-only, unlike the read-only agents.glossary above.
//
// Phase 6 S1 surfaces — decisions agent (implicit ADR extractor; V47 `decision_record` /
// `decision_evidence` / `decision_pass_state`):
// agents.decisions  — async, returns { sessionId } immediately, emits decisions.briefReady /
//   decisions.briefError; renderer-exposed (Tauri count 103).
//   Read-only, never HITL, never `connectors.dispatch` — zero `egress_ledger` rows.
// decisions.refresh — drives an on-demand extraction pass now (`nimbus decisions --refresh`);
//   long-running job via LongRunningJobRegistry, returns { jobId } and emits decisions.passDone /
//   decisions.passError. Unlike glossary there is NO decisions.passProgress payload in practice:
//   `DecisionRefresher.run()` carries no `onProgress` hook, so the registry's progress channel has
//   nothing to relay. The "already running" guard lives inside `run()` and is async, so a caller
//   can receive { jobId } and then an immediate decisions.passError (ERR_DECISIONS_PASS_RUNNING),
//   rather than never receiving a jobId at all as with glossary.
// decisions.rebuild — same job shape, but clears the decision store — including every `vetoed`
//   row — resets the watermark and re-mines from scratch (`nimbus decisions --rebuild [--yes]`).
//   Both decisions.refresh / decisions.rebuild: write-class (rebuild is destructive), so the whole
//   `decisions` namespace is LAN-forbidden (I5) and NEITHER is in Tauri's ALLOWED_METHODS (I7) —
//   asserted by name, not by count — local/CLI-only, unlike the read-only agents.decisions above.
//   Both exist only when `[decisions].enabled`; otherwise the refresher is never constructed and
//   the methods surface as "Method not found".
// decisions.status  — what the decisions pass has read and found (read; no params; answered with or
//   without a refresher, so a disabled pass reports `enabled: false` rather than "Method not found"):
//   { enabled, state (the pass scheduler's idle/running/stopped/disabled), lastPassAt, minConfidence,
//   windowDays (90), sources [{service,type,kind,items}] — effective decision source types with items
//   modified inside the window, candidates {pending,extracted,vetoed} and shown, both windowed under the
//   brief's own `decisionVisibilityFilter`, and recent — up to 5 shown statements, ≤ 280 chars }.
//   LAN-forbidden with the rest of `decisions.*`; role-aware onboarding (role packs P5) reads it.
//
// Phase 6 S1 surfaces — ownership agent (git-blame-derived ownership graph; V51 `owns` /
// `contains` / `tracks_remote` relation types + `ownership_pass_state`):
// agents.ownership  — async, returns { sessionId } immediately, emits ownership.briefReady /
//   ownership.briefError; renderer-exposed (Tauri count 104, before agents.premortem below took
//   it to 105; premortem has since been removed again, 111 → 116). Reads only `path` / `service` from
//   params — mutually exclusive, rejected with -32602 if both are given.
//   Read-only, never HITL, never `connectors.dispatch` — but NOT zero `egress_ledger` rows in
//   general: an MCP-declared caller appends exactly one `source_type='mcp'` row and an HTTP
//   caller (`POST /v1/agents/ownership`) appends exactly one `source_type='http'` row (I29,
//   asserted end-to-end in `ownership.e2e.test.ts`); only a CLI-declared caller appends zero.
// ownership.refresh — drives an on-demand derivation pass now (`nimbus owners --refresh`);
//   long-running job via LongRunningJobRegistry, returns { jobId } and emits ownership.passDone /
//   ownership.passError. Like decisions there is NO ownership.passProgress payload in practice:
//   `OwnershipRefresher.run()` carries no `onProgress` hook. The "already running" guard is
//   checked synchronously inside `run()`, so a caller can receive { jobId } and then an almost
//   immediate ownership.passError (ERR_OWNERSHIP_PASS_RUNNING) rather than never receiving a
//   jobId at all.
//   Takes NO parameters, and that is a safety property, not tidiness: the pass clears and
//   re-emits every ownership edge it owns wholesale each run, so a caller-supplied root list
//   would silently ERASE the ownership of every path under an omitted root.
//   No ownership.rebuild counterpart exists — the pass already clears-and-re-emits wholesale
//   every run, so a "rebuild" verb would be a synonym for refresh.
//   ownership.refresh: write-class (clears and re-derives the whole graph), so the whole
//   `ownership` namespace is LAN-forbidden (I5) and it is NOT in Tauri's ALLOWED_METHODS (I7) —
//   local/CLI-only, unlike the read-only agents.ownership above.
//   Exists only when `[ownership].enabled` (default true); otherwise the refresher is never
//   constructed and the method surfaces as "Method not found" — `agents.ownership` still serves
//   whatever the graph last held (or an empty-graph gap note if no pass has ever run).
//
// Spine S1 surfaces — pre-mortem (PR A: schema + a debounced background theme-mining pass,
// 2026-08-09; PR B: the reader + cohort/risk/watcher logic, 2026-08-11):
// V53 `premortem_theme` / `premortem_theme_evidence` / `premortem_pass_state` /
// `premortem_watcher_proposal` — all four tables now have a reader. `premortem_watcher_proposal`
// is written by `agents.premortem` (via `proposeWatchers`), not by the background pass.
// agents.premortem  — the thirteenth built-in agent. Async, returns { sessionId } immediately,
//   emits premortem.briefReady / premortem.briefError; was renderer-exposed (Tauri count 104 → 105), removed in the role-packs desktop change (111 → 116).
//   Four SEQUENTIAL lanes, not AgentCoordinator-parallel (each depends on the previous one's
//   output): resolve `epicRef` (a Jira epic, Linear project, monday.com parent item or Azure DevOps ticket with children; `--service` overrides derivation entirely) to
//   its affected services, `selectCohort` an IDF-weighted service-overlap cohort of closed
//   epics, `computeRisks` five structural risks over that cohort (cycle-time overrun, size
//   overrun, review drag, incident coupling, abandonment), and `themesForServices` recurring
//   blocker themes from the V53 pass.
//   **NOT purely read-only** — the one narrowly-bounded exception to the built-in-agent shape
//   invariant (see the `nimbus-agent-patterns` skill for its exact bounds). `proposeWatchers`
//   writes two `watcher` rows (incident, failed deploy) per affected service that resolves to a configured
//   `[ci.service.<id>]` id, always `enabled = 0` (paused), plus its
//   `premortem_watcher_proposal` tombstone, in one transaction so the two can never land
//   separately. The condition is scoped by `filter.affectedService` (the config id, matched
//   against the incident graph entity), not `filter.service` (the `item.service` column, always
//   the connector id for an incident); an unmapped repo gets neither row and a named gap instead. This is NOT an I2/HITL matter: I2 governs `HITL_REQUIRED_BACKING` action types
//   that leave the machine via `engine/executor.ts`'s `gate()`, and a local SQLite insert never
//   reaches that gate — the same shape as `glossary`/`decisions`/`ownership`'s own local writes.
//   The safety property is `enabled = 0`: `listEnabledWatchers` filters on `enabled === 1`, so a
//   paused row cannot fire until a human arms it through the existing watcher-arming path.
//   `--repropose` (`repropose: true` in params) deletes ONLY this epic's tombstones before
//   proposing, so a deliberately-deleted watcher is re-created (paused) rather than staying
//   `suppressed`; never a global clear.
//   **A paused deploy-failure watcher is proposed too.** Deploy-failure is a watcher
//   CONDITION KIND, not one of the five risks above (there is no deploy-failure risk; the fifth
//   is abandonment). The watcher engine scopes a `deploy_failed` watcher by
//   `filter.affectedService` (matched against `graph_entity.metadata.affectedService`), the
//   same dimension the incident proposals use, and the annotation paths graph each deployment
//   (`deployment/graph-annotated.ts`), so there is an entity to match.
//   **Review drag is measured only where a PR carries both `opened_at_ms` and `merged_at`**:
//   GitHub and GitLab can write both; Bitbucket never records a merge time, so the brief reports
//   a named gap that names the forge rather than a fabricated figure for that repo.
//   **Incident coupling** translates a cohort repo to a DORA `[ci.service.<id>]` config id via
//   the injected `ServiceIdentityResolver`, denominates its rate on `measured` (cohort members
//   actually queried — a resolvable service AND a usable window), never on the full cohort, and
//   reports `null` rather than a fabricated `0` when nothing could be checked.
//   `agents.premortem` is EXCLUDED from every external agent surface (`POST /v1/agents/{agent}`
//   and ChatOps) and the MCP tool surface — `EXTERNAL_EXCLUDED_AGENT_METHODS` in
//   `ipc/agents-rpc.ts` — matching `agents.preflight`, because an external caller reaching a
//   write with no HITL gate is the same shape of concern preflight is excluded for. It remains
//   reachable from the CLI socket (not the Tauri renderer: it is off `ALLOWED_METHODS`).
//   Confidence tops out at 0.86 (`THEME_CONFIDENCE_CEILING`): no tracker has all of its ticket
//   comments indexed. (`decisions` had the same 0.86 ceiling until #1307 made it reachable at 1.0;
//   `glossary` has no confidence-ceiling concept.)
// premortem.refresh — drives an on-demand theme-extraction pass now. Takes NO parameters —
//   rejected with -32602 if any are supplied (`dispatchPremortemRpc` → `handleRefresh` in
//   `ipc/premortem-rpc.ts`). The pass RESUMES from a persisted `arrival_seq`
//   (`premortem_pass_state`, a place in `item_arrival`) rather than re-deriving its tables wholesale,
//   so `refresh` mines only epics indexed after the last pass — unlike `ownership.refresh`, which clears and
//   re-emits everything each run. Still no premortem.rebuild counterpart: `agents.premortem` now
//   has a reader, but there are no vetoes to recover (unlike `decisions`/`glossary`), so a reset
//   verb would have nothing to visibly fix.
//   premortem.refresh: write-class, so the whole `premortem` namespace is LAN-forbidden (I5).
//   It is NOT in Tauri's ALLOWED_METHODS (I7); neither is `agents.premortem` above any more.
//   Exists only when `[premortem].enabled` (default true); otherwise the refresher is never
//   constructed and the method throws `ERR_PREMORTEM_DISABLED` rather than surfacing as
//   "Method not found" — `dispatchPremortemRpc` always claims the `premortem.` prefix.
//   **Trackers (Phase 10 PM2):** the discover stage runs one statement per tracker in
//   `EPIC_TRACKERS` (`trackers/registry.ts`; each description in `trackers/epics.ts`), merged by
//   arrival: Jira keys on
//   `metadata.issue_type = 'Epic'` (written by `jira-sync/issue-row.ts`), Linear on `type = 'project'`
//   (`linear:project` items written by `connectors/linear-projects.ts`; `linear-sync.ts` never
//   writes `issue_type`), and monday.com and Azure DevOps on an item that has children. The cohort, child-count and affected-service queries take the same
//   `EpicTracker` descriptor (alias-literal SQL fragments: epic row, child join on the epic ROW's
//   `external_id`, display key), so an epic is only ever compared with epics of its own
//   tracker. A Linear project's children are the issues whose `project_id`
//   equals its UUID; its human reference is its slug id (never the UUID). The pass keeps ONE
//   place, so `--refresh` does not reach a closed epic indexed before it: the brief reports those
//   with no theme as an upper bound (`mayBeUnminedEpics`, for every tracker), and a per-tracker place is a follow-up that needs a
//   migration.
//   **`parent_key` is TEAM-MANAGED-Jira-only, narrower still:** `connectors/jira-sync/issue-row.ts`
//   writes `metadata.parent_key` only on team-managed projects; classic company-managed projects express
//   epic membership through a per-instance `customfield_100xx` this connector does not chase, so
//   `parent_key` is simply absent there. On a company-managed project the discover stage still
//   finds the closed epic, but `epic-services.ts` resolves it to zero affected services (no
//   children to walk), so the pass yields no theme for it — and `agents.premortem`'s own
//   affected-service derivation hits the same wall for the SAME reason (see `nimbus pre-mortem`
//   in the CLI reference).

// --- Contribution brief (S1 "Local Brain", shipped 2026-08-12) ---------------------------
// agents.negotiate  — the fourteenth built-in agent. Async, returns { sessionId } immediately,
//   emits negotiate.briefReady / negotiate.briefError; renderer-exposed (Tauri count 105 → 106).
//   Purely read-only: no HITL, no `connectors.dispatch`, and no `item`/graph write at all —
//   unlike `agents.premortem` above, it is the ordinary built-in-agent shape.
//   Params: `{ sinceMs?: number, personId?: string }`. `sinceMs` is bounded at **365 days**, not
//   the shared 90-day `MAX_SINCE_MS` every sibling validator uses — an annual review needs a year
//   of evidence. `requireNegotiateParams` IMPORTS that ceiling from `agents/negotiate.ts` rather
//   than restating the literal: two copies drifting apart fails silently (the IPC accepts a window
//   the agent then clamps with `Math.min`), which is the silent-clamping behaviour the explicit
//   -32602 rejection exists to replace. `personId` is trimmed and capped at 256 chars.
//   Six lanes run through `AgentCoordinator` (authored PRs, reviewed PRs, tickets, ownership,
//   decisions, writing). **Honesty contract — the load-bearing property of this agent:** every
//   lane-backed field on `NegotiateBrief` is `| null` and starts at `null`; a lane that threw, or
//   never ran for want of a resolved subject, stays `null` and renders "_could not be computed_".
//   There is no `?? 0` anywhere in this agent and none may be added — a number that was not
//   measured must never render as a zero, because the artifact is one a person may carry into a
//   compensation conversation. The same contract drives four disclosures the brief makes
//   unconditionally: (a) an explicit `--person` that matches no `person` row raises a
//   `missing_user_identity` gap stating the counts are STRUCTURALLY zero rather than measured —
//   including the `git:<email>` blame-alias shape, which is a `graph_entity`, not a `person.id`,
//   so only the ownership lane can measure it: the three `item.author_id`-keyed lanes cannot,
//   and neither can PRs authored or tickets, whose graph edges are built from `item.author_id`
//   (the two cases state different facts and are not collapsed); (b) the window is "ACTIVE in",
//   not "created in", since `item` carries no creation timestamp and every item-backed lane
//   filters on `modified_at` (GitHub's `updated_at`); (c) the ownership section repeats
//   `nimbus owners`' authorship-derived-not-accountability label, since it reads the same `owns`
//   edges; (d) incidents resolved / on-call shifts / deploys triggered are named as unavailable
//   on every run. Personal document sources are gated by `[negotiate] personal_sources`, resolved
//   in `handleNegotiate` from `configDir` (never defaulted inside the agent, so no caller can
//   silently disable an opt-in the user's `nimbus.toml` still claims); `personalDocsConfigured` is
//   the INTERSECTION with the personal-capable service list, never the array length, and
//   unrecognised entries are echoed back in the `sources` section rather than dropped.
//   Each of the five item-backed lanes carries bounded EVIDENCE REFS (title +
//   COALESCE(canonical_url, url), cap `NEGOTIATE_EVIDENCE_LIMIT` = 5, ordered
//   `modified_at DESC, id ASC` for run-to-run stability). Truncation self-discloses via
//   `NegotiateEvidence.total`, the same rule `statsCoverage` follows — a capped list must
//   never read as exhaustive. Ownership carries none (it already enumerates its targets);
//   tickets cites only the OPENED issues, never the closed-by-authored-PR hop, which would
//   cite issues the subject did not file. The writing lane's evidence query reproduces the
//   `personal_sources` gate exactly, so evidence can never disclose what the counts withhold.
//   `agents.negotiate` is EXCLUDED from every external agent surface (`POST /v1/agents/{agent}`
//   and ChatOps — `EXTERNAL_EXCLUDED_AGENT_METHODS` in `ipc/agents-rpc.ts`) and the MCP tool surface
//   (`packages/cli/src/mcp/agent-tools.ts`) — but for a DIFFERENT reason than
//   `agents.preflight`/`agents.premortem`: it has no side effects and its shape fits the
//   runId+poll contract fine. The reason is the SUBJECT. Combined with `--person`, an exposed
//   version would let any holder of the `agents` bearer token — or any model driving the tool
//   server — assemble a compensation-relevant dossier on any indexed person without the machine's
//   owner initiating it. The CLI socket and the Tauri renderer are same-machine, owner-initiated
//   surfaces (I7's XSS threat model, not "arbitrary network caller"); the local HTTP API is not.
//   This is the surface to consult before adding any future agent to the HTTP list: "writes
//   nothing" is NOT sufficient grounds for exposure.

// --- Computer-use loop (Spine S2, browser + terminal lanes; invariant I35 / static D26, V57) ----
// New subsystem `computer-use/` (`cu-gate.ts`/`cu-session.ts`/`cu-classify.ts`/`cu-actuate.ts`/
// `cu-consent-broker.ts`/`cu-request-policy.ts`/`cu-store.ts`/`cu-tools.ts`/`cu-types.ts`/
// `cu-terminal-buffer.ts`),
// deliberately parallel to `exec/` in shape and naming: `cu-gate.ts`'s `openSession()`/`runAction()`
// is the I35 chokepoint, exactly as `exec-gate.ts`'s `runExecution()` is I33's. A computer-use
// action is NOT a connector call (no `mcpToolId`, no `connectors.dispatch`), which is why it has
// its own gate rather than a widened `ToolExecutor` action type — the same reasoning I33 already
// established. The gate reuses I33's machinery rather than reimplementing it: the same
// `SandboxRunner`/`SandboxPolicy` from the PAL, the same `ConsentBroker` (a fourth thin binding,
// `cu-consent-broker.ts`, after share/federation-preflight/exec), the same `appendAuditEntry` chain.
//
// computer.sessionOpen  — the ONLY way to open a live envelope. Refuses BEFORE consent when
//   `[computer_use] enabled` is false, when `EnforcedPolicy.capabilitiesDisabled` forbids it (I22),
//   or when the requested lane is absent from `allowed_lanes`; asserts, STILL BEFORE CONSENT, that
//   the EXACT launch policy this session will spawn with is safe (`cu-lanes/browser-launch.ts`'s
//   `assertBrowserLaunchPolicy` — the same object is then handed to `openLane`, whose driver spawns
//   its `argv` verbatim). That replaced a `SandboxRunner.canConfine` assertion over a placeholder
//   policy nothing ever launched with; see `SECURITY-INVARIANTS.md` § I35 for why the browser does
//   not spawn through the PAL at all. Then the LOCAL owner approves the verbatim envelope — lane, the full `navigateOrigins` +
//   `scriptOrigins` lists (never elided/summarised), the action budget, the wall-clock budget —
//   over `computer.envelopeRequest`. Tools are registered on the model only once a session is
//   live; there is no computer-use surface outside one.
// computer.act          — one actuation inside an already-open session. Refuses (never prompts)
//   an action outside the envelope; classifies `observing`/`actuating` STRUCTURALLY from the
//   gateway-observed target (`cu-classify.ts`), never the model's `modelDescription` field (I3
//   transplanted); obtains single-use owner approval over `computer.actionRequest` for every
//   `actuating` verdict; appends one `computer.action` audit row for every outcome, fail-closed,
//   before `performActuation` runs. Hitting `maxActions`/`maxWallClockMs` TERMINATES the session
//   rather than prompting to extend — prompting to extend is how an unbounded sequence launders
//   itself through a bounded one.
// LANE SUPPORT, stated once so a reader does not have to infer it: `browser` and `terminal` each
//   have a gate arm AND a driver under `cu-lanes/`; `screen` has NEITHER — it is a
//   `KNOWN_CU_LANES` member for forward config compatibility only, its `KINDS_BY_LANE` entry is
//   an empty set, and `computer.sessionOpen` rejects it at the transport.
// TWO LANES ship actuation, and their PARAMETER SHAPES DIFFER: `computer.sessionOpen` takes a
//   discriminated union on `lane`. A browser request carries `navigateOrigins`/`scriptOrigins`; a
//   TERMINAL request carries an absolute `cwd` (required, never defaulted — defaulting would grant
//   the GATEWAY's working directory, which is not the caller's) and an optional registry `shellId`
//   (never an argv). `screen` is a `KNOWN_CU_LANES` member with no implementation and is rejected at
//   the transport. The terminal lane's own clause — no byte reaches the shell before the owner
//   approved the COMPLETE line — lives in `cu-terminal-buffer.ts`, deliberately OUTSIDE `cu-lanes/`
//   so `cu-gate.ts` can import it without acquiring a driver capability; see `SECURITY-INVARIANTS.md`
//   § I35 for the buffering rules, the Trojan Source refusals, and why this lane DOES spawn through
//   `SandboxRunner` while the browser lane cannot.
// V57 COLUMN REUSE, worth knowing before reading a `cu_action` row: on the TERMINAL lane
//   `dom_before` is always NULL and `dom_after` carries the command's OUTPUT. The replay body of a
//   terminal action IS its output, so it wants exactly what that column already provides — the
//   `snapshot_max_bytes` cap, the truncation flags, and the retention prune. The `dom_*` names
//   predate the second lane; renaming them is a migration under an append-only, forward-only schema
//   and is not worth one. A terminal row does NOT mean a DOM was snapshotted.
// computer.sessionStatus — a plain read of the durable `cu_session` row(s) (V57); no consent gate
//   applies (it mutates nothing). Backs `nimbus computer sessions` and the CLI's session-watch poll.
// computer.sessionClose — the owner (or a budget/wall-clock/target-loss condition) ends a session.
// computer.approvalRespond — the owner's answer to EITHER prompt kind above; the handler
//   (`ipc/computer-rpc.ts`) tries `envelopeConsent.respond(requestId, approved)` first and falls
//   through to `actionConsent.respond(...)` only on a miss — routed by REQUESTID MATCH, since each
//   broker mints its own `randomUUID()`, so at most one of the two calls can ever match. (The
//   REQUESTING side uses a DIFFERENT mechanism, not this one: `platform/assemble/computer-use-boot.ts`'s
//   `CuGateDeps.requestApproval` switches on the `promptKind` literal discriminant to pick which
//   broker's `requestVerdictFor()` the GATE calls when IT issues a prompt. That was a `"seq" in input`
//   structural probe until 2026-08-31 — sound only because `seq` happened to exist on one shape
//   and not the other, and a `seq` added to the envelope input would have silently routed every
//   session-open prompt to the ACTION broker, whose renderer draws a different prompt entirely.)
//
// The WHOLE `computer` namespace is FORBIDDEN_OVER_LAN (I5) and absent from the Tauri
// `ALLOWED_METHODS` (I7), exactly as `exec` is and for the same reason: `computer.act` is
// RCE-class, and admitting `computer.approvalRespond` over the wire would let a paired peer
// approve actuations on the owner's machine, defeating I35 without ever calling `computer.act`.
//
// **The driver landed 2026-08-31: raw CDP over a WebSocket, no dependency at all**
// (`computer-use/cu-lanes/`). `platform/assemble/computer-use-boot.ts` now supplies the four `CuGateDeps` driver
// seams — `resolveBrowserPath` / `buildLaunchPolicy` / `assertLaunchable` / `openLane` — and is the
// ONLY file that may (static D26(c) confines `openBrowserLane` to it plus the driver's own
// definition). `playwright-core` is not reintroduced in any form: it fails a `bun build --compile`
// gate (a statically-resolved `require` inside its bundled, unused WebDriver-BiDi transport, which
// bun's bundler resolves eagerly).
//
// **Read the confinement claim narrowly.** The browser does NOT spawn through `SandboxRunner`, a
// recorded deviation from the design spec's § 3.5: no PAL runner can carry a CDP control channel
// (macOS `(deny default)` denies `network-bind`; the Windows AppContainer helper forwards no fds
// 3/4; Linux and Windows both need `nimbus-sandbox-helper` for any network-bearing policy, which CI
// does not install). It is confined instead by Chromium's own multi-process sandbox — kept intact,
// and the pre-consent launch assertion over the EXACT spawning argv is what keeps it intact — a
// Nimbus-owned `--user-data-dir`, the § 3.5.1 CDP request policy, and headless +
// `Browser.setDownloadBehavior: deny`. `nimbus computer browser` remains a PASSIVE LISTENER by
// design: it opens a session and answers its two prompt kinds, while `computer.act` is driven from
// inside the gateway by `cu-tools.ts`'s model-callable tools, never over this RPC from the CLI.
// The browser lane's own egress class (`egress/browser-egress.ts`'s `wrapLedgeredBrowserContext`,
// a decorator over the CDP-backed context `openBrowserLane` constructs) is consequently LIVE:
// `THIS_BINARY_COVERAGE.browser` is `"per-run"`, raised from `"none"` in the same commit as that
// caller, appending one row per (destination origin, verdict) BEFORE each request proceeds.

// --- Multimodal I/O (Spine S2; local media understanding, V59 `media_grant` — artifact-scoped remote-model consent) -------------
// media.understand — the ONLY transport into the pass (`multimodal/media-pass.ts`). Owner-invoked,
//   budgeted, resumable, shaped after `nimbus index rebody`. Reads local files and spawns
//   subprocesses (whisper-cli, ffmpeg, ffprobe), so — like `exec.*` and `computer.*` — the WHOLE
//   `media` namespace is FORBIDDEN_OVER_LAN (I5) and absent from the Tauri `ALLOWED_METHODS` (I7).
//   Refuses BEFORE any work when `[multimodal] enabled` is false, OR when the caller's
//   `mediaRpcCtx` is absent (`ctx.options.mediaRpcCtx.enforced.capabilitiesDisabled` lists
//   `multimodal_input` — a real `AI_V2_CAPABILITIES` member, I22): an absent accessor is a
//   REFUSAL, never a silent `false`, which is what made this capability's org-policy lockoff inert
//   through PR 1. `roots`/`enabled`/`capabilityDisabled` are all re-read on every call, so a
//   `[[filesystem.roots]]` edit, a `[multimodal]` edit, or a newly installed org policy applies
//   without a gateway restart.
//
// `multimodal/` shape (PR 1, 2026-09-02; vision arm PR 2, 2026-09-03; remote arm PR 4,
//   2026-09-05): `media-gate.ts` is the one chokepoint every `Understander` implementation goes
//   through — it owns the per-artifact `GpuArbiter` lease + heartbeat (§ 8.1 of the design spec)
//   and the local-vs-remote decision, now invariant I37 (`docs/SECURITY-INVARIANTS.md`, static rule
//   D27): a non-local provider is reachable only through a per-artifact, per-vendor grant in
//   `packages/gateway/src/multimodal/media-grant-store.ts`'s `media_grant` table (V59), never by
//   degrading a local refusal.
//   `multimodal-config.ts`
//   is the whole `[multimodal]` section reader (standalone, mirroring
//   `connectors/openapi-indexer-config.ts` rather than routing through `nimbus-toml.ts`) — its
//   keys are those of `MultimodalConfig`, all DEFAULT OFF or defaulted: `enabled` (bool,
//   default false), `vlm_base_url` (default `http://127.0.0.1:11434`, and REFUSED loudly if
//   non-loopback), `vlm_model` (default `qwen2.5vl:7b` — a tag the USER must have pulled;
//   nothing here downloads a model), `max_frames` (default 8, clamped 1–64), `fetch_budget_bytes`
//   (PR 3; default 2 GiB per run), and `remote_vlm`
//   (PR 4; default NULL — one of `REMOTE_VLM_VENDORS`, and the only way an image can reach a
//   non-local model at all, and then only for an artifact carrying a grant). `stt/`
//   (PR 1) resolves and spawns `whisper-cli`/`ffmpeg` for local transcription. `vlm/` (PR 2) is the
//   new vision seam: `vlm-types.ts`'s `VlmProvider` is DELIBERATELY NOT a widened `LlmProvider` —
//   `LlmGenerateOptions` is `{ task, prompt: string, ... }` with no image field, and widening it
//   would push image bytes through `wrapLedgeredProvider` and every text caller, the same fork
//   `wrapLedgeredMastraModel` hit over `tools`. `ollama-vlm.ts`'s `createOllamaVlm` is the one real
//   provider: `isAvailable()` probes `POST /api/show` for a `capabilities` array containing
//   `"vision"` (a `families`/`clip`/`mllama` fallback covers legacy daemons; neither present is a
//   REFUSAL — `no_local_model` — never a guess), never a name match over `/api/tags`. `frames/`
//   (PR 2) holds `frame-extract.ts` (one `ffmpeg -ss <t> -frames:v 1` spawn per sampled frame, JPEG
//   bytes read off stdout — no scratch file, strengthening PR 1's disk rule rather than amending
//   it) and `av-understander.ts` (the composite `Understander`, always local (§ 19.4): transcript via the PR 1 STT
//   path, then up to `max_frames` captions via the VLM, transcript-only with a stated reason when
//   the VLM or `ffprobe` is unavailable — never a silent thinner row).
//
// Egress: vision's own I29 `model`-class decorator, `egress/vlm-egress.ts`'s `wrapLedgeredVlm`
//   (static D22(g)), shipped in PR 2 AHEAD of any remote `VlmProvider` and, as of PR 4, has one
//   — `multimodal/vlm/remote/remote-vlm-shared.ts`'s `createRemoteVlm`, ONE factory covering
//   Anthropic/OpenAI/Gemini rather than three files, so D27(a)'s constructor confinement stays a
//   single allow-list entry: it may be named only in `build-media-pass-deps.ts` and only inside a
//   `wrapLedgeredVlm(...)` argument list. Locality is never asserted by a caller: the Ollama
//   adapter is local BY DEFAULT (`isLocal` DERIVED from its resolved base URL, I34), a cloud
//   adapter hardcodes `false`, and the wrapper reads that field. A non-local `describe()` appends
//   one `source_type='model'` row BEFORE the request, `payload_summary` carrying the model name
//   and the image's byte COUNT — never the prompt, never the bytes — and an append failure
//   aborts the call.
//   The remote path is NOT reachable through `vlm_base_url`: `loadMultimodalConfig` still REFUSES
//   a non-loopback value LOUDLY at config load (`MultimodalConfigError`, naming the value and the
//   reason) rather than silently substituting the default. It is reachable only through
//   `remote_vlm` naming a configured vendor AND a `media_grant` row for that (artifact, vendor)
//   pair — invariant I37 — so `media-gate.ts`'s `no_remote_grant` refusal is now a live path
//   rather than defense in depth for a provider constructed some other way. Verified end to end
//   against a live Gemini endpoint on 2026-09-06 (one 390,842-byte Drive PNG, exactly one ledger
//   row, chain intact over 65 rows); the Anthropic and OpenAI request bodies remain fixture-only.
//   Transcription stays local-only regardless — no `SttProvider` routing, no decorator, no
//   grant modality that could express it, by construction rather than by check, mirroring
//   `LOCAL_ONLY_SYNC_SERVICES`.

// --- Overnight agent fleets (Spine S2, PR 1 of 2, 2026-09-07; V60, invariant I38, static D28) ---
// fleet.status  — `[fleet]` config + a LIVE `HostActivity` probe. Deliberately touches the store
//   not at all and the scheduler only for its PRESENCE (`running`) — never calling into it — so it
//   answers truthfully when the fleet was never constructed at all
//   (disabled by config, disabled by org policy, or simply no `[[fleet.job]]` blocks). `enabled`
//   and `running` are SEPARATE fields for that reason: enabled-with-no-jobs is a real state.
// fleet.list    — every CONFIGURED job plus its `fleet_job_state` row (`null` when it has never run).
// fleet.briefs  — precomputed briefs, newest first. `limit` defaults to 20 and is capped at 500
//   HERE, at the IPC boundary rather than in the CLI: the CLI is not the trust boundary and a
//   `brief_markdown` body can be tens of KB. Optional filters: `jobId`, `subjectKey`, `agentMethod`
//   (exact, e.g. `agents.decisions`), `nonSweep: true` (`subject_key = job_id`: only rows whose subject
//   is their own job; bound: a sweep subject key that happens to equal its job name would pass) and
//   `withMarkdown: true` (`brief_markdown IS NOT NULL`); `false` means no filter, a non-boolean is
//   -32602. No index or migration — the 500-row cap and retention bound the scan.
// fleet.show    — one brief. Returns `{brief: null}` — never an error — for an id that never
//   existed AND for one that has expired; the two are deliberately indistinguishable, since a
//   distinguishable "it expired" answer is itself a retention disclosure.
// fleet.runNow  — run one job now (`job`), optionally past host admission (`force`). TWO bypasses,
//   two triggers: NAMING the job skips the SCHEDULE (its `interval_seconds` and any failure
//   backoff), `force` skips HOST ADMISSION and nothing else. Neither bypasses `[fleet] enabled`,
//   org policy, agent eligibility or the I38 remote budget.
// fleet.digest  — deterministic markdown + structured JSON of what moved between each job's
//   newest brief in the window and its predecessor (spec: 2026-09-07-fleet-change-digest). Walks
//   the UNION of configured jobs and jobs with a live brief in the window, marking a job no longer
//   in config `[unconfigured]` rather than dropping it. Reads only `fleet_brief`/config — no model
//   call, no new egress class, and outside I38 entirely (it resolves no provider and spends no
//   budget).
//
// The WHOLE `fleet` namespace is FORBIDDEN_OVER_LAN (I5), and only `fleet.briefs` and
// `fleet.show` are on the Tauri `ALLOWED_METHODS` (I7) — a scan test over every `fleet.` entry, so
// a future `fleet.*` verb is off the renderer by default rather than by remembering. `fleet/` shape: `fleet-admission.ts` (the pure probe→verdict
// predicate — blocks on `battery`, does NOT require `ac`, because a desktop/VM/server answers
// `unknown` and an `=== "ac"` predicate would make the feature silently inert on exactly the
// always-on hardware it targets), `fleet-scheduler.ts` (60 s tick, single-flight `inFlight` guard
// over every entry path, per-job interval + 1 h-base exponential backoff capped at 24 h, yields
// mid-run when admission flips), `fleet-invoker.ts` (dispatches through `dispatchAgentsRpc` under
// the gateway-set `fleet` `ClientKind` and awaits the completion NOTIFICATION, not the call — the
// call returns before the brief exists), `fleet-store.ts` (V60), `fleet-synthesis-router.ts`
// (I38's decorator over `SynthesisRouter`, guarding `resolveForSynthesis` AND `generateMarkdown`).
// `EGRESS_BEARING_CLIENT_KINDS.fleet` is `null` — the same `null` as `cli`/`ui`, not an oversight:
// a fleet brief is local SQLite, and a GRANTED remote synthesis is ledgered by the `model` class at
// the provider, where the bytes actually leave.

// --- `nimbus wow` — a guided tour of the real local index (2026-09-21) ---
// tour.plan(params: { steps?: 1..6, root?: string }) -> TourPlan { steps, more, skipped, t0, root? }
//   `root` (2026-12-22, for the VS Code extension's *Show a Tour…*): an absolute folder — on win32 a
//   drive or UNC path, `\\?\` stripped — that narrows `why` (symbols under it, in the most specific
//   configured root that holds it) and `owners` (directories inside it, never the folder itself).
//   The other four steps are not about a folder and ignore it. A folder outside every configured
//   root is refused (-32602, data.code ERR_TOUR_ROOT_NOT_CONFIGURED) rather than answered with two
//   silent skips; the result echoes `root` only when it scoped, so a caller can tell a Gateway that
//   predates the parameter (which ignores it) from one that honoured it. A plain drive path in a
//   step's `command` is printed quoted and unescaped (`"C:\repo\a.ts"`), which sh, PowerShell and
//   cmd all read as the same path; the editor's allowlist hides an unquoted backslash.
//   Six deterministic per-kind selectors (oncall/why/owners/standup/decisions/glossary), each
//   asking "is there something in THIS index worth showing, and with what arguments?" against
//   whichever index the gateway holds — `wow` has no seed path of its own: its own indexed data
//   on a real install, or the synthetic Acme org `nimbus demo` seeds under the global `--demo`
//   flag. `steps` (default 3) is refused, never clamped,
//   outside 1..6 — here AND in the CLI parser. Every returned step's `command` is rendered from
//   the SAME kind + args the step actually runs, so the printed line and the executed step cannot
//   drift; `args` never carries `--demo` (display-only, folded into `command` alone), so a runner
//   can hand them straight to the real agent CLI command. `t0` is the gateway's own clock at plan
//   time — the LEFT edge of the tour's proof window (see `locality.report` below). A kind with
//   nothing to show moves to `skipped` with its reason; an offerable kind beyond `steps` moves to
//   `more`, never dropped.
// locality.report(params: {}) -> LocalityReport { listeners, inventory, db: { path, bytes }, t1 }
//   `nimbus wow`'s closing honesty panel. `listeners` is `locality/listener-registry.ts`'s
//   `live()` — every registered probe called FRESH on this call, so a listener that closed
//   THROUGH ITS OWN STOP PATH a moment ago is never reported as still open. That qualifier
//   matters: only the Windows named-pipe `ipc` probe reads real socket state
//   (`netServer.listening`); every other probe — the POSIX `ipc` socket included — is
//   registration bookkeeping (a fixed object, or a field cleared only by `stop()`), so a fault
//   that closes a socket WITHOUT going through `stop()` is invisible to `live()` on all of them.
//   `inventory` is per-service item counts, sorted by
//   count then service name. `db.bytes` sums the main SQLite file plus `-wal`/`-shm` (WAL mode
//   keeps live pages in `-wal`, so summing only the main file would under-report a busy database).
//   `t1` is the gateway's own clock at report time — the RIGHT edge of the tour's proof window;
//   the CLI passes `{since: plan.t0, until: locality.t1}` to `egress.proveWindow` verbatim, so the
//   printed line covers that GATEWAY-WIDE time window, not attribution to the tour's own commands.
//
// Both methods are CLI-only: the `tour` and `locality` namespaces are FORBIDDEN_OVER_LAN (I5) and
// neither is in the Tauri `ALLOWED_METHODS` (I7).
//
// Placement: the six selectors live under `agents/_lib/tour-*.ts`, not `agents/wow.ts` — static
// rule D22(d) forbids any file outside `ipc/agents-rpc.ts` from importing an `agents/<name>.ts`
// emitter OR sibling query module (its regex also matches `agents/standup-queries.ts` /
// `agents/oncall-queries.ts` — since moved to `agents/_lib/oncall-queries.ts`), and a selector needs exactly those query modules to ask its
// question against the real index. `agents/_lib/` is the same precedent-established exception
// `demo-symbol.ts` already used.
// `locality/` (`listener-registry.ts` + `locality-report.ts`) is its own top-level directory
// rather than living under `ipc/`: the registry is a plain, IPC-agnostic module every real listen
// site imports directly — `ipc/lan-server.ts`, `ipc/http-server.ts`, `ipc/metrics-server.ts`,
// `ipc/server/socket-listeners.ts`, `auth/pkce.ts`, plus `federation/mdns-discovery-provider.ts`
// registering by hand — so it cannot itself sit inside `ipc/` without an import cycle. Static rule
// **D31** requires every non-test gateway file that opens a listening socket via
// `Bun.serve`/`Bun.listen`/`net.createServer` to name a `registerListener(` call; a
// library-opened socket (mDNS's UDP 5353 bind inside `bonjour-service`) is invisible to that text
// scan and registers by hand instead, proven only by its own test — and so is a socket opened by
// a gateway-SPAWNED CHILD PROCESS, such as Chromium's CDP debugging port during a live
// `nimbus computer` browser session (`computer-use/cu-lanes/browser-launch.ts`'s
// `--remote-debugging-port=0`), which is why the locality panel's own heading is scoped to
// "Listeners the gateway has open right now:" rather than an unqualified claim. See "Active
// invariants summary" in security-model.md for D31 alongside D30.
```
