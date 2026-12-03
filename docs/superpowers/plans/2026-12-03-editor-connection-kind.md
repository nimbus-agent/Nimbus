# An `editor` connection kind — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `editor` a declarable socket kind that is served every owner-only read and refused every owner-only write and every approval.

**Architecture:**

- **Shared owner tables.** Two total per-kind tables, `OWNER_READ_BY_KIND` and `OWNER_WRITE_BY_KIND`, live in one new file (`ipc/_lib/owner-kinds.ts`). They replace every local "`cli` or `ui`" owner check.
- **Sorting the call sites.** Each owner-gated call site is sorted into read or write by the spec's rule.
- **Approvals.** The approval reads get their own table. The approve and decline paths stay on `APPROVER_BY_KIND`, and the `captures.*` action branches gain a matching refusal for `editor`.
- **A new invariant.** The whole rule set is a new invariant, **I63**, which grows task by task: wiring, statement and test land together in every commit (the triple rule).

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-03-editor-connection-kind-design.md`. It is the authority; read §3 and §4 before any task.

## Global Constraints

- **The kind.**
  - `ClientKind` gains `"editor"`.
  - `RECOGNISED` becomes `{cli, mcp, ui, editor}`.
  - First declaration wins.
  - An unknown string still resolves to `unknown`.
- **The tables.**
  - `OWNER_WRITE_BY_KIND` is true for `cli` and `ui` only.
  - `OWNER_READ_BY_KIND` is true for `cli`, `ui` and `editor` only.
  - `APPROVAL_READ_BY_KIND` is true for `cli`, `ui` and `editor` only.
  - `APPROVER_BY_KIND.editor` is `false`.
  - Every one of them is a total `Readonly<Record<ClientKind, boolean>>`.
- **The read rule.** A method is a READ if it changes no stored state the owner would notice and reaches no model or outside service. There are two carve-outs:
  - `items.fetch` uses the read table, per the slice 1 owner decision;
  - `incident.proposals` stores derived proposals, as `ui`'s read already does. Its revive stays `caller.kind === "cli"` only.
- **Error codes never change.** Messages may change, and a read-gate message names the editor among the surfaces served.
- **No local owner sets.** No literal pairing `"cli"` with `"ui"` as an owner test (a two-element array or `Set` in either order, or a `…Kind !== "cli" && …Kind !== "ui"` / `=== "cli" || === "ui"` comparison) may remain outside `ipc/_lib/owner-kinds.ts`, `ipc/server/client-kind.ts` and `mcp-sink/capture-client-policy.ts`. A `["cli"]`-only list is not an owner set and stays.
- **`unknown` is unchanged.** That includes `CAPTURE_ROLE_BY_KIND.unknown = "owner"`, and with it `unknown`'s ability to accept actions.
- **The triple rule.** I63's wiring, its `docs/SECURITY-INVARIANTS.md` statement and its `security-invariants/i63-editor-kind.test.ts` change in the same commit. Every task that touches wiring extends both.
- **File-size baselines are never raised** (`docs/structure-audit/file-size-baseline.json`). `audit:file-size` fails a baselined file that grows by one line and an unbaselined file at 500 lines or more. Files this plan touches that have no headroom; each task offsets any growth inside the same file:
  - `ipc/server/inline-handlers.ts` 512 (baseline) and `ipc/server/inline-handlers.test.ts` 1232 (baseline);
  - `automation/workflow-import.ts` 499 (unbaselined: one more line fails);
  - `ipc/incident-rpc.ts` (736) and `approvals-rpc.test.ts` (801) are at their baselines: net lines there must not grow.
  - `mcp-sink/capture-gate.ts` is 494 (unbaselined: at most 5 more lines).
  - New tests go in new files when a test file is at its baseline.
- **Cross-platform.** Tests run on Ubuntu, macOS and Windows; nothing may be path- or newline-specific.
- **Gate commands, run from the worktree root unless stated:**
  - `cd packages/gateway && bun test <path>`
  - `bun run typecheck`
  - `bun run lint`
  - `bun run preflight:fast`, which must end `preflight PASSED`
- **Never run whole-repo `bun test`; it hangs.**

## Review Focus

1. **A read that secretly writes.** `incident.debt`, `.findings` or `.update` writing state when called by `editor`. Task 2 confirms each against its handler body; a row that writes moves to write, with a ledger note.
2. **The postmortem synthesis flag.** `incident.postmortem` with `synthesize: true` from `editor` must reach no model. Task 2 has a test that the model seam is never called.
3. **An approval through `captures.*`.** `captures.accept` or `captures.reject` on an action from `editor` must run nothing and record no decision. Task 4 has a test that the act door's executor is never called and the row stays `proposed`.
4. **An `editor` that never declared.** A connection that sends `session.declareKind({kind:"editor"})` after another declaration keeps the first kind. Task 1 has a test.
5. **The memory and scheduling splits.** `memory.forget` from `editor` must refuse while `memory.list` serves it, and `scheduling.ask`/`respond` refuse `editor`. Task 3 has the tests.

---

### Task 1: The kind, the shared tables, and I63's first rows

**Files:**

- Create: `packages/gateway/src/ipc/_lib/owner-kinds.ts`, `packages/gateway/src/ipc/_lib/owner-kinds.test.ts`, `packages/gateway/src/security-invariants/i63-editor-kind.test.ts`
- Modify:
  - `packages/gateway/src/ipc/server/client-kind.ts` (union, `RECOGNISED`, header comment)
  - every total `Record<ClientKind, …>`, each gaining an `editor` row (the compiler lists them):
    - `mcp-sink/capture-client-policy.ts` (`CAPTURE_ROLE_BY_KIND`, `APPROVER_BY_KIND`)
    - `ipc/server/inline-handlers.ts` (three tables)
    - `egress/egress-bearing-kinds.ts`
    - `ipc/agents-rpc/params-people.ts`
  - `docs/SECURITY-INVARIANTS.md` (new `## I63` section)
  - the invariant ceiling, I62 → I63: run `bun run audit:status-drift` after creating the I63 test and update every surface it names (its `surfaces` and `CEILING_RANGE_SURFACES` lists in `scripts/structure-audit/check-status-drift.ts`), plus the compact invariant table in `CLAUDE.md` and `GEMINI.md` (a new I63 row), and `.claude/commands/nimbus-security-invariants.md` for hygiene
  - existing tests that pin the old kind set: `ipc/server/client-kind.test.ts` ("exactly cli, mcp and ui"), `egress/egress-bearing-kinds.test.ts` (the key list), `ipc/server/inline-handlers.test.ts` (`EXPECTED_OFFER`, `EXPECTED_WRITE_OFFER`, at its baseline: offset the added lines in the same file)

**Interfaces:**

- Produces, in `ipc/_lib/owner-kinds.ts`:
  - `export const OWNER_WRITE_BY_KIND: Readonly<Record<ClientKind, boolean>>`
  - `export const OWNER_READ_BY_KIND: Readonly<Record<ClientKind, boolean>>`
  - `export function isOwnerWriteKind(kind: ClientKind): boolean`
  - `export function isOwnerReadKind(kind: ClientKind): boolean`

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `owner-kinds.test.ts`:
    - `"OWNER_WRITE_BY_KIND is cli and ui only"`, asserting `Object.entries(OWNER_WRITE_BY_KIND).filter(([,v]) => v).map(([k]) => k).sort()` equals `["cli","ui"]`;
    - `"OWNER_READ_BY_KIND is cli, ui and editor only"`, the same for `["cli","editor","ui"]`.
  - `i63-editor-kind.test.ts`, with `describe("I63 — a declared editor connection reads the owner's views and never writes or approves", …)`. Tests:
    - `"session.declareKind accepts editor"`: `new ClientKindStore().declare("c1", "editor")` returns `"editor"`.
    - `"first declaration wins"`: after `declare("c1","cli")`, `declare("c1","editor")` returns `"cli"`.
    - `"the per-kind tables give editor these rows"`:

      ```ts
      CAPTURE_ROLE_BY_KIND.editor === "owner"
      APPROVER_BY_KIND.editor === false
      USER_MCP_OFFER_BY_KIND.editor === true
      CONNECTOR_WRITE_OFFER_BY_KIND.editor === false
      COMPUTER_USE_OFFER_BY_KIND.editor === false
      EGRESS_BEARING_CLIENT_KINDS.editor === null
      ```

      `mayUseOwnerScopedOncall({kind:"editor"})` (exported from `params-people.ts`) is `true`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/ipc/_lib/owner-kinds.test.ts src/security-invariants/i63-editor-kind.test.ts`. Expected: FAIL (the module is missing, and `editor` is not a kind).
- [ ] **Step 3: Implement.**
  - Add `"editor"` to `ClientKind` and `RECOGNISED`.
  - Create `owner-kinds.ts` with the two tables and helpers.
  - Add the `editor` rows to every total table, using the values in the Step 1 test plus `OWNER_SCOPED_ONCALL_ALLOWED.editor = true`. Each row carries a one-line reason comment, in the style of its neighbours, taken from spec §5.
- [ ] **Step 4: Add the `## I63` section** to `docs/SECURITY-INVARIANTS.md`, after I62.
  - **The Statement** (to be extended by later tasks): `editor` is a declared socket kind for the owner's editor; it is served owner reads (`OWNER_READ_BY_KIND`) and refused owner writes (`OWNER_WRITE_BY_KIND`) and approvals (`APPROVER_BY_KIND`); and the per-kind rows above.
  - **The stated bounds** from spec *Stated bounds*.
  - **"Enforced by"**, naming `security-invariants/i63-editor-kind.test.ts`.
  - Move the ceiling to I63 wherever `audit:status-drift` reads it.
- [ ] **Step 5: Run** the Step 2 command (expected PASS), then `bun run typecheck` and `bun run preflight:fast` (expected `preflight PASSED`).
- [ ] **Step 6: Commit** `feat(gateway): an editor connection kind and the owner read/write tables (I63)`.

---

### Task 2: Sort the incident, prreview, items and handoff call sites

**Files:**

- Modify:
  - `packages/gateway/src/ipc/incident-rpc.ts`
  - `ipc/incident-update-rpc.ts`
  - `ipc/postmortem-rpc.ts`
  - `ipc/prreview-rpc.ts`
  - `ipc/items-rpc.ts`
  - `ipc/server/dispatchers/ops-rpcs.ts`
  - `docs/SECURITY-INVARIANTS.md` (I63 statement)
  - `security-invariants/i63-editor-kind.test.ts`

**Interfaces:**

- Consumes `isOwnerReadKind` and `isOwnerWriteKind` (Task 1).
- Produces, in `incident-rpc.ts`:
  - `isOwnerKind`, unchanged meaning (now `= isOwnerWriteKind`);
  - `requireOwnerKind`, unchanged;
  - `export function requireOwnerReadKind(kind: ClientKind): void`. It throws `IncidentRpcError(-32000, "ERR_INCIDENT_FORBIDDEN_CLIENT: …")`, and the message names the CLI, the desktop and the editor.
- `incident-rpc.ts` must not grow past 736 lines. Replace the local `OWNER_KINDS` Set and `isOwnerKind`'s body with the import to pay for the new function.

Steps:

- [ ] **Step 1: Write the failing I63 tests.** Drive each dispatcher with caller kind `editor` against a fresh index, using each module's existing test harness; find it in the module's own `*.test.ts`. Tests:
  - `"editor is served the incident reads"`: each of `incident.list`, `.get`, `.timeline`, `.debt`, `.findings`, `.runbooks`, `.advisory`, `.proposals` and `.updateQueue`, plus `incident.update`, does not reject with a message matching `/ERR_INCIDENT_FORBIDDEN_CLIENT/`. Any other error, such as a not-found, is acceptable.
  - `"editor is refused the incident writes"`: each of `incident.investigate`, `.assemble`, `.remediate`, `.dryRun`, `.undo`, `.runbookRun`, `.runbookDone`, `.advisorySet`, `.updateSend`, `.postmortemPush`, `.investigateSynthesize`, `.investigateLive` and `.updateSynthesize` rejects with `/ERR_INCIDENT_FORBIDDEN_CLIENT/`.
  - `"incident.proposals never revives for editor"`: seed a denied proposal; after `incident.proposals` from `editor`, it is still denied. A `cli` call on the same fixture revives it, which guards the fixture. `incident.proposals` with `{revive: true}` from `editor` still answers -32602 ("revive may only be false"), as for every kind.
  - `"incident.postmortem drafts for editor but refuses synthesis"`:
    - with `{synthesize:false}`, it is served;
    - with `{synthesize:true}`, it rejects with `/ERR_INCIDENT_FORBIDDEN_CLIENT/`, and the injected synthesis seam's call count is 0;
    - with `{synthesize:true}` and an id that does not exist, it still rejects with `/ERR_INCIDENT_FORBIDDEN_CLIENT/`, not `ERR_INCIDENT_NOT_FOUND` (the refusal comes before the read).
  - `"prreview.run serves editor"`: not refused with `ERR_PREREVIEW_FORBIDDEN_CLIENT`.
  - `"items.fetch serves editor"`: the fetch closure is called with label `ipc:editor`.
  - `"oncall.handoff includes incident records for editor"`: `includeRecords` is true for an `editor` client, through `tryDispatch…` in `ops-rpcs.ts`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/security-invariants/i63-editor-kind.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement the sort from spec §3.**
  - Read call sites switch to `requireOwnerReadKind` or `isOwnerReadKind`; write call sites keep `requireOwnerKind`.
  - **Before switching any row, read the handler body.** If `incident.debt`, `.findings` or `.update` writes stored state, it stays write: remove it from the read test, and say so in the report.
  - `incident.postmortem`: `requireOwnerReadKind` first; then read `synthesize` BEFORE `recordIdFor` (no database query for a refused call), and `if (synthesize && !isOwnerWriteKind(caller.kind))` throw `IncidentRpcError(-32000, "ERR_INCIDENT_FORBIDDEN_CLIENT: synthesizing a postmortem needs the terminal or desktop")`. The code is a message prefix (`IncidentRpcError` has no code field), so keep it.
- [ ] **Step 4: Extend the I63 statement** with the read and write lists, the postmortem rule and the proposals rule. Amend every other SECURITY-INVARIANTS sentence that names "`cli` or `ui`" for one of these reads to name `editor`; grep `cli\` or \`ui` and `cli or ui`.
- [ ] **Step 5: Run** the module tests (`bun test src/ipc/incident-rpc.test.ts src/ipc/incident-update-rpc.test.ts src/ipc/postmortem-rpc.test.ts src/ipc/prreview-rpc.test.ts src/ipc/items-rpc.test.ts src/ipc/server`), the I63 test, `bun run typecheck` and `bun run preflight:fast`. Expected: all PASS.
- [ ] **Step 6: Commit** `feat(gateway): editor reads incident records, the pre-review brief and items.fetch (I63)`.

---

### Task 3: Replace the local owner copies

**Files:**

- Modify:
  - `packages/gateway/src/ipc/cost-views-rpc.ts`, and its users `cost-carbon-rpc.ts`, `cost-report-rpc.ts` and `cost-why-rpc.ts` (only if they hold their own check)
  - `ipc/audit-rpc.ts` (`PROOF_KINDS`, which gates `audit.proveByProposer`, `audit.listByDoor` and `audit.replay`; all three are reads) and `ipc/audit-rpc.test.ts` (it pins replay's kinds as `cli`/`ui`), plus the `audit.replay` sentence in `docs/SECURITY-INVARIANTS.md`
  - `ipc/iac-drift-rpc.ts` (`iac.driftLatest`'s `["cli", "ui"]` becomes the read table; the `["cli"]` lists stay) and `ipc/iac-drift-rpc.test.ts`
  - `ipc/memory-rpc.ts` (`memoryOf`)
  - `ipc/scheduling-rpc.ts` (`requireOwner`)
  - `ipc/automation-rpc/workflow.ts` (`listWithSource`)
  - `ipc/workflow-import-rpc.ts` (export and import)
  - `automation/workflow-import.ts` (its inline check; the file is 499 lines, so the import must not add a line net)
  - `automation/workflow-schedule.ts` (`LOCAL_OWNER_KINDS`)
  - I63 statement and test
- Create: `packages/gateway/src/ipc/_lib/owner-kinds-drift.test.ts` (the drift guard; a gateway unit test so CI's unit job runs it)

**Interfaces:**

- Consumes `isOwnerReadKind` and `isOwnerWriteKind` (Task 1).
- `memoryOf(ctx, kind)` gains a third parameter, `access: "read" | "write"`. `memory.list` passes `"read"` and `memory.forget` passes `"write"`.

Steps:

- [ ] **Step 1: Write the failing I63 tests.**
  - `"editor reads the cost views"`: each of `cost.products`, `.internal`, `.carbon`, `.reportList`, `.reportRender`, `.why` and `.rulesCheck` is not refused with `/ERR_COST_FORBIDDEN_CLIENT/`.
  - `"editor reads the agent-door proof and the replay"`: none of `audit.proveByProposer`, `audit.listByDoor` and `audit.replay` rejects with `/needs a connection that declared/`.
  - `"editor reads the latest drift but cannot run or accept a check"`: `iac.driftLatest` is not refused with `/ERR_IAC_DRIFT_OWNER_ONLY/`; `iac.driftCheck` and `iac.acceptDrift` reject with `/ERR_IAC_DRIFT_CLI_ONLY/`.
  - `"editor lists memory but cannot forget"`: `memory.list` is served; `memory.forget` rejects with the memory forbidden-client message.
  - `"editor cannot use scheduling"`: `scheduling.ask` and `scheduling.respond` reject with `/ERR_SCHEDULING_FORBIDDEN_CLIENT/`.
  - `"workflow.list shows sources to editor"`: a row carries `source`.
  - `"editor cannot export, import or schedule a workflow"`:
    - `workflow.export` rejects with its existing code (a write: it creates the share keypair on first use and signs with the owner's key);
    - `workflow.import` rejects with its existing code;
    - `workflow.save` with a schedule from `editor` rejects with `/ERR_SCHEDULE_LOCAL_ONLY/`.
- [ ] **Step 2: Write the failing drift guard** in `packages/gateway/src/ipc/_lib/owner-kinds-drift.test.ts`. It reads every `.ts` file under `packages/gateway/src` except `*.test.ts`, strips `//` line comments and `/* … */` block comments, and fails on any file other than the three allowed in Global Constraints that matches any of:
  - a two-element literal of the two kinds in either order: `/\[\s*"(cli|ui)"\s*,\s*"(?!\1)(cli|ui)"\s*\]/`;
  - a negative pair: `/[A-Za-z]*[kK]ind\s*!==?\s*"(cli|ui)"\s*&&\s*[\w.]*[kK]ind\s*!==?\s*"(cli|ui)"/`;
  - a positive pair: `/[A-Za-z]*[kK]ind\s*===?\s*"(cli|ui)"\s*\|\|\s*[\w.]*[kK]ind\s*===?\s*"(cli|ui)"/`.

  The failure message names the offending files. A fixture test proves each pattern matches these lines and none matches `["cli"]`:
  - `new Set<ClientKind>(["cli", "ui"])`
  - `["ui", "cli"]`
  - `ctx.clientKind !== "cli" && ctx.clientKind !== "ui"`
  - `if (kind === "cli" || kind === "ui")`
- [ ] **Step 3: Run** `cd packages/gateway && bun test src/security-invariants/i63-editor-kind.test.ts src/ipc/_lib/owner-kinds-drift.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** Each local check switches to the shared table its row in spec §3 names:
  - read: cost, proof and replay, `iac.driftLatest`, `memory.list`, workflow sources;
  - write: `memory.forget`, scheduling, `workflow.export`, `workflow.import` (both checks), and setting a schedule.

  Error codes stay as they are; read messages name the editor.
- [ ] **Step 5: Extend the I63 statement**, and amend the AD4 proof and the scheduled-workflows sentences that name "`cli` or `ui`" for reads.
- [ ] **Step 6: Run** the module tests for every file touched, the I63 test, the drift guard, `bun run typecheck` and `bun run preflight:fast`. Expected: all PASS.
- [ ] **Step 7: Commit** `feat(gateway): one owner read/write table for cost, audit proof, memory, scheduling and workflows (I63)`.

---

### Task 4: Approvals and the captures action branches

> **Superseded in execution.** The final review found that notes land `live` and are never `proposed`, so this task's action-only check let `editor` decide the agent's decision, term and link proposals. What shipped, and what the spec (§4) now requires: `CAPTURE_DECIDER_BY_KIND` (`cli`, `ui`, `unknown`) with `requireCaptureDecider(caller)`, called in `acceptCapture`, `rejectCapture`, `revokeCapture` and `purgeCapture` for EVERY row kind, right after the owner-role check and before any store read, claim or state write; `editor` keeps `captures.list` and `captures.get`. The tests refuse `editor` accept and reject on a proposed decision and revoke and purge on a decided row, each with a state check and a `cli` control. `ACTION_DECIDER_BY_KIND` / `requireActionDecider` and the "editor still accepts and rejects a note capture" test below are the pre-review wording and must not be implemented.

**Files:**

- Modify:
  - `packages/gateway/src/mcp-sink/capture-client-policy.ts`: add `APPROVAL_READ_BY_KIND` and `ACTION_DECIDER_BY_KIND`
  - `ipc/approvals-rpc.ts`
  - `mcp-sink/capture-act.ts`: the action accept check
  - `mcp-sink/capture-gate.ts`: `rejectCapture` on an action row; one call, keeping the file under 500 lines (494 today)
  - `ipc/approvals-rpc.test.ts` (its `KINDS` list and the `KINDS.filter((k) => k !== "cli" && k !== "ui")` refusal test: `editor` is now served `list`/`get` but refused `approve`/`decline`; the file is at its 801 baseline, so offset any added line)
  - the I63 and I28 statements
  - `security-invariants/i63-editor-kind.test.ts`

**Interfaces:**

- Produces, in `capture-client-policy.ts`:
  - `export const APPROVAL_READ_BY_KIND: Readonly<Record<ClientKind, boolean>>`, true for `cli`, `ui` and `editor`;
  - `export const ACTION_DECIDER_BY_KIND: Readonly<Record<ClientKind, boolean>>`, true exactly where `CAPTURE_ROLE_BY_KIND` is `"owner"` except `editor`, i.e. `cli`, `ui` and `unknown`.

  The second is the gate for accepting or rejecting an ACTION capture. In `acceptAction` (`capture-act.ts`) it runs right after the existing step 2 owner check: after the act-door capability check, so a test of the refusal enables the act door. In `rejectCapture` it runs after `requireOwner` once the row is known to be an action. Both run before any claim or state change. Put the check in a helper in `capture-client-policy.ts` (`requireActionDecider(caller)`) so each call site is one line.
- In `approvals-rpc.ts`, a new `requireApprovalReader(caller)` guards `approvals.list` and `approvals.get`. `requireApprover` keeps guarding `approve` and `decline`, with its message changed to "approving or declining needs a connection that declared cli or ui" and its code unchanged.

Steps:

- [ ] **Step 1: Write the failing I63 tests.**
  - `"editor reads the approvals queue"`: `approvals.list` and `approvals.get` are not refused with `/ERR_CAPTURE_FORBIDDEN_CLIENT/`.
  - `"editor cannot approve or decline"`: `approvals.approve` and `approvals.decline` reject with `/ERR_CAPTURE_FORBIDDEN_CLIENT/`.
  - `"editor cannot accept or reject an action capture"`: seed a proposed action capture with an executor spy, then:
    - `captures.accept` from `editor` rejects with `/ERR_CAPTURE_FORBIDDEN_CLIENT/`, the spy count is 0, and the row stays `proposed`;
    - the same holds for `captures.reject`.
  - `"editor still accepts and rejects a note capture"`: `captures.accept` on one proposed note and `captures.reject` on another, from `editor`, both succeed.
  - `"the action-decider check sits before the claim"`: a source-order pin in the style of `i28-mcp-capture-gate.test.ts` (it reads `capture-act.ts` and `capture-gate.ts`): `requireActionDecider` appears in `acceptAction` before the claim and in `rejectCapture` before the state write. It fails if the wiring is removed.
  - `"editor is refused the connector approval paths"`: `connector.writesEnable` (`door: "agent"`) rejects with `/ERR_CONNECTOR_WRITES_AGENT_CLIENT/`, and `connector.writesStatus` for `editor` returns the stored view (the live listing is not called).
  - `"unknown still accepts an action capture"`: unchanged behaviour (the spy count is 1). This pins the non-goal.
  - `"APPROVAL_READ_BY_KIND and ACTION_DECIDER_BY_KIND hold exactly their sets"`.
- [ ] **Step 2: Run** `cd packages/gateway && bun test src/security-invariants/i63-editor-kind.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces block. The refusal on an action row uses code `ERR_CAPTURE_FORBIDDEN_CLIENT` and the message "accepting or rejecting a proposed action needs a connection that declared cli or ui".
- [ ] **Step 4: Extend the I63 statement** with the approvals and captures rules. In I28, add one sentence: `editor` is refused on the action branches; `unknown`'s existing bound stands. Amend the AD2 / D-AD-16 approvals text for the read split.
- [ ] **Step 5: Run** the I63 test, `bun test src/ipc/approvals-rpc.test.ts src/mcp-sink src/security-invariants/i28-capture-gate-confinement.test.ts src/security-invariants/i28-mcp-capture-gate.test.ts`, `bun run typecheck` and `bun run preflight:fast`. Expected: all PASS.
- [ ] **Step 6: Commit** `feat(gateway): editor reads the approvals queue but approves nothing, on approvals or captures (I63, I28)`.

---

### Task 5: Docs and the full gate

**Files:**

- Modify:
  - `docs/roadmap.md`: the Phase 8.5 row for the `editor` kind (tick it, add the stated bounds, add "the typed client release that declares the kind ships separately"), and the status line
  - `docs/CHANGELOG.md`: a 2026-12-03 entry, in the house shape (What you can do now / How it holds / Stated bounds)
  - `.claude/commands/nimbus-ipc.md`: the client-kind list
  - `docs/schema-reference.md`: only if anything there names the kinds; no schema change is expected

Steps:

- [ ] **Step 1: Write the docs above.**
- [ ] **Step 2: Run the gate:**
  - `bun run typecheck`
  - `bun run lint`
  - `bun run preflight:fast` (expected `preflight PASSED`)
  - `bun run test` (the repo script); compare its failures against the known pre-existing set: 9 toolgen tests (`ERR_TOOLGEN_SANDBOX_DEGRADED`, Windows) and the eval-role-listing / withServerListing suite-order leak.

  Report any other failure.
- [ ] **Step 3: Commit** `docs(roadmap): Phase 8.5 editor connection kind shipped`.
