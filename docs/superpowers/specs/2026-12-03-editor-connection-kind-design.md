# Phase 8.5 slice 2 — an `editor` connection kind

Status: design, 2026-12-03. Roadmap row: Phase 8.5, "An `editor` connection kind".

## Intent

The VS Code extension connects to the gateway socket without declaring a kind, so every call it makes is recorded as `unknown`. It cannot honestly declare `ui`, which names the desktop app, and declaring `cli` would claim to be the terminal. This slice gives it a kind of its own, `editor`, so the record is true, and makes that kind one of the owner's own surfaces **for reads**.

With it, the editor can:

- run the owner's pre-review brief;
- read the owner's incident records;
- read the approvals queue;
- read the other owner-only views;
- fetch an item on a lookup miss (slice 1).

It **approves nothing and writes nothing owner-only**. Approving, declining, changing an incident, remediating, importing a workflow, scheduling, and anything that reaches a model on the owner's behalf stay with `cli` and `ui`.

The kind is a record of honesty, not an authorization: any local process on the user-only socket can already declare `cli`. What the kind buys is a true record, plus a product rule enforced at the gateway. The editor shows agent proposals read-only, and approval stays at the terminal (roadmap, *The editor approves nothing for now*).

## Goals

- **The kind is declarable.** `editor` is a member of `ClientKind` and of `RECOGNISED`, so `session.declareKind({ kind: "editor" })` takes effect.
- **Every owner-only read.** A connection that declared `editor` is served every owner-only READ that `cli` and `ui` are served (the rule is in §3). That covers every such gate in the gateway, not only the ones the roadmap row names.
- **No owner writes.** Every owner-only WRITE refuses it, with the method's existing forbidden-client error.
- **No approving, on any path.** `approvals.approve` and `approvals.decline` refuse it, and so do `captures.accept`, `captures.reject`, `captures.revoke` and `captures.purge` for every row kind (§4). The approval queue reads and the capture reads serve it.
- **Nothing lost by declaring.** Wherever `unknown` gets something today, `editor` gets it too, with the one exception of deciding captures through `captures.*` (accept, reject, revoke, purge).
- **Pinned by tests.** A security-invariants test enforces all of the above, and a guard stops new local owner-kind sets from appearing.

## Non-goals

- **The VS Code side.** Declaring the kind needs a `@nimbus-dev/client` release; the published client has no way to declare a kind today. That release and the extension change ship in their own repos after this merges.
- **No change for other kinds.** Nothing changes for `cli`, `ui`, `mcp` or `unknown`, or for the derived kinds. That includes `unknown`'s ability to approve through `captures.*`, which stays as I28 states it.
- **Tauri, LAN and HTTP.** `editor` is a socket kind only, so I5 and I7 are untouched, and the HTTP route never sets it.
- **Later slices.** Reviews you receive (slice 3) and the new read methods (slice 4: egress subscription, consent history, cursors, time windows, session titles) are out of scope.

## Anti-goals

- **No write through the read check.** Any path where `editor` changes owner state through a method the read check serves is a failure, even if every test passes.
- **No approving.** Any path where `editor` approves or declines a proposal is a failure.
- **No lost capability.** Declaring `editor` must never leave the extension with less than it had as `unknown`, apart from the approving exception above.

## Constraints

- **The triple rule.** Wiring, `docs/SECURITY-INVARIANTS.md` and the enforcement test under `security-invariants/` land in one commit.
- **Total tables.** Each per-kind table stays a total `Record<ClientKind, …>`.
- **Older gateways.** A gateway that doesn't know `editor` resolves it to `unknown`, which is today's behaviour. `RECOGNISED` keeps first-declaration-wins.
- **House rules.** No `any`, Biome, tests on Ubuntu, macOS and Windows.
- **File-size baselines are never raised.** `ipc/incident-rpc.ts` (736 lines) and `approvals-rpc.test.ts` (801) sit at theirs, so new helpers and tests go in new files.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **Chosen (owner)** | **A: a second owner check as a total per-kind table.** `OWNER_READ_BY_KIND` sits beside today's owner set. Each call site is sorted once. The approvals reads get their own table. | Follows how the gateway already gates by kind, the diff stays local to each handler, and no existing check moves. |
| Rejected | **B: one method → `ownerRead`/`ownerWrite` map, checked in the dispatcher.** | More uniform, but a refactor across every incident, postmortem, cost and workflow handler that moves checks handlers run before parsing params. |
| Rejected (owner) | **Add `editor` to the existing owner set; split only approvals.** | Hands the editor incident updates, postmortem pushes, workflow import and the rest. The owner chose reads only. |

## Design

### 1. The kind

In `ipc/server/client-kind.ts`:

- `ClientKind` gains `"editor"`;
- `RECOGNISED` becomes `{cli, mcp, ui, editor}`;
- the header comment names the editor (the VS Code extension) as a declared kind.

### 2. One home for the owner tables

A new `ipc/_lib/owner-kinds.ts` holds the shared tables. They do not go in `incident-rpc.ts`, which is at its size baseline.

- **`OWNER_WRITE_BY_KIND: Readonly<Record<ClientKind, boolean>>`:** `cli` and `ui`.
- **`OWNER_READ_BY_KIND: Readonly<Record<ClientKind, boolean>>`:** `cli`, `ui` and `editor`.
- **`isOwnerWriteKind(kind)` and `isOwnerReadKind(kind)`.**

`incident-rpc.ts` keeps exporting `isOwnerKind` and `requireOwnerKind` (writes, unchanged behaviour), now implemented over `OWNER_WRITE_BY_KIND`. It also gains `requireOwnerReadKind`, which throws the same `ERR_INCIDENT_FORBIDDEN_CLIENT` error with a message naming the editor among the surfaces served for reads.

**The local copies of the owner set.** Every local copy of "`cli` or `ui`" is replaced by one of the two tables. The copies are:

- `cost-views-rpc.ts` `OWNER_KINDS`;
- `audit-rpc.ts` `PROOF_KINDS`;
- `automation/workflow-schedule.ts` `LOCAL_OWNER_KINDS`;
- the inline checks in `memory-rpc.ts`, `scheduling-rpc.ts`, `automation-rpc/workflow.ts`, `workflow-import-rpc.ts` and `automation/workflow-import.ts`;
- `iac-drift-rpc.ts`'s `["cli", "ui"]` for `iac.driftLatest` (its `["cli"]`-only lists stay: they are narrower than the owner set).

Each error message keeps its code.

### 3. The rule, and the sorting

**The rule.** A method is a READ if it changes no stored state the owner would notice and reaches no model or outside service. It is a WRITE otherwise.

**The one carve-out: `items.fetch`.** It is served to `editor`, as slice 1's owner decision anticipated ("owner kinds only (`cli`, `ui`, plus `editor` once slice 2 lands)"), even though it indexes the item and writes an egress row. It uses the read table, with a comment citing that decision.

**Derived state the desktop already causes.** A read that stores derived state as a side effect, the way the desktop's own read already does, counts as a read for `editor` when it takes the desktop's branch. `incident.proposals` is the case: it stores newly derived proposals (`remediation.ts`, `listAndStore`), and from `ui` it revives none (`incident-rpc.ts` header). `editor` takes exactly `ui`'s branch.

**The builder confirms every row against the handler body.** A row found to break the rule moves to write. A write never moves to read without an owner ruling.

| Site | Method(s) | Check |
|---|---|---|
| `incident-rpc.ts` | `incident.list`, `.get`, `.timeline`, `.debt`, `.findings`, `.runbooks`, `.advisory` | read |
| `incident-rpc.ts` | `incident.proposals` | read, `ui`'s no-revive branch |
| `incident-rpc.ts` | `incident.investigate`, `.assemble`, `.remediate`, `.dryRun`, `.undo`, `.runbookRun`, `.runbookDone`, `.advisorySet` | write |
| `incident-update-rpc.ts` | `incident.update` (its header: a read, no model), `.updateQueue` | read |
| `incident-update-rpc.ts` | `incident.updateSend` | write |
| `postmortem-rpc.ts` | `incident.postmortem` | read; with `synthesize: true` a write (below) |
| `postmortem-rpc.ts` | `incident.postmortemPush` | write |
| `investigation-rpc.ts`, `update-synthesis-rpc.ts` | `incident.investigateSynthesize`, `.investigateLive`, `.updateSynthesize` | write (reach a model) |
| `prreview-rpc.ts` | `prreview.run` | read (it reaches no model) |
| `items-rpc.ts` | `items.fetch` | read table (the carve-out above) |
| `server/dispatchers/ops-rpcs.ts` | `oncall.handoff` record sections | read |
| `cost-views-rpc.ts` and its callers in `cost-carbon-rpc.ts`, `cost-report-rpc.ts`, `cost-why-rpc.ts` | `cost.products`, `.internal`, `.carbon`, `.reportList`, `.reportRender`, `.why`, `.rulesCheck` | read |
| `audit-rpc.ts` | `audit.proveByProposer`, `audit.listByDoor` (AD4) and `audit.replay` (all behind `requireProofCaller`) | read |
| `iac-drift-rpc.ts` | `iac.driftLatest` (its local `["cli", "ui"]`) | read |
| `iac-drift-rpc.ts` | `iac.driftCheck`, `iac.acceptDrift` (`cli` only) | write (unchanged) |
| `automation-rpc/workflow.ts` | `workflow.list`'s `source` field | read |
| `workflow-import-rpc.ts` and `automation/workflow-import.ts` | `workflow.import` (both checks) | write |
| `workflow-import-rpc.ts` | `workflow.export` | write (it creates the share keypair on first use and signs with the owner's key) |
| `automation/workflow-schedule.ts` | setting a schedule | write |
| `scheduling-rpc.ts` | `scheduling.*` | builder sorts per method (`ask`/`respond` are writes) |
| `memory-rpc.ts` | `memory.*` | builder sorts per method (listing is a read; a forget or delete is a write) |

**`incident.postmortem` with `synthesize: true`.** The method keeps its kind check first: `requireOwnerReadKind`, before params. Then it reads `synthesize` first among the params, before any database query (`recordIdFor`); if it is true and the caller is not an owner-write kind, it refuses with the method's forbidden-client code and a message saying synthesis needs the terminal or desktop. A draft without synthesis stores nothing (`postmortem-draft.ts`), so it is a read.

### 4. Approving: `approvals.*` and `captures.*`

**`approvals-rpc.ts`.**

- `approvals.list` and `approvals.get` call a new `requireApprovalReader`, backed by `APPROVAL_READ_BY_KIND` (total: `cli`, `ui` and `editor` true).
- `approvals.approve` and `approvals.decline` keep `requireApprover` (`APPROVER_BY_KIND`, with `editor: false`). Its message becomes "approving or declining needs a connection that declared cli or ui".

**`captures.*`.** `CAPTURE_ROLE_BY_KIND.editor` is `"owner"`, so the editor reads what `unknown` reads: `captures.list` and `captures.get`. It decides nothing. A note lands `live` and is never `proposed`, so every proposed row is an agent's decision, term, link or action: accepting or rejecting one is an approval, and revoking an accepted one or purging a finished action undoes the owner's decision. `captures.accept`, `captures.reject`, `captures.revoke` and `captures.purge` therefore refuse an `editor` caller for every row kind, with `ERR_CAPTURE_FORBIDDEN_CLIENT` ("deciding, revoking or purging a capture needs a connection that declared cli or ui"), through `requireCaptureDecider` (`CAPTURE_DECIDER_BY_KIND`: `cli`, `ui`, `unknown`), right after the owner-role check and before any store read, claim or state write. `unknown` is unchanged (a non-goal), and I28's existing bound still states it.

**The connector paths.** `APPROVER_BY_KIND.editor: false` also refuses the user-MCP write-directory grant (`config.ts`) and `connector.writesEnable`, and gives `connector.writesStatus` its stored view (`agent-writes.ts`). That is the same as `unknown` today.

### 5. The other per-kind tables

| Table | `editor` | Why |
|---|---|---|
| `CAPTURE_ROLE_BY_KIND` | `"owner"` | `unknown` is `owner` today; it gives `editor` the capture reads only, since deciding is cut separately by `CAPTURE_DECIDER_BY_KIND` (§4). |
| `APPROVER_BY_KIND` | `false` | The product rule. |
| `USER_MCP_OFFER_BY_KIND` | `true` | `unknown` is `true`. |
| `CONNECTOR_WRITE_OFFER_BY_KIND` | `false` | The model's connector-write door asks a person on the calling connection. |
| `COMPUTER_USE_OFFER_BY_KIND` | `false` | `cli` only (OR-MCU-1). |
| `EGRESS_BEARING_CLIENT_KINDS` | `null` | Same as `unknown` today; see *Stated bounds*. |
| `OWNER_SCOPED_ONCALL_ALLOWED` | `true` | `unknown` is `true`. |

These are the only total per-kind tables (the builder check confirmed this). `workflowTriggerOf` gives `editor` no trigger, as for `unknown`.

**Consent prompts.** Consent is answered only by the connection that started the action, with no kind check (`consent.ts`). The editor keeps answering consent for actions it starts itself (for example a connector remove), as it does today as `unknown`. A consent prompt is not the agent approvals queue the product rule is about.

### 6. Docs and invariants

- **`docs/SECURITY-INVARIANTS.md`.**
  - Every statement that names the owner kinds as "`cli` or `ui`" for a read the editor now gets is amended to name `editor`.
  - Write statements stay as they are, plus a sentence saying `editor` is excluded on purpose.
  - I28 gains the `captures.*` decision refusal for `editor` (accept, reject, revoke, purge).
  - AD2 / AD4 (approvals and the proof) are amended for the read split.
- **The roadmap.**
  - Tick the Phase 8.5 row and add the stated bounds below.
  - The acceptance line becomes the description of the new security-invariants test.
- **Also updated:** the CHANGELOG, `.claude/commands/nimbus-ipc.md` (the kind list), and the client-kind header comment.

### 7. Tests

**A security-invariants test, in a new file.** For each row in §3, `editor` is either served (not refused with the forbidden-client error) or refused with that method's code. It also asserts:

- `approvals.approve` and `approvals.decline` refuse `editor`, and `approvals.list` and `approvals.get` serve it;
- `captures.accept`, `captures.reject`, `captures.revoke` and `captures.purge` refuse `editor` for every row kind and change nothing, while `captures.list` and `captures.get` serve it;
- `incident.proposals` never revives for `editor`;
- `incident.postmortem` with `synthesize: true` refuses `editor`.

**Unit tests.**

- `session.declareKind({kind:"editor"})` returns `editor`, and first-declaration-wins still holds.
- Both owner tables and `APPROVAL_READ_BY_KIND` hold exactly their intended sets.
- Each §5 row is pinned.

**A drift guard, under `scripts/structure-audit/` or as a unit test.** No file under `packages/gateway/src` other than `ipc/_lib/owner-kinds.ts` and `ipc/server/client-kind.ts` may hold a local owner-kind set or an inline `kind === "cli" … "ui"` owner test. This keeps the read/write split from being bypassed by a new local copy.

## Stated bounds

These are recorded in the roadmap row and SECURITY-INVARIANTS:

- **Self-declared kind.** A process that declares `editor` is believed. The kind is a claim on the user-only socket, not proof.
- **Briefs the editor passes on to a model are not ledgered.** Like `unknown` today, `editor`'s briefs append no egress row. The VS Code extension can pass a brief on to a model it hosts (its chat participant, and its `nimbus_search`/`nimbus_ask` tools used by other extensions); that onward egress is the extension's, and its own pre-flight gate covers the agent-bound calls. Ledgering it at the gateway would need a new `source_type` and is left for a later slice.
- **`unknown` can still approve through `captures.*`.** That is I28's existing bound, unchanged by this slice.

## Left to the builder

- Confirm every §3 row against the handler, and sort `scheduling.*` and `memory.*` per method.
- Choose the drift guard's form (audit script or unit test) and its exact pattern.
- Word the error messages; codes stay as they are.
- Find any further SECURITY-INVARIANTS statements naming `cli` or `ui` for a read.
