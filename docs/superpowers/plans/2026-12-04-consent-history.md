# A history of consent decisions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the editor read what the owner decided before it connected. One owner-only IPC read, `audit.consentHistory`, returns the decided rows of `audit_log` newest first, with a cursor, as metadata only: audit id, action type, decision, answer source and timestamp. The four existing `audit.*` reads that return payload content (`audit.list`, `audit.export`, `audit.exportAll`, `audit.toolCalls`) are served to the owner read kinds only (owner ruling 2026-12-04), and every in-repo caller keeps working.

**Architecture:**

- **The index.** Schema V114 adds a partial index on `audit_log(id)` over the decided rows, so a page is read in order and never scans the table.
- **The read.** A new `audit/consent-history.ts` runs one fixed statement. It extracts `answerSource` inside SQLite behind `json_valid`, so `action_json` never reaches JavaScript, and narrows it to the recorded enum.
- **The method.** `audit.consentHistory` in `ipc/audit-rpc.ts`, refused to every kind but `cli`, `ui` and `editor` before the params and any query (I63). LAN-forbidden by the existing `audit` namespace entry (I5); not renderer-callable (I7).
- **The existing reads (step 1 of 2).** One gate, `requireAuditOwnerReader`, first in `audit.list` (moved into `audit-rpc.ts` from its `server.ts` switch arm), `audit.export`, `audit.exportAll` and `audit.toolCalls`:
  - owner kinds are served;
  - a declared non-owner kind is refused;
  - an undeclared connection is served and logs one deprecation warning per connection per method.

  The CLI declares `cli` before its two reads; the desktop already declares `ui`. Step 2, refusing undeclared connections, waits for a client release and is a roadmap item.

**Tech Stack:** Bun, TypeScript (strict), bun:sqlite, `bun test`, Biome.

**Spec:** `docs/superpowers/specs/2026-12-04-consent-history-design.md`. The spec is the authority. Every task reads the spec section it names before starting.

## Global Constraints

**The result.**

- `{ decisions, hasMore, nextCursor }`. Each entry has exactly `auditId`, `actionType`, `decision` (`approved` | `rejected` | `standing_approved`), `answerSource` (`human` | `auto` | `script` | `unknown` | `delegate` | `remote` | `null`) and `timestamp`.
- `nextCursor` is `{ id: <last auditId> }` when `hasMore`, else `null`. Rows are fetched as `limit + 1`.
- Nothing else from `action_json`, ever: no payload, target, reason, prompt, rule id, session id or confirm outcome.

**The rows.** `hitl_status IN ('approved','rejected','standing_approved')`, written in the query exactly as in the index's `WHERE`. A `decision` filter is an added `AND` term, never a replacement. `not_required` is never returned.

**`action_json` stays in SQLite.** The column is never selected. The query reads only `CASE WHEN json_valid(action_json) THEN json_extract(action_json, '$.answerSource') END`. A bare `json_extract` throws on a row cut at the 4096-character cap, so the guard is not optional. In TypeScript the value is kept only when it is a string in `RECORDED_ANSWER_SOURCES`; anything else is `null`.

**The params.** `cursor: { id }` (a positive integer, no other key), `limit` 1..100 (default 100, never clamped), `sinceMs` / `untilMs` (inclusive, through the existing `windowOf`), `decision`. Every other key, and every bad value, is `-32602`.

**The gate.**

- One helper in `ipc/audit-rpc.ts`, `requireAuditOwnerReader(ctx, method, undeclared: "warn" | "refuse")`, an ordered decision:
  1. `ctx.callerKind` absent: refuse;
  2. `isOwnerReadKind(ctx.callerKind)`: serve;
  3. `ctx.callerKind === "unknown"` with `"warn"`: `ctx.onUndeclaredRead?.(method)`, then serve;
  4. otherwise: throw `AuditRpcError(-32000, "ERR_AUDIT_FORBIDDEN_CLIENT: <method> is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind")`.
- **"Undeclared" means `callerKind === "unknown"`.** `ClientKindStore.get` answers `"unknown"` for a connection that never declared, and `declare` stores `"unknown"` for an unrecognised string. Absent `callerKind` (an in-process call with no kind) is refused, fail closed.
- It is the first statement of `audit.consentHistory` (`"refuse"`) and of `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` (`"warn"`): before `paramsObject` or any param parsing, before `ensureIndex` and before any prepare.
- **The warning.** `ipc/server/undeclared-audit-reads.ts` (new) holds the fixed string `UNDECLARED_AUDIT_READ_WARNING(method)` and `createUndeclaredAuditReads(warn)` → `{ note(clientId, method), forget(clientId) }`, which warns once per `(clientId, method)`.
  - `server.ts` builds one per server. Its default `warn` is a module-level `pino` logger's `warn({ method }, line)`; `CreateIpcServerOptions.auditDeprecationWarn` is the test seam.
  - `server.ts` exposes it as `ServerCtx.noteUndeclaredAuditRead`, and calls `forget(cid)` beside `clientKinds.forget(cid)`.
  - `tryDispatchAuditRpc` passes `onUndeclaredRead`.
  - The line carries the method and the fixed text only: no client id, no params, no row.
- `requireProofCaller` (`-32001`, the three proof reads) is not changed. `audit.verify` and `audit.getSummary` stay ungated: they return no payload.
- The kind is declared, not proven. Every doc line that names the gate says so.

**No write.** The read appends no audit row and no egress row, and changes no state. No dispatcher (`core-rpcs.ts`, `phase4-router.ts`), LAN, renderer or HTTP change; `GET /v1/audit` is untouched.

**The gated reads keep their shape.** `audit.list` moved into `audit-rpc.ts` keeps its exact owner-kind behaviour: a non-number `limit` is 100, a number is floored and clamped to 1..1000, and with no index the answer is `[]`. Results of all four are byte-for-byte what they were.

**Callers.** Every in-repo caller that reads one of the four is fixed in Task 4 (spec, What the code says, the callers table). The e2e reads go through a new owner helper on their own connection, so no existing e2e connection changes kind. nimbus-vscode's Audit sidebar, outside this repo, is a stated breaking change named in the CHANGELOG.

**Triple rule.** Each gate's I63 text, its tests and its wiring land in one commit:

- Task 3: `audit.consentHistory`, the I63 text naming it, the I5 and I7 sentences, `security-invariants/i63-editor-kind-audit-reads.test.ts` (created) and the pins in `i05-lan-method-allowlist.test.ts` and `i07-tauri-allowlist.test.ts`;
- Task 4: the four existing reads, the I63 text naming them (and the widened "a declared kind is believed" bound), and their cases added to `i63-editor-kind-audit-reads.test.ts`.

**Schema.**

- V114 is `simpleStep(113, 114, …)` over `index/audit-decision-v114-sql.ts`. The file name must end `-v114-sql.ts`: `audit:status-drift` compares `CURRENT_SCHEMA_VERSION` with the highest such file.
- `CREATE INDEX IF NOT EXISTS`, so a rewound suite re-runs it. No table, no column, no backfill.
- If another branch takes V114 first, renumber at rebase.

**File-size baselines** (`docs/structure-audit/file-size-baseline.json`) are never raised.

- A shrunk baselined file has its baseline lowered to its exact count.
- An unbaselined file fails at 500 lines.
- **No headroom:**
  - `packages/gateway/src/index/migrations/runner.ts` (1129, at baseline). It must shrink: `migrateIndexedV15ToV16` and `llmModelsSyncStateHasContextWindowColumn` move to `column-steps.ts`;
  - `packages/gateway/src/index/migrations/runner.test.ts` (1122, at baseline) and `packages/gateway/src/index/local-index.ts` (1082, at baseline): edited in place only, one number each;
  - `packages/ui/src-tauri/src/gateway_bridge.rs` (1201, at baseline): not touched; the I7 pin is in the gateway test;
  - `packages/gateway/src/security-invariants/i63-editor-kind.test.ts` (494, unbaselined, 6 lines left): not touched; the I63 tests go in a new file;
  - `packages/gateway/src/ipc/server/inline-handlers.ts` (512, at baseline): shrinks when `rpcAuditList` is deleted; lower its baseline exactly;
  - `packages/gateway/src/ipc/server/server.test.ts` (996, at baseline): its `audit.list` switch-arm test is rewritten in place, with no growth;
  - `packages/gateway/test/e2e/user-mcp.e2e.test.ts` (1273, at baseline) and `packages/gateway/test/e2e/registry-acceptance.e2e.test.ts` (555, at baseline): each multi-line `client.call(... "audit.list" ...)` becomes one helper call, which pays for the import; neither file may grow.
- Headroom (all unbaselined, limit 500):
  - gateway: `index/migrations/column-steps.ts` 179, `ipc/audit-rpc.ts` 310 (the five gated handlers and the new one must fit; split the consent-history parsers into `ipc/audit-consent-history-params.ts` if it nears 500), `ipc/audit-rpc.test.ts` 237, `ipc/audit-rpc.edges.test.ts` 147, `ipc/audit-toolcalls-rpc.test.ts` 216, `ipc/server/server.ts` 382, `ipc/server/dispatchers-happy-paths.test.ts` 216, `security-invariants/i05-lan-method-allowlist.test.ts` 430, `security-invariants/i07-tauri-allowlist.test.ts` 258, `test/e2e/gateway-bind-first.e2e.test.ts` 393;
  - CLI: `packages/cli/src/commands/audit.ts` 400, `audit.test.ts` 383, `audit-door.test.ts` 378.

**Cross-platform.** LF line endings in every file. No path or newline assumptions; source pins normalise `\r\n`.

**Coverage.** Per-file floors on CI Linux: 85% lines and 80% branches for every new or touched source file, `audit/consent-history.ts`, `index/audit-decision-v114-sql.ts`, `ipc/audit-rpc.ts` and `packages/cli/src/commands/audit.ts` included. Every parser's refusal arm, the `null` narrowing of each bad `answerSource` shape, the absent-`callerKind` refusal and the last-page branch must each be exercised.

**Sonar.** Cognitive complexity ≤15 per function; no `.sort` inside an expression; no comparator-less `.sort`; no `NOSONAR`.

**CodeQL.** No host-literal substring or regex checks in tests.

**Gates**, run from the worktree root (`C:/gitrep/Nimbus-wt-consent`):

- the tests next to the files the task touches, `cd packages/gateway && bun test <paths>` (or `cd packages/cli && bun test <paths>`);
- `cd packages/gateway && bun test src/security-invariants/`, every task, because `preflight:fast` runs no bun test suites;
- `bun run typecheck`;
- `bun run preflight:fast` (expected output `preflight PASSED`);
- `bunx markdownlint-cli2` on every changed Markdown file.

**Never run whole-repo `bun test`.** The full suite is `bun run test`, in Task 5 only.

## Review Focus

1. **Nothing from the payload.** No query selects `action_json`; a sentinel in a row's payload never appears in a result; `answerSource` is only ever a recorded enum value or `null`. Pinned in Tasks 2 and 3.
2. **The kind gate is first.** A refused kind never prepares a statement, and gets the kind error even with invalid params. Pinned in Task 3 by behaviour and by a source-order pin.
3. **A cut row cannot fail a page.** A row ending `…[truncated]` reads `answerSource: null` and the page returns. Pinned in Task 2.
4. **The index is used and no page sorts.** `EXPLAIN QUERY PLAN` names `idx_audit_log_decision` and no `TEMP B-TREE` for every variant. Pinned in Task 2.
5. **`runner.ts` shrinks and its baseline is lowered exactly.** Pinned in Task 1 by `bun run audit:file-size`.
6. **Step 1 exactly.** After Task 4, `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` refuse `mcp` (and the internal kinds) before any prepare. They serve `unknown` with one warning per connection per method, never one per call. `audit.consentHistory` refuses `unknown`. `server.ts` has no `audit.list` arm left to bypass the gate. Pinned in Task 4.
7. **The warning leaks nothing.** The logged line is exactly `UNDECLARED_AUDIT_READ_WARNING(method)`, with no client id, param or row content, and the per-connection state is forgotten on disconnect. Pinned in Task 4.
8. **No in-repo caller breaks.** The CLI declares `cli` before both reads; the desktop declares `ui`; the e2e and unit tests read as an owner. Pinned in Task 4, and by the full `bun run test` in Task 5.

---

### Task 1: Schema V114, the decision index

**Spec:** Design → Schema V114; What the code says → The query plan.

**Files:**

- Create (under `packages/gateway/src`):
  - `index/audit-decision-v114-sql.ts`: `AUDIT_DECISION_V114_SQL` (the one `CREATE INDEX IF NOT EXISTS idx_audit_log_decision ON audit_log(id) WHERE hitl_status IN ('approved','rejected','standing_approved')`) and `AUDIT_DECISION_V114_DESCRIPTION`, with a header comment that the read's query must repeat the `IN` term byte for byte (the V112 precedent);
  - `index/migrations/runner-v114.test.ts`.
- Modify:
  - `packages/gateway/src/index/migrations/runner.ts`: import the two constants; add `simpleStep(113, 114, AUDIT_DECISION_V114_DESCRIPTION, AUDIT_DECISION_V114_SQL)` after the V113 entry; move `migrateIndexedV15ToV16` and `llmModelsSyncStateHasContextWindowColumn` out, unchanged, and import `migrateIndexedV15ToV16` from `./column-steps.ts`; drop the V16 SQL imports that no longer have a user here;
  - `packages/gateway/src/index/migrations/column-steps.ts`: the moved function and probe, exported, with the V16 SQL imports;
  - `packages/gateway/src/index/local-index.ts`: `CURRENT_SCHEMA_VERSION = 114`;
  - `packages/gateway/src/index/migrations/runner.test.ts`: the `CURRENT_SCHEMA_VERSION is 113` test becomes 114, in place;
  - `docs/structure-audit/file-size-baseline.json`: lower `runner.ts` to its exact new count;
  - `docs/schema-reference.md`: a `## V114 — the audit decision index (Phase 8.5, consent history, 2026-12-04)` section above V113: the index, why partial, its write cost, no backfill, and the upgrade's one read of `audit_log`;
  - `CLAUDE.md` and `GEMINI.md`: "schema V114".

**Interfaces:**

- Produces `AUDIT_DECISION_V114_SQL: string` and `AUDIT_DECISION_V114_DESCRIPTION: string`.
- Produces `migrateIndexedV15ToV16(db: Database, now: number): void`, exported from `column-steps.ts` with its behaviour unchanged.
- Nothing reads the index until Task 2, so this task changes no runtime behaviour beyond the migration.

Steps:

- [ ] **Step 1: Write the failing tests** in `runner-v114.test.ts`, in the style of `runner-v113.test.ts`:
  - `"the schema constant and the registered chain reach 114"`;
  - `"a fresh DB at 114 has idx_audit_log_decision on id, partial over the three decided statuses"` (`PRAGMA index_info` is `["id"]`; the stored `sql`, whitespace-collapsed, contains the `WHERE hitl_status IN (...)` term);
  - `"a DB at 113 with audit rows upgrades to 114 and indexes only the decided rows"` (seed `approved`, `rejected`, `standing_approved` and `not_required` rows; `SELECT COUNT(*) FROM audit_log INDEXED BY idx_audit_log_decision WHERE hitl_status IN (...)` is 3);
  - `"rewinding user_version to 113 and re-running is a no-op"`;
  - `"V15→V16 still adds sync_state.context_window_tokens after the move"`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/index/migrations/runner-v114.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Files block, and write the V114 section and the two status lines.
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/index/migrations/ src/security-invariants/`;
  - `bun run audit:file-size` (expected: pass, with `runner.ts` below 1129);
  - `bun run audit:status-drift` and `bun run audit:doc-refs`;
  - `bunx markdownlint-cli2 docs/schema-reference.md CLAUDE.md GEMINI.md`;
  - `bun run typecheck` and `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): schema V114, a partial index over audit_log's decided rows`.

---

### Task 2: The read, `audit/consent-history.ts`

**Spec:** Design → Which rows; The query. Anti-goals.

**Files:**

- Create: `audit/consent-history.ts` and `audit/consent-history.test.ts`, both under `packages/gateway/src`.

**Interfaces:**

- Produces, in `consent-history.ts`:
  - `CONSENT_HISTORY_PAGE_MAX = 100`;
  - `RECORDED_ANSWER_SOURCES = ["human", "auto", "script", "unknown", "delegate", "remote"] as const satisfies readonly AnswerSource[]`;
  - `type ConsentDecisionStatus = "approved" | "rejected" | "standing_approved"`;
  - `interface ConsentDecision { readonly auditId: number; readonly actionType: string; readonly decision: ConsentDecisionStatus; readonly answerSource: (typeof RECORDED_ANSWER_SOURCES)[number] | null; readonly timestamp: number }`;
  - `interface ConsentHistoryPage { readonly decisions: readonly ConsentDecision[]; readonly hasMore: boolean; readonly nextCursor: { readonly id: number } | null }`;
  - `interface ConsentHistoryQuery { readonly beforeId?: number; readonly sinceMs?: number; readonly untilMs?: number; readonly decision?: ConsentDecisionStatus; readonly limit: number }`;
  - `readConsentHistory(db: Database, q: ConsentHistoryQuery): ConsentHistoryPage`. It assumes validated input (the handler validates), binds `limit + 1`, and maps each row through small named narrowing helpers.
- Imports `AnswerSource` from `engine/types.ts` as a type only, and nothing from `ipc/`.
- Inert until Task 3 registers the method.

Steps:

- [ ] **Step 1: Write the failing tests** in `consent-history.test.ts`, on a real in-memory database migrated with `runIndexedSchemaMigrations(db, 114)`, rows inserted with executor-shaped `action_json` (`{"action":{…},"answerSource":"human"}`):
  - `"returns approved, rejected and standing_approved rows and never not_required"`;
  - `"each entry has exactly auditId, actionType, decision, answerSource and timestamp"`;
  - `"a sentinel in a row's payload appears nowhere in the result"`;
  - `"answerSource reads human, delegate and remote"`;
  - `"answerSource is null for a missing key, none, an unknown string and a number"`;
  - `"a row cut at the cap (…[truncated]) reads answerSource null and the page still returns"`;
  - `"a nested action.answerSource is not read"`;
  - `"newest first; a full page sets hasMore and nextCursor to the last auditId"`;
  - `"following nextCursor gives the next page with no overlap and no gap, and the last page has hasMore false and nextCursor null"`;
  - `"sinceMs and untilMs are inclusive"`;
  - `"decision narrows to one status"`;
  - `"the plan uses idx_audit_log_decision and no TEMP B-TREE for the plain, cursor, window and decision variants"` (`EXPLAIN QUERY PLAN` over the module's exported statement text, or a test seam that returns it);
  - `"the read writes nothing: audit_log's count and newest row_hash are unchanged"`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/audit/consent-history.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per the Interfaces block. The statement is the spec's, with the `IN` term byte-equal to the V114 index's.
- [ ] **Step 4: Run them**, plus `cd packages/gateway && bun test src/audit/ src/security-invariants/`, `bun run typecheck` and `bun run preflight:fast`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): read the consent history from audit_log, metadata only`.

---

### Task 3: `audit.consentHistory`, and I63, I5 and I7

**Spec:** Design → The method; The handler; Audience and reach; Invariants.

**Files:**

- Create (under `packages/gateway/src`):
  - `security-invariants/i63-editor-kind-audit-reads.test.ts` (Task 4 adds the four existing reads to it);
  - `ipc/audit-rpc-consent-history.test.ts` (or extend `ipc/audit-rpc.test.ts`, 237 lines, if it stays under 500).
- Modify:
  - `packages/gateway/src/ipc/audit-rpc.ts`: `requireAuditOwnerReader(ctx, method, undeclared)` (only the `"refuse"` arm is used yet; Task 4 adds the `"warn"` callers, and its test covers both arms), `handleConsentHistory`, its parsers (`parseCursor`-style helpers named for this method, so `audit.toolCalls`' parsers are not touched), and `"audit.consentHistory": handleConsentHistory` in `dispatchAuditRpc`;
  - `packages/gateway/src/security-invariants/i05-lan-method-allowlist.test.ts`: one test;
  - `packages/gateway/src/security-invariants/i07-tauri-allowlist.test.ts`: one test, parsing `ALLOWED_METHODS` as the `items.*` test does;
  - `docs/SECURITY-INVARIANTS.md`:
    - I63: the method in "The sort (cost, the proof, …)" with `-32000 ERR_AUDIT_FORBIDDEN_CLIENT`, `requireAuditOwnerReader` in "Wired at", the new test in "Enforced by". No stated-bound sentence about `audit.list` / `audit.export` being open (the second ruling removed it; Task 4 closes them);
    - I5: one sentence in its Phase 8.5 paragraph;
    - I7: one sentence;
  - `.claude/commands/nimbus-ipc.md`: an `audit.consentHistory` row in the `audit.*` table (params, result, owner read kinds with `-32000 ERR_AUDIT_FORBIDDEN_CLIENT`, LAN-forbidden, not on the Tauri allowlist, no side effects).

**Interfaces:**

- Consumes `readConsentHistory`, `CONSENT_HISTORY_PAGE_MAX` (Task 2) and `windowOf` / `paramsObject` / `ensureIndex` (already in `audit-rpc.ts`).
- Produces the IPC method `audit.consentHistory(params?) -> ConsentHistoryPage`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `i63-editor-kind-audit-reads.test.ts`, through `dispatchAuditRpc` with a real migrated `LocalIndex` (or its `rawDb`, as the other `audit.*` tests build it):
    - `"editor, cli and ui are served audit.consentHistory"`;
    - `"unknown, mcp, http, chatops, fleet and push are refused with -32000 before the database is prepared against"` (`spyOn` the database's `query` and `prepare`, both called 0 times);
    - `"an absent callerKind is refused the same way"`;
    - `"a refused kind gets the kind error even with invalid params"`;
    - a source pin: `"the kind check is the first statement of handleConsentHistory, before paramsObject"` (normalise `\r\n` before matching).
  - The handler test file:
    - `"an unknown param key is -32602"`;
    - `"limit 0, 101 and 1.5 are -32602; absent is 100"`;
    - `"untilMs below sinceMs, a negative bound and a non-integer bound are -32602"`;
    - `"an unknown decision is -32602"`;
    - `"a cursor that is not an object, has a non-positive or non-integer id, or carries another key is -32602"`;
    - `"a valid call returns { decisions, hasMore, nextCursor } and pages with nextCursor"`;
    - `"the index-unavailable case is -32603"`.
  - `i05-lan-method-allowlist.test.ts`: `"audit.consentHistory is refused over LAN"`, with and without a write grant.
  - `i07-tauri-allowlist.test.ts`: `"audit.consentHistory is not renderer-callable"`, by name, with the count still 141.
- [ ] **Step 2: Run them.** Expected: FAIL (the I5 and I7 pins pass from the start, by design, since neither surface changes; they guard a later addition).
- [ ] **Step 3: Implement**, and write the I63, I5 and I7 text and the skill row (triple rule: wiring, docs and test in this commit).
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/ipc/audit-rpc src/audit/ src/security-invariants/`;
  - `bun run audit:status-drift` and `bun run audit:doc-refs`;
  - `bunx markdownlint-cli2 docs/SECURITY-INVARIANTS.md .claude/commands/nimbus-ipc.md`;
  - `bun run typecheck` and `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): audit.consentHistory — the owner's consent decisions for the editor (I63)`.

---

### Task 4: Gate `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` to owner kinds, and fix their callers

**Spec:** Owner rulings → Second ruling; What the code says → the `audit.*` table and the callers table; Design → Gating the payload-bearing reads; Invariants (I63); Stated bounds.

**Files:**

- Create (under `packages/gateway`):
  - `test/helpers/owner-audit-read.ts`: `readAuditAsOwner(socketPath: string, limit: number): Promise<unknown[]>`. It opens its own connection, sends `session.declareKind { kind: "cli" }`, calls `audit.list { limit }` and closes in a `finally`. It reuses the e2e files' connection style (NDJSON over the socket, or the named pipe on Windows); the exact client is the builder's call.
- Modify:
  - `packages/gateway/src/ipc/audit-rpc.ts`:
    - `onUndeclaredRead?: (method: string) => void` on `AuditRpcContext`;
    - `requireAuditOwnerReader(ctx, method, "warn")` as the first statement of `handleAuditExport`, which takes the method name so `audit.export` and `audit.exportAll` each name themselves, and of `handleAuditToolCalls`, before `parseToolCallsParams`;
    - a new `handleAuditList` with the exact limit and no-index behaviour of `rpcAuditList`, registered as `"audit.list"`;
  - `packages/gateway/src/ipc/server/server.ts`: delete the `case "audit.list"` arm and the `rpcAuditList` import;
  - `packages/gateway/src/ipc/server/inline-handlers.ts`: delete `rpcAuditList`;
  - `docs/structure-audit/file-size-baseline.json`: lower `inline-handlers.ts` to its exact new count;
  - `packages/cli/src/commands/audit.ts`: `await declareCliClientKind(client)` as the first line of `runAuditList` and `runAuditExport` (the import exists);
  - CLI tests: `packages/cli/src/commands/audit.test.ts` and `audit-door.test.ts` expect `session.declareKind { kind: "cli" }` before `audit.list` / `audit.exportAll`. The mock answers it.
  - Gateway unit tests, owner callers made explicit:
    - `ipc/audit-rpc.test.ts`, `ipc/audit-rpc.edges.test.ts` and `ipc/audit-toolcalls-rpc.test.ts` (its `indexCtxFromDb` helper) pass `callerKind: "cli"`;
    - `ipc/server/dispatchers-happy-paths.test.ts`'s `audit.exportAll` case uses a `makeCtx` whose `getClientKind` returns `"cli"`;
  - `ipc/server/undeclared-audit-reads.ts` (new, under `packages/gateway/src`): the fixed string and the once-per-connection-per-method tracker;
  - `packages/gateway/src/ipc/server/context.ts`: `noteUndeclaredAuditRead(clientId: string, method: string): void` on `ServerCtx`;
  - `packages/gateway/src/ipc/server/options.ts`: optional `auditDeprecationWarn?: (method: string, line: string) => void`;
  - `packages/gateway/src/ipc/server/server.ts`: build the tracker, expose `noteUndeclaredAuditRead`, `forget` on disconnect;
  - `packages/gateway/src/ipc/server/dispatchers/core-rpcs.ts`: `tryDispatchAuditRpc` passes `onUndeclaredRead: (m) => ctx.noteUndeclaredAuditRead(clientId, m)`;
  - every test `makeCtx` / `ServerCtx` fake gains a no-op `noteUndeclaredAuditRead` (typecheck finds them);
  - `packages/gateway/src/ipc/server/server.test.ts`: the test `"audit.list reaches rpcAuditList through the switch arm"` becomes, in place and with no growth, `"audit.list from an undeclared socket is still served through the audit dispatcher"`, asserting a `result` array;
  - `ipc/server/audit-undeclared-reads.test.ts` (new, under `packages/gateway/src`): the four step-1 cases through the real IPC server (below), since `server.test.ts` is at baseline;
  - Gateway e2e tests: every `audit.list` read in `test/e2e/user-mcp.e2e.test.ts`, `registry-acceptance.e2e.test.ts` and `gateway-bind-first.e2e.test.ts` goes through `readAuditAsOwner(paths.socketPath, n)`, or for `gateway-bind-first` a `session.declareKind` raw call on a fresh client. No existing connection in those files changes kind, and the two baselined files do not grow;
  - `security-invariants/i63-editor-kind-audit-reads.test.ts` (under `packages/gateway/src`, created in Task 3): the four reads;
  - `docs/SECURITY-INVARIANTS.md` I63:
    - "The sort (cost, the proof, …)": `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` beside `audit.consentHistory`, all through `requireAuditOwnerReader`, a declared non-owner kind refused with `-32000 ERR_AUDIT_FORBIDDEN_CLIENT`; for the four, an undeclared connection served and warned once per connection per method; `audit.verify` and `audit.getSummary` named as open to every kind, with no payload;
    - "Wired at": `undeclared-audit-reads.ts` and the `server.ts` wiring beside `requireAuditOwnerReader`;
    - "Enforced by": the four reads' cases and `audit-undeclared-reads.test.ts`;
    - "Stated bounds": the "a process that declares `editor` is believed" sentence widens to every declared kind (honesty, not authorization), and the step-1 caveat is added: until the `@nimbus-dev/client` release that adds `session.declareKind` and a nimbus-vscode release that declares `editor`, an undeclared local process can still read payloads through the four reads, with a warning in the log;
  - `.claude/commands/nimbus-ipc.md`: the `audit.*` table heading ("read-only; CLI-only" becomes "read-only; payload reads served to `cli` / `ui` / `editor` only"); the gate on the `audit.exportAll` and `audit.toolCalls` rows; new `audit.list` and `audit.export` rows (the table has none today).

**Interfaces:**

- Consumes `requireAuditOwnerReader` (Task 3).
- Produces `handleAuditList` in the audit map, and `readAuditAsOwner` for e2e tests.
- Removes `rpcAuditList` and the `audit.list` switch arm.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `i63-editor-kind-audit-reads.test.ts`, for each of `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls`:
    - `"<method>: editor, cli and ui are served"`;
    - `"<method>: mcp, http, chatops, fleet, push and an absent callerKind get -32000 ERR_AUDIT_FORBIDDEN_CLIENT before the database is prepared against, with no warning"`;
    - `"<method>: unknown is served the same result and onUndeclaredRead is called with the method"`;
    - `"audit.consentHistory refuses unknown and calls no onUndeclaredRead"`;
    - `"<method>: a refused kind gets the kind error even with invalid params"` (`audit.toolCalls { limit: 0 }`, `audit.list { limit: "x" }`);
    - a source pin: `"requireAuditOwnerReader is the first statement of handleAuditList, handleAuditExport and handleAuditToolCalls"` (normalise `
`);
    - `"audit.verify and audit.getSummary still answer unknown and mcp; the three proof reads still refuse with -32001"`;
    - `"server.ts has no audit.list arm and inline-handlers.ts no rpcAuditList"` (a source pin, comments stripped).
  - In `ipc/audit-rpc.test.ts`: `"audit.list keeps its limit handling for an owner kind: a non-number is 100, a number is floored and clamped to 1..1000, and no index answers []"`.
  - In `server.test.ts`: the rewritten undeclared-socket test (served).
  - `audit-undeclared-reads.test.ts`, through the real IPC server with `auditDeprecationWarn` captured, for `audit.list`:
    - `"a socket that declared cli is served and nothing is warned"`;
    - `"a socket that declared mcp is refused with -32000 before any query, and nothing is warned"`;
    - `"an undeclared socket is served and warned exactly once, with the fixed string"`;
    - `"a second audit.list from the same undeclared socket is served and not warned again"`;
    - `"another undeclared socket is warned once of its own, and the same socket is warned once for audit.toolCalls"`.
  - In `undeclared-audit-reads.test.ts` (unit): `"note warns once per (clientId, method)"`, `"forget clears a connection's state"` and `"the line is exactly UNDECLARED_AUDIT_READ_WARNING(method) and holds no client id"`.
  - CLI: `"nimbus audit declares cli before audit.list"`, `"nimbus audit export declares cli before audit.exportAll"` and `"a failed declaration does not stop the read"`.
- [ ] **Step 2: Run them.** `cd packages/gateway && bun test src/security-invariants/i63-editor-kind-audit-reads.test.ts src/ipc/audit-rpc.test.ts src/ipc/server/server.test.ts` and `cd packages/cli && bun test src/commands/audit.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, fix every caller in the Files block, and write the I63 text and the skill rows (triple rule: wiring, docs and test in this commit).
- [ ] **Step 4: Run them**, plus:
  - `cd packages/gateway && bun test src/ipc/audit-rpc src/ipc/audit-toolcalls-rpc.test.ts src/ipc/server/ src/security-invariants/`;
  - `cd packages/gateway && bun test test/e2e/user-mcp.e2e.test.ts test/e2e/registry-acceptance.e2e.test.ts test/e2e/gateway-bind-first.e2e.test.ts`;
  - `cd packages/cli && bun test src/commands/audit`;
  - `cd packages/ui && bun test test/ipc test/pages/settings` (the desktop's callers are unchanged and must stay green);
  - a repo-wide grep for `audit.list`, `audit.export`, `audit.exportAll`, `audit.toolCalls` and the client's `auditList` / `auditToolCalls`, confirming that no caller outside the callers table has appeared;
  - `bun run audit:file-size` (expected: pass, with `inline-handlers.ts` below 512 and `user-mcp.e2e.test.ts` / `registry-acceptance.e2e.test.ts` not above baseline);
  - `bun run audit:status-drift` and `bun run audit:doc-refs`;
  - `bunx markdownlint-cli2 docs/SECURITY-INVARIANTS.md .claude/commands/nimbus-ipc.md`;
  - `bun run typecheck` and `bun run preflight:fast`.

  Expected: PASS.
- [ ] **Step 5: Commit** `feat(gateway): refuse audit.list, audit.export and audit.toolCalls to declared non-owner kinds, and warn undeclared readers (I63)`. Non-breaking: no released in-repo caller declares a non-owner kind and calls these methods.

---

### Task 5: Docs and the full gate

**Files:**

- Modify:
  - `docs/roadmap.md`: in Phase 8.5's "Smaller reads for the editor" row, mark the consent-history sub-item shipped (✅ 2026-12-04) with the spec's stated bounds and "the typed client method ships separately, in `nimbus-client`"; the row itself stays open for its other sub-items. Update the Phase 8.5 status line and the phase table row. If the egress-feed slice has merged first, keep its tick and add this one beside it. Add an open item under Phase 8.5: **Refuse undeclared audit reads** (step 2): `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` refuse an undeclared connection, and the warning and its tracker are removed. It is blocked on the `@nimbus-dev/client` release that adds `session.declareKind` and a nimbus-vscode release that declares `editor`.
  - `docs/CHANGELOG.md`: a 2026-12-04 entry in the house shape: what you can do now, how it works (V114, the read, the gate), stated bounds, known gaps (the cap that can cut `answerSource`). A separate **Behaviour change for non-owner kinds** line: `audit.list`, `audit.export`, `audit.exportAll` and `audit.toolCalls` now refuse a declared non-owner kind (`mcp`) with `-32000 ERR_AUDIT_FORBIDDEN_CLIENT`, and warn an undeclared connection once per method (it is still served; refusing it is a later change tied to the client release that adds `session.declareKind`). The CLI, the desktop and nimbus-vscode's Audit sidebar keep working. The kind is declared, not proven.
  - `docs/architecture.md`: the `audit.consentHistory` line in the IPC catalogue's Audit block, the owner-kind gate on the `audit.exportAll` and `audit.toolCalls` lines (and `audit.list` / `audit.export` where the block names them), and a `### Consent history (Phase 8.5, 2026-12-04)` section beside "Reviews you receive": the rows, the metadata-only shape, the partial index and why the composite one was rejected.

Steps:

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run the gate:**
  - `bun run typecheck`;
  - `bun run lint`. The only expected output is the 3 pre-existing infos in `service-config-catalog-ref.test.ts`, `auth-flexera.ts` and `codeowners.test.ts`;
  - `bunx markdownlint-cli2` on the changed docs;
  - `bun run audit:status-drift`, `bun run audit:doc-refs` and `bun run audit:file-size`;
  - `bun run preflight:fast`;
  - `cd packages/gateway && bun test src/security-invariants/`;
  - `bun run test`. Compare it against the 10 known Windows failures: 9 toolgen `ERR_TOOLGEN_SANDBOX_DEGRADED` failures, and the `withServerListing` suite-order leak. Report any other failure.
- [ ] **Step 3: Commit** `docs(roadmap): Phase 8.5 consent history shipped`.
