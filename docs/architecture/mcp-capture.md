# Spine S3 Subsystems — Open Surface

Part of [Nimbus Architecture](../architecture.md).

S3 opens the Gateway to other agents and to third-party code. It closed on 2026-11-04 (opened 2026-10-11), when
the last of the seven Phase 9.5 projects shipped ([`roadmap.md` § Phase 9.5](../roadmap/phase-09.5-marketplace-registry.md#phase-95--marketplace-registry));
its record is [`roadmap.md` § Spine S3](../roadmap/s3-open-surface.md#spine-s3). The list below names the subsystems this document
describes, each recorded in [`CHANGELOG.md`](../CHANGELOG.md):

- **The extension runtime, 4 of 4** (2026-10-11 → 2026-10-17): the install gate, run grants, the
  sandboxed runtime and `--model` access ([§ Extension run grants](./extension-runtime.md#extension-run-grants),
  [§ Extension runtime](./extension-runtime.md#extension-runtime), [§ Extension sync](./extension-runtime.md#extension-sync)).
- **The MCP capture sink, 3 of 3** (2026-10-12 → 2026-10-15; [§ MCP capture sink](#mcp-capture-sink)).
- **The registry**: the client (2026-10-18), publishing (2026-10-23) and the Readwise unbundling pilot
  ([§ Extension registry client](./extension-registry.md#extension-registry-client), [§ Connector migration](./connectors.md#connector-migration)).
- **The trust layer, PRs 1–5** (2026-10-26 → 2026-10-27; [§ Trust layer](./extension-registry.md#trust-layer)): statements are
  stored, the feed is fetched, revoked or taken-down code is refused (I48), publishers can
  rotate keys, a registry carries their rotations and revocations, the verified-publisher badge is shown, registry
  maintainers can block, users can report, Nimbus can run its trust feed, and a registry can vouch for a
  version's build provenance.
- **Role packs, 5 of 5** (2026-10-22 → 2026-10-26). They are config layers rather than an S3 subsystem of
  their own, so they are described where they act: [§ Layered config](./gateway-process.md#layered-config),
  [§ Source kinds](./built-in-agents.md#source-kinds-decisions-and-glossary-inputs) and the desktop notes in
  [§ Tauri Desktop — UI behaviour notes](./desktop.md#tauri-desktop--ui-behaviour-notes).

## MCP capture sink

**Complete, three PRs:** PR 1 (2026-10-12; invariant `I28`, static `D32(a)–(c)`, schema `V67`) — notes; PR 2 (2026-10-14, `V68`, `D32(d)`) — proposed decisions, terms and links; PR 3 (2026-10-15, `V69`, `D32(e)–(g)`) — proposed connector actions; each has its own subsection below. Before PR 1 the MCP
server was read-only. This first part describes the door all of them share, as PR 1 built it for the first kind: a note,
through the `capture_note` tool. Everything about the design follows from one fact: the writer is
an untrusted agent, so the human reviews and revokes afterwards instead of approving each write.

**One door.** Content from an MCP client enters Nimbus only through `mcp-sink/capture-gate.ts`'s
`submitCapture()`, reached from the IPC method `capture.submit` (`ipc/capture-rpc.ts`). The gate runs
a fixed order and refuses at the first failing step:

1. **Capability.** `[mcp_sink] enabled` (default off) AND the live org policy
   (`EnforcedPolicy.capabilitiesDisabled`, name `mcp_capture`, the eighth `AI_V2_CAPABILITIES`
   entry). An absent policy accessor refuses (fail-closed). Config is read at Gateway start; policy
   is read per call.
2. **Client kind.** Only a connection that declared `kind: "mcp"` may submit. A CLI/UI/ChatOps/HTTP
   caller is refused; the kind is derived from the connection, never a parameter.
3. **Attempt limit.** One gateway-wide, in-memory limit of `4 x max_per_hour`, applied BEFORE any
   validation so a flood of malformed calls costs nothing but a counter. It resets on restart.
4. **Kind allowed** by `[mcp_sink] kinds`.
5. **Whitelist rebuild** (`capture-validate.ts`). The payload is reconstructed from named fields,
   never spread: title truncates at 200, body at `BODY_MAX_PROSE` (16,384) and an empty body refuses,
   at most 10 tags of at most 50 characters, at most 10 `relatesTo` ids, client label truncated at
   100, rebuilt payload refused above 64 KiB.
6. **Referenced items exist.** Every `relatesTo` id must resolve to a live item; a revoked note's
   former id does not (`ERR_CAPTURE_UNKNOWN_ITEM`).
7. **Durable hourly cap**, read from the `capture` table, so a restart cannot reset it.
8. **One transaction** writes the `capture` row, the `nimbus:capture` item and the `capture.submit`
   audit row; an audit failure rolls all of it back. A successful submit records
   `hitl_status = 'not_required'` (no consent gate ran); a refusal at steps 4 to 7 records `rejected`.

**The table.** `capture` (V67, `index/capture-v67-sql.ts`; rebuilt at V69 to admit kind `action`, the states `executing`/`executed`/`failed`/`expired` and three columns — see the act-door subsection): `id`, `kind`
(`note|decision|term|link`, plus `action` since V69), `state` (`live|proposed|accepted|rejected|revoked` at V67, CHECK-constrained
per kind), `item_id`, `payload_json`, `payload_bytes`, `client_label`, `session_id`, `native_ref`,
`created_at`, `decided_at`. Revoking a row sets `state = 'revoked'` and `decided_at`, clears `payload_json` and `item_id`, and
leaves every other column unchanged; the CHECK enforces only the `payload_json` half. Only
`mcp-sink/capture-store.ts` names the table (static D32(a)). Since V99 (Phase 28 AD7a) the row also holds
`label_source` (`declared` or `kit`): whether `client_label` is the MCP client's declared name or the
`--agent <name>` value of the server entry (`nimbus mcp-server --stdio --agent <name>`; the CLI sends
`labelSource: "kit"` on `capture.submit`, and `sanitizeLabelSource` accepts exactly that beside a label). It is a
display field: the approval prompt, `approvals.list`/`approvals.get`, the accept audit row and the proof by proposer
show it, and no step of the gate, the act door or the executor reads it.

**The MCP server's protocol layer (Phase 28 AD6b; CLI only).** `packages/cli/src/mcp/adapter.ts` builds the server
with `createMcpServer` and `serveStdio` from `@nimbus-dev/sdk/mcp-server`, not from `@modelcontextprotocol/sdk`.
One process serves a client of MCP revision `2026-07-28` (stateless: version, capabilities and client name in
every request's `_meta`) and a client that opens with `initialize`; a connection's first request decides its era.
Three things the adapter now does itself, in `toolFor`: it converts each tool's zod shape to draft-07 JSON Schema
(`toInputSchema`; `adapter-eras.test.ts` holds every one equal to a recorded upstream 1.32.0 listing), it checks
the arguments against that shape before `run` (the layer sends a schema and enforces nothing), and it reads the
client's declared name from the call's context, which is per request in the modern era. `tools/list` carries
`ttlMs: 0` for a modern client. No tool returns `inputRequired`: approval is at the owner's terminal, never through
the agent's client. `session.declareKind` is unchanged (it is the gateway connection's, not the MCP client's).
`@modelcontextprotocol/sdk` remains a devDependency: the scaffold templates pin it, and the adapter tests drive
the server with its client as an implementation that is not ours.

**Agent kits (Phase 28 AD7b; CLI only).** `packages/cli/src/agent-kits/` connects a coding agent to that
server. Each kit (`kits/{claude-code,codex,cursor,vscode}.ts`) is a PURE function from a `KitEnv` (home, working
directory, how this machine starts `nimbus`, a file reader, a path-kind reader) to a `KitPlan`: the files it would
write (`before`, `after`, and whether something of the kit's is already `present`), any step the owner runs by
hand, and how far the agent's harness can hold the steering (`hook`, `rules`, `guidance only`, `none`).
`plan-files.ts` is the edit engine and knows two edits only: an owned block between marker lines that carry a
SHA-256 of the body (hashed with CRLF read as LF), and owned keys in a strict JSON file (a file that does not parse
is refused, and an edit that changes nothing returns the original bytes). `apply.ts` is the ONLY module that
writes: it repeats the plan's link check (the file and every directory up to the scope's root, not followed),
re-reads each file, refuses one that changed since the plan, copies it to `<file>.nimbus-bak-<UTC time>`,
writes a temporary file and renames it over the target (five tries on `EPERM`/`EBUSY`/`EACCES`, then the temporary
file is removed and the target left as it was). `removal.ts` plans `nimbus agent uninstall` over the same files install would plan (the same link checks and scope rules) and removes only what a kit wrote: a block whose body still matches its hash (an edited block is refused, never deleted), the kit's own JSON keys (a foreign `nimbus` server entry is left), and a Nimbus-named file (`nimbus.rules`, `nimbus.mdc`) that holds nothing else afterwards is deleted through `apply.ts` (`FileEdit.remove`, after its backup). `status.ts` re-runs the plan and compares; it never writes.
`steer-table.ts` holds the seven steered commands and the owner commands, and `hook.ts` is the Claude Code
`PreToolUse` hook (pure, imports only the steer table, fails open). The gateway is not involved: install and the
hook work while it is stopped, and `scripts/agent-kits/steer-table.test.ts` holds every steered action type to a
model-offerable connector write row. *Decisions:* the table lives in the CLI, not the gateway (the spec said
gateway), for that reason; Nimbus starts no vendor CLI (a `.cmd` shim needs a shell, and a vendor CLI writes a file
Nimbus cannot diff or back up first); the VS Code kit's project scope writes `.vscode/mcp.json`, not the workspace
`.mcp.json` the Claude Code kit owns, so two kits never share one key. *Rejected:* a Cursor hook (its input shape
is unverified, and a hook that misreads input blocks every command or none) and a hook that fails closed.

**Items.** A note is an ordinary indexed item of type `nimbus:capture`, labelled agent-authored
(`agentAuthored` appears in MCP read results beside the item `id`, so a client can cite it back as
`relatesTo`). Capture items are excluded from decision and glossary extraction, and their text is
embedded by the LOCAL embedder only (`LOCAL_ONLY_PROSE_TYPES`), so a note never reaches a remote
embedding vendor. Text that later reaches a model is delimited by the I11 envelope, not sanitised.

**Owner side.** `captures.list` / `captures.get` / `captures.revoke` are owner
methods: they refuse the `mcp` kind, and the MCP adapter registers no tool that reaches them. Revoke
deletes the item and its embeddings, clears the payload, and records `capture.revoke` with
`hitl_status = 'not_required'` (I4 forbids an `approved` row a gate did not earn). It is idempotent:
a racing second revoke succeeds and writes no second audit row. `nimbus captures list|show|revoke`
and the `nimbus doctor` capture-sink lines drive them. The whole `capture` and `captures`
namespaces are LAN-forbidden (the LAN check is a denylist, so the namespaces are added to it), and
none has an HTTP route. Only `captures.list` and `captures.get` are on the Tauri allowlist (since
2026-10-16, 107 → 109), for the read-only desktop Captures page; every other `captures.*` verb and
the whole `capture.*` namespace stay off it. The page's `ui` connection is an owner kind, so it is
served like the CLI.

**MCP side.** `packages/cli/src/mcp/capture-tools.ts` registers each capture tool (`capture_note`,
`propose_decision`, `propose_term`, `propose_link`, `propose_action`) only if `capture.status` reports the sink enabled for its kind; `describe_actions` (`capture.describe`, read-only, AD3a-2b) follows `actionEnabled` as `propose_action` does; `capture_status` is offered whenever any kind is enabled. The decision is made once, when the MCP
server process spawns; a gateway that is down at that moment, or a failed `session.declareKind`,
yields no capture tool rather than a guessed one.

**IPC methods.**

| Method | Caller | Purpose |
| --- | --- | --- |
| `capture.status` | any local client | enabled flag, allowed kinds, pending count, limits, refusal counters since start |
| `capture.submit` | `mcp` kind only | the gate above |
| `captures.list` | owner; renderer-exposed | filter by state and kind; newest first, or oldest first with `order: "asc"` |
| `captures.get` | owner; renderer-exposed | one capture in full |
| `captures.revoke` | owner | delete item and embeddings, clear payload; for an accepted capture, also the native row it still owns |
| `captures.accept` | owner | write a proposal's native row (decision, term or link) |
| `captures.reject` | owner | discard a proposal; needs no capability |
| `captures.purge` | owner | delete a finished action row (`executed`/`failed`/`rejected`/`expired`) and its stored input; needs no capability; the action is not undone |
| `capture.state` | `mcp` kind only | kind, state, `expiresAt`, `outcomeRef`, `errorCode` for ONE capture id the asking connection submitted (any other id is `ERR_CAPTURE_NOT_FOUND`, as an absent one) |
| `capture.describe` | `mcp` kind only | which action types the agent door accepts now: no `actionTypes` returns each type's state, wave, typed-confirmation flag and bound flag with no connector listing; 1 to 10 named types (at most 128 characters each, at most 3 services) return, for each approved type that passes the submit path's own definition check in the same call, the model door's description and input schema (the gateway's bound fields removed). An unapproved type returns `not_proposable`, a user-registered (`mcp_*`) type described only when the owner approved that tool for agents by name (since AD5a; otherwise `legacy` or `not_proposable`), and a type that cannot be proposed now `not_proposable` with one fixed text that names no cause; a check that throws is that type's `unavailable` with a fixed text; params are validated before the limiter; the reply is capped at 256 KiB, has its own rate limit and carries no hash, date, owner-side reason or server address (Phase 28 AD3a-2b) |
| `capture.mine` | `mcp` kind only | the asking connection's own captures, newest first, at most 50: id, kind, state, times, `outcomeRef`, `errorCode`; never a payload (Phase 28 AD2) |
| `approvals.list` / `approvals.get` | `cli` or `ui` connection | the owner's queue of waiting action proposals (escaped, oldest first) and one proposal's verbatim input (Phase 28 AD2; the renderer may call both) |
| `approvals.approve` | `cli` or `ui` connection | approve one proposal in one step through `acceptCapture`: the executor's prompt reaches this connection, `human` answers only (Phase 28 AD2); in the desktop app only the shell sends it, never the renderer |
| `approvals.decline` | `cli` or `ui` connection | reject a waiting action proposal |
| `approvals.changed` (notification) | sent to every `cli`, `ui` and `editor` connection (`APPROVAL_READ_BY_KIND`), never broadcast | `{ pending, nextExpiresAt }` — how many action proposals wait and when the earliest lapses (`null` when none), after an action is queued, declined, or claimed by an approval (before its act runs). A count and a timestamp only; `approvals.list` stays the source of truth, and nothing is sent when a proposal merely lapses, so a reader re-reads at `nextExpiresAt` (`platform/assemble/approvals-changed-wiring.ts`, `mcp-sink/capture-queue-changed.ts`; 2026-12-22) |

**Config.** `[mcp_sink]`: `enabled` (false), `kinds`, `max_per_hour` (30, 1..1000),
`max_pending` (100, 1..10000); PR 3 added `action_ttl_hours` and `action_max_pending` (see the act door); `approve_in` (`"anywhere"`, or `"desktop"`: only a `ui` connection approves an action, checked in `acceptAction` before anything can start a connector; `"desktop"` in any layer wins). Out-of-range values and unknown kinds refuse at load, naming the key
and value; nothing is clamped.

**Static D32** has seven clauses; the first three arrived with PR 1, (d) with PR 2 and (e)–(g) with PR 3 (each described below): (a) the `capture` table identifier only in `capture-store.ts` and
the V67 SQL module; (b) `submitCapture`/`acceptCapture`/`rejectCapture`/`revokeCapture` named only in
`ipc/capture-rpc.ts`, `ipc/approvals-rpc.ts` (Phase 28 AD2), `capture-gate.ts` and `capture-gate/owner-verbs.ts` (the revoke and purge definitions); (c) `capture-gate.ts` value-imported (or re-exported, or
dynamically imported) by no gateway module except those two RPC modules.

**Not shipped, and recorded as such.** The desktop has a Captures page (2026-10-16) but it is read-only: it lists and shows captures, and accepting, rejecting, revoking and purging happen only in a terminal (an action proposal is approved with `nimbus approvals <id>` or on the Approvals page). Opening it runs the same action-expiry sweep `captures.list` always runs, so an overdue proposed action can turn `expired` (with its `capture.action.expire` audit row) just as it does under `nimbus captures list`. Batch accept (`nimbus captures accept --all`, 2026-10-16) is a CLI loop over `captures.list` and `captures.accept` with no gateway method of its own; it takes decisions, terms and links only, never an action. `data.delete --service nimbus` removes
capture items but does not clear `capture` rows. The attempt limit is in-memory. A live note is searchable
unreviewed, by design.

### Proposals (PR 2 of 3, 2026-10-14)

Schema `V68`, static `D32(d)`, no new invariant number (it extends `I28`). An MCP client can now PROPOSE a
decision, a glossary term or a link between two items, through `propose_decision`, `propose_term` and
`propose_link`. The same `submitCapture()` door admits them in the same fixed order. The differences are the
payload caps (decision: statement 500, rationale 4,096, 10 alternatives, 10 evidence ids; term: at most 100
characters, definition 2,048, 10 synonyms; link: relation one of `relates_to|fixes|caused_by|supersedes|documents`,
note 500) and two extra checks: the pending queue is bounded by `max_pending`, and a link's two item ids must resolve.
A proposal lands in state `proposed`, creates NO `nimbus:capture` item and writes NO native row: it is inert,
invisible to search, briefs and the graph, until the owner runs `nimbus captures accept <id>`.

**Accept** (`acceptCapture`, owner only, refuses the `mcp` kind) checks the capability, re-validates, then writes
the native row in ONE transaction through `mcp-sink/capture-native.ts`'s `writeCaptureNative`: a
`decision_record` with `extraction_source = 'agent'`, a `glossary_term` with `definition_source = 'agent'`, or a
graph edge of one of five new `captured_*` relation types. The row carries `capture_id`, the capture that
currently OWNS it. The same transaction writes the local-embedder-only `nimbus:capture` item, so search finds
the capture, and audits `capture.accept` as `hitl_status = 'not_required'` with `outcome: "accepted"`: the
owner's own CLI command is not a consent gate, and I4 admits `approved` only where one decided. Refusals are
`ERR_CAPTURE_SUPERSEDED` (the owner defines that term in `nimbus.toml`, a `manual` row, and that entry wins) and `ERR_CAPTURE_LINK_UNRESOLVED` (an
endpoint item has gone). A `vetoed` term is NOT a refusal: the veto is the local model's "not a domain term" classification, never the owner's, so the owner's explicit accept takes the row over. **Reject** (`rejectCapture`) needs NO capability, so the owner can drain the queue
under a policy lock; it flips the capture to its rejected state and appends a `capture.reject` audit row, creating no native row and no indexed item, and audits `rejected`. **Revoke** now also works on accepted captures and
deletes only what the capture still owns (`revokeCaptureNative`): a row a manual edit or a later capture took
over, or one already gone, is left alone. `nimbus captures show` prints that native status (owned, superseded
or absent).

**An accepted term is never PROJECTED.** `nimbus:glossary_term` is in `PROSE_HEAVY_TYPES`, so projecting agent
text would send it to a remote embedder whenever an OpenAI key is set. Search finds the term through its
local-only capture item instead, and accepting over an llm/snippet row that WAS projected unprojects that item
in the same transaction. Accepted decisions and terms render with the I31-anchored disclosure "captured via MCP,
accepted by the owner" (`agents/_lib/brief-disclosures/provenance.ts`).

**Rebuilds keep agent rows.** `decisions --rebuild` and `glossary --rebuild` delete every pass-written row but
keep `'agent'` rows, since no pass can re-derive an owner-accepted one (revoke is how they go). Every glossary
pass (reconcile demotion, `markConsolidated`/`markVetoed`, the mined `display_term` overwrite) leaves an
`'agent'` row alone, and `upsertManualTerm` taking over an agent row clears `capture_id`, so revoking the
capture later cannot delete the owner's manual term. The graph populator's per-entity edge clearing spares
`captured_*` edges, so they survive re-sync.

**V68** rebuilds `decision_record` and `glossary_term` to widen their provenance CHECKs to admit `'agent'` and
adds the nullable `capture_id`. `decision_record` is an FK parent, so its evidence rows are held aside and
restored; the step verifies by COUNT (restored rows equal the held rows whose decision still exists) rather
than by `PRAGMA foreign_key_check`, so an orphan that pre-dates V68 is dropped instead of failing every boot.

**Static D32(d)** (`agent-provenance-writers`) confines the four agent-row writers (`insertAgentDecision`,
`deleteAgentDecision`, `upsertAgentTerm`, `deleteAgentTerm`) to their definitions and `capture-native.ts`, and
`writeCaptureNative`/`revokeCaptureNative` to `capture-native.ts`, `capture-gate.ts` and `capture-gate/owner-verbs.ts`. It confines writer
FUNCTIONS rather than a SQL `'agent'` literal, because a literal scan cannot tell `SET definition_source =
'agent'` from a guard such as `NOT IN ('manual','agent')`. Bound: a hand-written SQL write evades it, so
capability confinement is the real defense.

New IPC methods: `captures.accept` and `captures.reject` (owner; LAN-forbidden by namespace; not on the Tauri
allowlist; no HTTP route). `captures.list` takes an optional `limit`.

### The act door (PR 3 of 3, 2026-10-15)

Schema `V69`, static `D32(e)–(g)`, org-policy name `mcp_action` (the NINTH `[policy.capabilities.ai_v2]` lockoff),
no new invariant number (it extends `I28`). An MCP client can PROPOSE a connector action through `propose_action`
and poll its outcome through `capture_status`. The agent never causes anything to be sent: the proposal waits, inert,
until the owner approves it with `nimbus approvals <id>` (since Phase 28 AD2; `nimbus captures accept <id>` on an action is a CLI alias of it) or on the desktop's Approvals page (the only way with `[mcp_sink] approve_in = "desktop"`, which refuses both commands) AND answers the executor's own HITL prompt.

```text
MCP client --stdio--> nimbus mcp-server (packages/cli/src/mcp/capture-tools.ts)
                        propose_action --IPC capture.submit--> capture-gate.submitCapture()  (I28 submit order)
                        capture_status --IPC capture.state---> capture-gate.captureStateFor()

owner CLI (refused with approve_in = "desktop"; the desktop shell's approve_proposal then sends the same method):
           nimbus approvals <id>  --IPC approvals.approve (batch timeout; consent choice "human";
           a TTY is required by a CLI-side guard BEFORE any RPC, not by the gateway: a raw local-owner
           socket client can still use captures.accept and answer its own consent prompt, within the
           local-owner trust model). `nimbus captures accept <id>` on an action calls the same method.
   v
ipc/approvals-rpc.ts: a connection that declared cli or ui only; consent = the owner's own channel, wrapped by humanOnlyConsent inside buildActDeps (the
           option that also sets ActDeps.humanOnly); then the gate's acceptCapture (the function captures.accept also uses)
   v
ipc/capture-rpc.ts buildActDeps builds ActDeps.execute(actionType, input, provenance):
     toolId  = the write row's tool for that type                   (connector-writes/agent-door.ts agentDoorRow; every row, Wave 4 and bound included)
     consent = vetoingConsent(...) for an `approved` basis: the definition is re-checked after the owner answers (I58)
     consent = the APPROVING client's channel (approvals.approve: human answers only)
     buildAgentWriteExecutor(...)  (engine/run-ask.ts: no delegate, the before-state runner)
        .execute({ type, origin: "agent", proposer, payload: { mcpToolId: toolId, input } })
   v
capture-gate.acceptCapture() -- kind "action" --> capture-act.acceptAction()  (async, fixed order)
```

**Accept order** (`mcp-sink/capture-act.ts`, read top to bottom): capability including live `mcp_action`
(fail-closed; absent `ActDeps` also refuses) → owner kind → `proposed` and not expired → the agent door's verdict re-derived (a suspended tool is `ERR_AGENT_TOOL_SUSPENDED`), the connector re-checked as configured, the destination refusal for the approval-time basis re-run, an `approved` basis approved only by a human-only caller, and its listed definition re-checked (each a named step; a refusal leaves the row `proposed`) → ONE compare-and-set
claim to `executing` (the CAS carries the expiry predicate, closing the window across the configured-ness await) →
the action rebuilt from the row read once, never re-read → executor (I2, I29, I22, I42 unchanged) → ONE terminal
state, `executed`, `rejected` (the owner declined the HITL prompt) or `failed` with an `ERR_ACTION_*` code
(`TIMEOUT`, `TOOL_NOT_FOUND`, `DISPATCH`, `INTERRUPTED`). Nothing retries. A crash between dispatch and the finalize
transaction leaves `executing`; the boot reconcile marks it `failed` with `ERR_ACTION_INTERRUPTED`, never back to
`proposed`. A lazily-expired action refuses with `ERR_CAPTURE_STATE`, a due-but-unswept one with `ERR_CAPTURE_EXPIRED`.
The configured-ness check reuses `isConnectorConfigured`, which treats a multi-key service as configured once ANY key
is set, so an accept can pass it and still fail at dispatch (`ERR_ACTION_DISPATCH`).

**The owner's approval path (Phase 28 AD2).** `nimbus approvals` lists the waiting action proposals (`approvals.list`: id, the agent's declared label marked UNVERIFIED, type, wave, whether a typed confirmation applies, age, expiry and a one-line summary, each string escaped once by the gateway with the label escaping of the approval prompt). `nimbus approvals show <id>` prints what the agent sent (`approvals.get`: the verbatim input, invisible characters shown as escapes), and `nimbus approvals <id>` approves in ONE owner action (`approvals.approve`); with `[mcp_sink] approve_in = "desktop"` it is refused and names the desktop's Approvals page instead, while declining still works. The handler runs in order, each step a named function in `ipc/approvals-rpc.ts`: the connection declared `cli` or `ui` (`APPROVER_BY_KIND`); the row is an action the owner may read; the act door's deps are built around THIS connection's consent channel wrapped by `humanOnlyConsent`; the gate's `acceptCapture` runs (capability, owner role, state, expiry, classification, configured-ness, destination, compare-and-set claim, then the executor); the reply is shaped. So the executor's own prompt, the target's current state and, for a Wave 4 write, the typed confirmation reach the approving terminal, and an answer whose `answerSource` is not `human` (`--yes`, a script, an old client) becomes a decline before the executor records it. A refusal inside the executor finalizes the row `rejected`; its reason goes to the owner's reply only, and the row stores only a fixed code when the refusal has one (since V97), so the agent can tell such a refusal from a decline. `approvals.decline` rejects a waiting proposal and needs no capability, so a disabled sink can still be drained. The methods are in the LAN denylist and have no HTTP route. The desktop's Approvals page may call `list`, `get` and `decline`; `approvals.approve` is not renderer-callable: the shell's `approve_proposal` sends it, after showing the whole action in the operating system's own dialogs (I7). A queued proposal raises a count-only toast ("N agent proposals waiting": a number and fixed text). `--decline-all-from <label>` is a CLI loop over list and decline. Wave 4 typed confirmation is proved on a synthetic row, because no Wave 4 type is proposable before AD3a.

**Why a gateway-owned routing table (the reason `PROPOSABLE_WRITE_TOOLS` exists).** The first draft built
`{type, payload:{input}}` and assumed the dispatcher would find the tool from `action.type`. It would not:
`connectors/registry.ts` resolves `mcpToolId ?? action.type` through `resolveServerTool`, which tries the bare id and
`<server>_<id>`. A first-party write is listed by the mesh with an UNDERSCORED tool name (`slack_slack_message_post`),
so `slack.message.post` matches neither and every first-party accept would have ended `ERR_ACTION_TOOL_NOT_FOUND`.
No actionType-to-toolId map existed for these writes. Until AD3b `connectors/proposable-actions.ts` held two tables, a classification of every HITL type and a routing table; AD3b deleted both. The routing is now the write row itself: `agentDoorRow(actionType)` (`connectors/connector-writes/agent-door.ts`) returns the row for a type (the one pair that shares a type, the two Slack posts, is resolved by `AGENT_DOOR_TYPE_TIEBREAK` to the channel row), and `capture-rpc.ts` places the row's bare `toolId` in the payload. The agent never supplies it (submit refuses the key) and `mcp-sink/` never names it (D32(g)). The row table is itself generated from and tested against the INSTALLED `@nimbus-dev/connectors` (`manifest.generated.ts`, `connector-writes/rows.test.ts`). A user-MCP action (`mcp_<id>.<tool>`, proposable only for a tool the owner approved for agents by name while `user_mcp_model_access` allows it) carries
`mcpToolId = userMcpToolKeyForActionType(type)` (`<serviceId>_<tool>`), derived by the gateway from the type; by-type
dispatch without it is refused `ERR_USER_MCP_ACTION_MISMATCH` (the I42 pairing, pinned by
`test/integration/mcp-sink/capture-action-routing.test.ts`).

**What an outside agent reaches (Phase 28 AD3b, 2026-11-16).** Since AD3b there is no classification table: what an outside agent may propose is the agent door's verdict (`connectors/connector-writes/agent-door-runtime.ts`, invariant I58), a function of the write table and the owner's per-door list. A type is proposable when a write row routes to it and the owner enabled its service to the row's wave and approved its tool for agents by name (`nimbus connector writes enable <service> --door agent --approve <tool>`) while the listed definition still hashes to the approved value. Every model-offerable write row is reachable except the Slack DM row and the four security triage writes (`AGENT_DOOR_NEVER_OFFERED_REASONS`), which an agent is never offered; Wave 4 and bound rows are included. The rows in `MODEL_NEVER_OFFERED_REASONS` (the mail sends and the Bitbucket merge among them) are never offered. The HITL types that name no write row (gateway-internal decisions such as `extension.run`, `registry.add`, `extension.migrate`, `pack.install`, `extension.eval`, `connector.writes.enable`, the two `standing.rule.*` types, the generic `email.*` and `calendar.event.create`), and the door answers `unknown` for them. The denial classes an agent can read at submit are the fixed `agent_*` strings (`agent_not_enabled`, `agent_wave`, `agent_not_approved`, `agent_policy`, `agent_no_scope`, `agent_never_offered`, `agent_unroutable`, `agent_not_offerable`) and, for a user MCP tool, `user_mcp_not_registered`. The door's refusal is the model door's `modelWriteRefusal` (`connectors/connector-writes/model-write-refusals.ts`): the messaging check (ChatOps, broadcast, quick action, scoped label, remote content, the null optional-field and calendar checks), the commit, IaC, Kubernetes and deploy rules, then the KB target; a Linear `assigneeId` and a page update under the KB are the executor's before-state guards. The act door's own `actDoorRefusal` and its two act-door-only rules were deleted in AD3b. **Mesh-only servers.** `obsidian` is spawned by
`lazy-mesh/connector-spawns/obsidian.ts` but is not a catalog connector, and stays outside the org-policy connector allowlist
(I22), which attributes keys with `serviceIdForToolKey`. The dispatcher's bare-id step (`resolveServerTool`) uses the
wider `meshServerForToolKey` — that rule plus `MESH_ONLY_SERVER_IDS` — so `obsidian.note.append` routes to
`obsidian_obsidian_append_to_daily_note` without moving any policy path; a test proves no mesh-only id is
prefix-related to a catalog id, so the two rules agree wherever the narrower one answers. The act door counts obsidian
as configured only when `[[filesystem.roots]]` existed at boot (the condition its server spawns under), not by the
Vault manifest, which has no obsidian keys and would answer yes vacuously
(`connectors/proposable-service-configured.ts`).

**What the owner sees.** The consent prompt shows the verbatim stored input with its provenance (client label,
created/expiry times, the agent's summary marked unverified). Agent-written strings render with invisible and format
characters ESCAPED visibly rather than stripped (the input is sent verbatim and cannot be altered): C0 controls except
LF, DEL and C1, soft hyphen, the Arabic letter mark, ZWSP through RLM, U+2028 through U+202E, U+2060 through U+206F, the
BOM, the interlinear annotation characters, the combining grapheme joiner, Hangul fillers, Khmer inherent vowels,
variation selectors and the TAG characters; `"` and `\` in the one-line client label and summary are escaped so a label
cannot close its quotes and fake the text after it. Bound: homoglyphs are not caught. The same table (`mcp-sink/invisible-text.ts`) is STRIPPED at
write time from stored note, decision, term and link text, and an action type is structure: anything outside
`[A-Za-z0-9_.-]` is refused at submit, a user-MCP tool segment outside `[A-Za-z0-9_-]{1,64}` classifies `unknown`, and
the prompt's Type line is escaped as well. `nimbus approvals <id>` (and `nimbus captures accept` on an action, its
alias) requires a TTY (the prompt needs a human) and refuses otherwise, before any RPC; the alias also refuses when
`captures.get` names no kind. That is a CLI-side guard, not a gateway one: a raw local-owner socket client can
accept and answer its own consent prompt, which is within the local-owner trust model.

**Retention.** Every finished action row (`rejected`, `expired`, `executed` or `failed`) is pruned 90 days after its
decision (`FINISHED_RETENTION_MS`), at boot and on each reject, together with rejected proposals; a `proposed` or
`executing` row never is. `revoke` still refuses actions (V69 ties a NULL payload to the `revoked` state, which an
action does not have), so the owner's earlier deletion path is `captures.purge` (2026-10-16): it deletes ONE finished
action row in a transaction guarded on the state it read, with a `capture.purge` audit row (`not_required`) carrying
the capture id, action type and prior state, never the payload. Stated bounds: purge does not undo the action, and the
executor's own audit row for it, built through `redactAuditPayload`, stays, since the audit chain is append-only; an
agent's `capture_status` on a purged id answers `ERR_CAPTURE_NOT_FOUND`.

**Audit and ledger.** `capture.action.accept`, `capture.action.outcome` and `capture.action.expire` rows are built
through `redactAuditPayload` (a connector-returned URL may carry a presigned secret) with `hitl_status =
'not_required'`: the approval is the executor's own `approved` row, and I4 forbids this gate from earning one. The
capture row's own `outcome_ref` stays raw. It is a heuristic: the connector's answer is taken out of its MCP envelope
(`connectorAnswer` in `ipc/capture-act-steps.ts`), and `mcp-sink/outcome-ref.ts` uses the first link field that holds
an `https:` string of at most 512 characters, also inside one or two single-object wrappers (monday.com, Linear). Jira's is built from the issue's key and
its site, Confluence's from the two parts of its `_links`. Slack gives no link. Dispatch appends its `egress_ledger` row at the executor chokepoint
before the connector runs (I29), so a window with no accepted action has no row.

**Expiry and retention.** `[mcp_sink] action_ttl_hours` (default 24, 1..168) and `action_max_pending` (default 10,
1..100). Reads (`listCaptures`, `getCapture`, `captureStateFor`, `captureStatus`) first expire due actions and audit
each, so the state they report is the stored state; the boot sweep expires and fails interrupted actions. Every
finished action row, `executed` and `failed` included, is pruned on the 90-day clock above. `capture.state` answers only for ids the asking connection submitted (since Phase 28 AD2; another connection's id is
`ERR_CAPTURE_NOT_FOUND`, as an absent one, and ids carry 128 random bits); it returns state, expiry, `outcomeRef` and error code, never the payload.

**Static D32(e)–(g).** (e) `acceptAction` is defined only in `capture-act.ts` and called only from `capture-gate.ts` (one call, in `acceptCapture`, which exactly the two RPC modules reach);
(f) no non-test file under `packages/gateway/src/mcp-sink/` imports `engine/executor.ts` or anything under
`connectors/`, type-only imports included, so execution, classification and configured-ness reach the sink only as
injected functions built in `ipc/capture-rpc.ts` and `platform/assemble/capture-door-boot.ts`; (g) the `mcpToolId` literal
(comment-stripped) appears under `mcp-sink/` only in `capture-validate.ts`. Bound as D32(a): a dynamically composed
string evades a text scan; capability confinement is the primary defense.
