# A history of consent decisions — design

Phase 8.5 (Contextual Surfaces), slice 5. Roadmap row: **Smaller reads for the editor** (`docs/roadmap.md`, Phase 8.5), its second sub-item, "a history of consent and approval requests".

## Intent

The editor shows what the gateway asked the owner and what was decided. Today it can show only what happens while it is connected: `consent.request` reaches the asking connection alone, and the `hitl.requested` / `hitl.resolved` events reach whoever is connected at that moment. A decision made at the terminal an hour ago, or while the editor was closed, is invisible to it.

The gateway already keeps that record. Every decision is a row of the chained, never-pruned `audit_log`. This slice adds one owner-only read over those rows. It returns when the decision was made, on what type of action, which way it went and where the answer came from, and nothing about the action itself.

## Owner rulings (binding, 2026-12-04)

- A new **read** over the decisions the gateway already records in `audit_log`. **No new table.**
- **Metadata only:** the audit row id, `actionType`, the decision, `answerSource` and the timestamp. **Never `action_json`** or any payload content. If `answerSource` is not persisted for older rows, the read says what it returns for them.
- Whether `not_required` rows belong in a *consent* history is the builder's call, with the recommendation to exclude them: the read is about decisions a human or a delegation made.
- **Audience:** owner read kinds only (`cli`, `ui`, `editor`), through `isOwnerReadKind` / `OWNER_READ_BY_KIND` under I63. Any other kind gets a typed `-32000` forbidden-client error before any query, like `items.reviews`' `ERR_ITEMS_REVIEWS_FORBIDDEN_CLIENT`. Refused over LAN (I5); absent from the Tauri renderer `ALLOWED_METHODS` unless the desktop app needs it (I7).
- **History only.** It approves and declines nothing.

## What the code says

These findings shaped the design. None contradicts the rulings. Two correct a premise the rulings were written from, and both are recorded below and in the stated bounds.

- **`hitl_status` has four values, not three.** `index/schema-sql.ts` shows the V1 CHECK (`approved`, `rejected`, `not_required`). V87 (`index/hitl-status-v87-sql.ts`, Phase 10 SA1) rebuilt the table to add `standing_approved`, which I55 now writes: an action a standing rule approved without a prompt (`engine/executor.ts` `gateResultOf`, `ipc/standing-rpc.ts` reads them back).
- **Where `answerSource` lives.** `AnswerSource` is defined in `engine/types.ts:208` as `human | auto | script | unknown | delegate | remote | none`. The executor's gate records it in a `GateRecord` and writes it as a **top-level key of `audit_log.action_json`** (`auditPayload` in `engine/executor.ts`, the `...rest` spread after `action`). There is no column. The values mean:
  - `human`, `auto` (`--yes`) and `script` are what a client reported in `consent.respond` (`REPORTED_ANSWER_SOURCES`);
  - `unknown` means a client reported none (an older client);
  - `delegate` is an I20 delegated approval (`hitl_delegations`, `engine/delegated-approval.ts`); `remote` is the ChatOps delegation, which answers from a chat card (`platform/assemble/chatops-boot.ts`, `delegation.answerSource`);
  - `none` is never written: "a decision no prompt was shown for records no source" (`runGateChecks`).
- **When `answerSource` is absent.** It is absent from:
  - every row written before SA1 shipped (2026-11-11, schema V87);
  - every executor row no prompt decided: a structural refusal (`refuseGate`), a consent disconnect, an unattended run with no rule, and every `standing_approved` row;
  - every row written by a gate other than the executor's, which do not record a source: `share.publish` (`share/share-gate.ts`), `federation.purge` (`ipc/federation-rpc.ts`), `code.execute` (`exec/exec-gate.ts`), `computer.session` (`computer-use/cu-boot-reconcile.ts`), and others among the `appendAuditEntry` callers;
  - **every row whose `action_json` hit the 4096-character cap.** `formatAuditPayload` (`audit/format-audit-payload.ts`) cuts the serialized JSON and appends `…[truncated]`, so the row is no longer valid JSON. `answerSource` comes after the action body, so a long action (an email body, a commit message) cuts it off. `incident/action-links.ts` `tailFields` already treats a cut row's `answerSource` as unknown.
- **`json_extract` throws on a cut row.** A bare `json_extract(action_json, '$.answerSource')` raises `malformed JSON` on the first truncated row in a page (checked against bun:sqlite). V112's index already guards the same hazard with `CASE WHEN json_valid(...) THEN ... END` (`index/resolve-ref-v112-sql.ts`); this read does the same.
- **`approved` and `rejected` are not always a person's decision.** Besides the executor, many gates write `approved` or `rejected` rows directly (the computer-use, exec, toolgen, capture, share and federation gates). Some `rejected` rows record that no one was asked: a refused bound write, an orphaned computer-use session closed at boot (`cu-boot-reconcile.ts`), an exec refused before consent. The read reports the row's status as recorded; `answerSource: null` is how a client tells "nobody answered" apart from a recorded answer.
- **What `not_required` holds.** Actions that needed no consent (reads, narrowing writes such as `standing.suggestion.dismiss`, `db.repair`, `chatops.refusal`, `data.minimization.prune`). Also two decision-shaped rows: the gateway's own discard of an unused change set (D43, a `discard` marker), and `hitl.delegate.answered` (`ipc/federation-rpc.ts`), this gateway's answer *as a delegate* to another peer's request, whose decision lives in `federation_json`. The owner's own decision on that request is a row on the owner's gateway.
- **`action_type` is a type name, not content.** It is set by gateway code from a fixed set (`HITL_REQUIRED_BACKING` and the write rows), or is `<serviceId>.<tool>` for a registered user MCP server or extension (`ipc/connector-rpc-handlers/user-mcp.ts`, the tool name checked against the server's own listing), or an outside agent's capture type validated against `^[A-Za-z0-9_.-]+$` (`mcp-sink/capture-validate.ts`). No writer builds it from a payload. A user MCP tool's name is chosen by that server's author, which the owner approved.
- **A read close to this already exists, without the restriction.** `audit.list` (`ipc/server/inline-handlers.ts` `rpcAuditList`, `LocalIndex.listAudit`) returns the newest 1 to 1000 rows *with `action_json`*, and `audit.export` / `audit.exportAll` return up to 10,000. None is kind-gated: any local connection, `mcp` and undeclared included, can read them. `audit.list` and `audit.export` are renderer-callable. Neither offers a cursor or a decision filter. This slice does not change them (see Non-goals), and I63's stated bounds gain the fact.
- **The `audit` namespace already carries the caller's kind.** `tryDispatchAuditRpc` (`ipc/server/dispatchers/core-rpcs.ts`) passes `callerKind` to `dispatchAuditRpc`, and `audit.proveByProposer`, `audit.listByDoor` and `audit.replay` gate on `isOwnerReadKind` through `requireProofCaller`, with an untyped `-32001`. The `hitl` namespace has no kind plumbing at all (`tryDispatchHitlRpc` passes only the database).
- **House cursor shape.** `audit.toolCalls` (`db/tool-call-log.ts`) takes `cursor: { calledAt, id }` and answers `{ toolCalls, hasMore, nextCursor }`, with `nextCursor` null on the last page, fetched as `limit + 1` rows.
- **The table is unindexed for this query.** `audit_log` has its rowid primary key and `idx_audit_log_session_id` (V24) only. It has no triggers and nothing deletes from it.

### The query plan

Measured with bun:sqlite on an in-memory copy of the post-V87 table (`ORDER BY id DESC LIMIT 101`, filtered to the three decided statuses):

| Rows, decided share | No new index | `(hitl_status, id)` | Partial index on `(id)` |
| --- | --- | --- | --- |
| 1,000,000, 2% (300-byte payloads), first page | 0.4 ms, `SCAN audit_log` | — | 0.1 ms |
| same, a window that matches nothing | 53 ms, full table scan | — | 9 ms |
| 500,000, 0.2% (2 KB payloads), first page | 14 ms, `SCAN audit_log` | 0.5 ms, `USE TEMP B-TREE FOR ORDER BY` | 0.3 ms |
| same, a window that matches nothing | 111 ms, full table scan | 1.2 ms, temp B-tree | 1.0 ms |

- Without an index, every page walks the table back from the cursor until it has found 101 decided rows. When decisions are sparse, that means reading most of the table, each row with its payload of up to 4 KB, from disk. The table is never pruned, so the cost only grows.
- A composite `(hitl_status, id)` index cannot serve `IN (...)` with `ORDER BY id DESC` in order: SQLite reads every decided row below the cursor into a temporary B-tree and sorts it before applying the limit.
- A **partial index on `id`, restricted to decided rows**, is read in order, stops at the limit, and holds only decided rows. A window or filter that matches nothing scans that index, not the table.

## Goals

- One owner-only IPC read, **`audit.consentHistory`**, over the decided rows of `audit_log`, newest first, with a cursor on the audit row id.
- Each entry carries exactly the audit row id, the action type, the decision, the answer source (or `null`) and the timestamp. Nothing from `action_json` but the validated answer source, which is extracted inside SQLite.
- A partial index so a page costs the same whatever share of the table is decided.
- Served to `cli`, `ui` and `editor`; refused to every other kind before any query; refused over LAN; not renderer-callable.

## Non-goals

- Pending requests. A request appears once it is decided and its row is written; while it waits, `consent.request` (the asking connection) and `hitl.pendingQueue` (delegated requests) are where it lives.
- Linking a history row to a live request. The audit row records no `requestId`, so a client cannot match a row to the `hitl.requested` event it saw.
- Anything from `action_json` beyond `answerSource`: no target, no payload, no reject reason, no prompt text, no standing-rule id, no session id, no confirm outcome.
- An `actionType` filter, an `answerSource` filter, or full-text search. *(Builder's call: YAGNI. A type filter on a rare type would scan the whole decision index; the editor can group a page by type itself.)*
- A CLI command. The CLI already has `nimbus audit`, and no in-repo client calls `items.reviews` either; the editor is the consumer.
- Chain verification. `audit.verify` exists; this read is a history, not a proof.
- Kind-gating `audit.list` or `audit.export`. Narrowing them would break the desktop's audit panel and the existing clients, and is its own decision.
- Moving `answerSource` ahead of the action body in new audit rows, so the cap cannot cut it. That changes the audit writer, not this read (see Stated bounds).
- The editor surface and the typed client method, which live in `nimbus-vscode` and `@nimbus-dev/client`.

## Anti-goals

This slice fails, even if it works, if any of the following happens:

- The result carries any part of `action_json` other than a validated `answerSource` value, or `action_json` itself reaches JavaScript.
- A connection whose kind is not an owner read kind reaches the database: no prepare, no query.
- The read approves, declines, writes or appends anything: no audit row, no egress row, no state change.
- A page reads the whole table, or a single malformed row fails the page.
- `answerSource` returns a value outside the recorded enum.

## Approaches considered

1. **`audit.consentHistory` in the `audit` namespace** (chosen). The data is `audit_log`; the dispatcher already hands the handler the caller's kind; the namespace is already LAN-forbidden as a whole; and the three owner-gated `audit.*` proof reads are the nearest precedent.
2. **`hitl.history`.** Rejected: the `hitl` namespace is the delegation control surface (`delegate`, `revokeDelegation`, `listDelegations`, `pendingQueue`), and its dispatcher passes no caller kind, so the owner gate would need new plumbing for one method.
3. **`consent.history`.** Rejected: `consent.*` is the live prompt channel (`consent.request`, `consent.respond`), and a read there would sit beside the one method that approves.
4. **Extend `audit.list`** with a filter and a cursor. Rejected: it serves `action_json` to every kind and the renderer, and narrowing its audience or its shape breaks its callers.

Name: `consentHistory` is camelCase (`nimbus-ipc` naming), and avoids `decisions`, which is the implicit-ADR subsystem (`agents.decisions`, `decisions.*`).

Index alternatives:

- **No index.** Rejected: see The query plan; the cost grows with a table that is never pruned.
- **`(hitl_status, id)`.** Rejected: a temporary B-tree sort of every decided row per page.
- **Partial index on `(id)` where decided** (chosen).

## Design

### The method: `audit.consentHistory`

**Params**, all optional; an unknown key is `-32602`:

- `cursor: { id: number }`: return rows with an audit id strictly below `id`. A positive integer; any other shape, or another key inside it, is `-32602`. Absent: start from the newest row.
- `limit`: an integer 1 to 100, default 100 (`CONSENT_HISTORY_PAGE_MAX`). Out of range is `-32602`, never clamped.
- `sinceMs`, `untilMs`: non-negative integers, an inclusive window on `timestamp`; `untilMs < sinceMs` is `-32602`. Parsed by `audit-rpc.ts`'s existing `windowOf`, as `audit.listByDoor` does.
- `decision`: one of `approved`, `rejected`, `standing_approved`; anything else is `-32602`.

**Result:**

```ts
{
  decisions: Array<{
    auditId: number;          // audit_log.id
    actionType: string;       // audit_log.action_type, verbatim
    decision: "approved" | "rejected" | "standing_approved";
    answerSource: "human" | "auto" | "script" | "unknown" | "delegate" | "remote" | null;
    timestamp: number;        // ms since the epoch, as recorded
  }>;
  hasMore: boolean;
  nextCursor: { id: number } | null; // the last entry's auditId when hasMore, else null
}
```

Entries are ordered by `auditId` descending. A client pages by passing `nextCursor` back until it is null.

*(Builder's call: `auditId` rather than `id`, the name `OwnerApproval` and `LinkedActionRow` already use; `cursor` as an object and `hasMore` / `nextCursor`, the `audit.toolCalls` shape, so the later `index.queryItems` cursor can take the same form.)*

### Which rows

`hitl_status IN ('approved', 'rejected', 'standing_approved')`. *(Builder's call: `not_required` is excluded, as recommended. `standing_approved` is included: it is a decision the owner made in advance by creating the rule, and an editor that hid it would show an approved action as never having been decided.)* What the exclusion drops is stated in the bounds.

### The query: `audit/consent-history.ts` (new)

One fixed statement, run through a cached `db.query`:

```sql
SELECT id, action_type, hitl_status, timestamp,
       CASE WHEN json_valid(action_json)
            THEN json_extract(action_json, '$.answerSource') END AS answer_source
  FROM audit_log
 WHERE hitl_status IN ('approved','rejected','standing_approved')
   AND id < ?
   AND timestamp >= ? AND timestamp <= ?
   AND (? IS NULL OR hitl_status = ?)
 ORDER BY id DESC
 LIMIT ?
```

- The `IN` term is written exactly as in the index's `WHERE`, so SQLite proves the partial index applies. A decision filter is an extra `AND` term, never a replacement for the `IN`. A test pins the plan.
- The bounds are bound parameters (I9). An absent cursor binds `Number.MAX_SAFE_INTEGER`, an absent window `0` and `Number.MAX_SAFE_INTEGER`, an absent decision `NULL` to both placeholders. The limit binds `limit + 1`.
- `action_json` is read only inside SQLite, by `json_valid` and `json_extract` on the top-level `$.answerSource` path. The column is never selected, so it never reaches JavaScript. A nested `action.answerSource` inside the payload is not that path.
- **Narrowing.** In TypeScript, `answer_source` becomes the value only when it is a string in `RECORDED_ANSWER_SOURCES` (`human`, `auto`, `script`, `unknown`, `delegate`, `remote`), declared `satisfies readonly AnswerSource[]` so a new source is a compile-visible choice. Anything else, a number, `none` or a string a non-executor writer put there, becomes `null`. `hitl_status` is narrowed the same way to the three decisions; a row the `IN` admitted can only hold one of them.
- Exports: `CONSENT_HISTORY_PAGE_MAX = 100`, `RECORDED_ANSWER_SOURCES`, the `ConsentDecision` and `ConsentHistoryPage` types, and `readConsentHistory(db, query): ConsentHistoryPage`. It imports nothing from `ipc/`.

### The handler: `ipc/audit-rpc.ts`

`handleConsentHistory(params, ctx)`, registered as `"audit.consentHistory"` in `dispatchAuditRpc`'s map, in this order:

1. **The kind**, first, before the params are looked at: when `ctx.callerKind` is absent or `isOwnerReadKind` is false, throw `AuditRpcError(-32000, "ERR_AUDIT_CONSENT_HISTORY_FORBIDDEN_CLIENT: audit.consentHistory is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind")`. *(Builder's call: the ruling's typed `-32000`, matching `items.reviews`, rather than the untyped `-32001` of `requireProofCaller`, which is left as it is.)*
2. **The params:** `paramsObject`, the unknown-key check, then `cursor`, `limit`, `windowOf`, `decision`, each in its own small parser so no function passes complexity 15.
3. `ensureIndex(ctx)`, then `readConsentHistory(idx.rawDb, ...)`.

No dispatcher change: `tryDispatchAuditRpc` already routes every `audit.*` method with the caller's kind. The method is not a secret-carrying method (I62), is not demo-refused, and is served on a demo gateway like the other `audit.*` reads.

### Schema V114: the partial index

A new `index/audit-decision-v114-sql.ts`:

```sql
CREATE INDEX IF NOT EXISTS idx_audit_log_decision ON audit_log(id)
  WHERE hitl_status IN ('approved','rejected','standing_approved')
```

- Registered as `simpleStep(113, 114, AUDIT_DECISION_V114_DESCRIPTION, AUDIT_DECISION_V114_SQL)` in `index/migrations/runner.ts`, and `CURRENT_SCHEMA_VERSION` becomes 114. `IF NOT EXISTS` keeps the step re-runnable when a suite rewinds `user_version`.
- **No new table, no column, no backfill.** Building the index reads `audit_log` once at upgrade, in the step's transaction.
- **Write cost.** Only a decided row adds an index entry; `not_required` rows, the bulk of the table, add none.
- **A later table rebuild keeps it.** V87's rebuild snapshots every index of `audit_log` and re-creates it verbatim; a future rebuild that follows the same pattern carries this one.
- **`runner.ts` may not grow** (1129 lines, at baseline). The step adds an import and an array line, so `migrateIndexedV15ToV16` and its column probe (`llmModelsSyncStateHasContextWindowColumn`) move unchanged into `index/migrations/column-steps.ts`, the module for column-adding steps, as V113 moved V3→V4 and V4→V5. `runner.ts` shrinks and its baseline is lowered to the exact new count.

### Audience and reach

- **Local:** `cli`, `ui`, `editor` (`OWNER_READ_BY_KIND`). `unknown`, `mcp`, `http`, `chatops`, `fleet` and `push` are refused before any query.
- **LAN:** refused. The whole `audit` namespace is in `FORBIDDEN_OVER_LAN` (`ipc/lan-rpc.ts`). No code change; a test pins the method by name.
- **Renderer (I7):** not added. The desktop's audit panel already reads `audit.list`, `audit.getSummary`, `audit.verify` and `audit.export`, and needs nothing new. `ALLOWED_METHODS` stays at 141. The pin is in the gateway's `i07-tauri-allowlist.test.ts`, which parses the array; `gateway_bridge.rs` is at its file-size baseline (1201), so no Rust test line is added.
- **HTTP:** none. The local HTTP API gains no route.

### Invariants

- **I63.** The statement's "The sort (cost, the proof, drift, memory, scheduling and workflows)" paragraph gains `audit.consentHistory` among the reads served through `isOwnerReadKind`, refused with `-32000 ERR_AUDIT_CONSENT_HISTORY_FORBIDDEN_CLIENT` before the params and any query. "Wired at" names the handler. "Enforced by" names the new `security-invariants/i63-editor-kind-consent-history.test.ts`. The stated bounds gain one sentence: `audit.list`, `audit.export` and `audit.exportAll` are not kind-gated for any kind and return whole rows, `action_json` included, so the metadata-only shape of `audit.consentHistory` narrows what an owner read kind is *offered*, not what a local process can read. Triple rule: wiring, docs and test in one commit.
- **I5.** No statement change. Its Phase 8.5 paragraph gains one sentence naming `audit.consentHistory` as refused by the whole-namespace `audit` entry; `i05-lan-method-allowlist.test.ts` gains the pin.
- **I7.** No statement change. One sentence names `audit.consentHistory` as not renderer-callable; `i07-tauri-allowlist.test.ts` gains the pin by name, with the count unchanged at 141.
- **I4.** No change. The read reports what the gate recorded. The cap that can cut `answerSource` from a long row is an existing gap in I4's "each decision records its `answerSource`", recorded here as a stated bound and left for its own change.
- **I9, I14.** The query binds every value; the migration runs through `applySchemaStep` (`dbExec`).

No new invariant and no static rule: the slice adds a read under an existing gate and no trust boundary.

### Surfaces to update

- `packages/gateway/src/ipc/audit-rpc.ts`: the handler and its map entry.
- `docs/SECURITY-INVARIANTS.md`: I63, I5 and I7 as above.
- `docs/schema-reference.md`: a V114 section. `CLAUDE.md` and `GEMINI.md`: "schema V114" (`audit:status-drift`).
- `.claude/commands/nimbus-ipc.md`: an `audit.consentHistory` row in the `audit.*` table.
- `docs/architecture.md`: the line in the IPC catalogue's Audit block, and a short section under Phase 8.5.
- `docs/roadmap.md`: the sub-item of "Smaller reads for the editor", and the Phase 8.5 status line and phase-table row.
- `docs/CHANGELOG.md`: the entry.
- Not touched: Tauri `ALLOWED_METHODS`, `ipc/lan-rpc.ts`, the I13 route list, the dispatchers.

## Stated bounds

- **Decided rows only.** `not_required` rows are not returned. That includes the gateway's own discard of an unused change set (D43) and `hitl.delegate.answered`, this gateway's answer as a delegate to another peer's request.
- **`approved` and `rejected` are as recorded.** Many gates write them, and some `rejected` rows record that nobody was asked (a structural refusal, a disconnect, an orphaned session closed at boot). `answerSource: null` is the client's signal that no answer source was recorded.
- **`answerSource` is `null`** for rows written before SA1 (2026-11-11, schema V87); for rows no prompt decided, every `standing_approved` row included; for rows written by gates other than the executor's; for a value outside the recorded enum; and for any row whose `action_json` hit the 4096-character cap, because the source comes after the action body and the cut row is not valid JSON. A long action (a long email, a big commit message) therefore reads `null` even when a person answered it.
- **`answerSource` is client-reported** for `human`, `auto` and `script`, as SA1 already states. It is evidence, never authority.
- **`actionType` is returned verbatim.** For a user MCP server or an extension it is `<serviceId>.<tool>`, with the tool name chosen by that server's author.
- **Newest first by audit id, windowed by timestamp.** If the wall clock stepped back, timestamp order and id order can disagree; the cursor follows ids, so no row is skipped or repeated between pages.
- **A filter that matches little scans the decision index.** A window or `decision` filter matching nothing reads every decided row below the cursor: bounded by the number of decisions ever made, not by the size of the table.
- **No pending requests and no `requestId`.** A request appears once decided, and cannot be matched to the live event it raised.
- **Upgrade cost.** V114 reads `audit_log` once to build the index.
- **`audit.list` and `audit.export` stay unrestricted** (see I63's stated bounds).
- The typed client method ships separately, in `nimbus-client`.

## Tests the plan must carry

- `editor`, `cli` and `ui` are served. `unknown`, `mcp`, `http`, `chatops`, `fleet` and `push` get `-32000` `ERR_AUDIT_CONSENT_HISTORY_FORBIDDEN_CLIENT`, with the database never prepared against or queried, and before the params are validated (invalid params from a refused kind still get the kind error). An absent `callerKind` is refused the same way.
- `not_required` rows never appear; `approved`, `rejected` and `standing_approved` rows do.
- Each entry has exactly the keys `auditId`, `actionType`, `decision`, `answerSource` and `timestamp`. A sentinel string planted in a row's payload appears nowhere in the serialized result.
- `answerSource` reads `human`, `delegate` and `remote` from executor-shaped rows. It is `null` for a row with no key, for a cut row ending `…[truncated]` (the page still returns), for `none`, for an unknown string and for a number, and a nested `action.answerSource` is not read.
- Paging: newest first; a page of `limit` with `hasMore` and `nextCursor` set to the last entry's id; following the cursor gives the next page with no overlap and no gap; the last page has `hasMore: false` and `nextCursor: null`; the default page is 100.
- Filters: `sinceMs` and `untilMs` are inclusive; `decision` narrows to one status.
- Invalid params are `-32602`: an unknown key, a `limit` of 0 or 101 or a non-integer, `untilMs < sinceMs`, a negative or non-integer bound, an unknown `decision`, a `cursor` that is not an object, has a non-positive or non-integer `id`, or carries another key.
- The query plan, for the plain, cursor, window and decision variants, uses `idx_audit_log_decision` and never `TEMP B-TREE`.
- V114: a fresh database at 114 has `idx_audit_log_decision` with its `WHERE`; a database at 113 with rows upgrades and the read uses the index; rewinding `user_version` to 113 and re-running is a no-op; `CURRENT_SCHEMA_VERSION` is 114 and equals the highest registered step; V15→V16 still adds `sync_state.context_window_tokens` after its move.
- The read writes nothing: the `audit_log` row count and the newest row hash are unchanged after a call.
- I5: `checkLanMethodAllowed("audit.consentHistory", …)` throws `ERR_METHOD_NOT_ALLOWED` with and without a write grant.
- I7: `audit.consentHistory` is not an entry of `ALLOWED_METHODS`, whose count stays 141.
- A source pin: the kind check is the first statement of the handler, before `paramsObject` (normalise `\r\n` before matching).

## Left to the builder

- Exact helper names inside `audit/consent-history.ts` and the handler's parsers.
- Whether the handler tests extend `ipc/audit-rpc.test.ts` or sit in a sibling file.
- The V114 description string.
