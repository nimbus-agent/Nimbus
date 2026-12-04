# A history of consent decisions — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the editor read what the owner decided before it connected. One owner-only IPC read, `audit.consentHistory`, returns the decided rows of `audit_log` newest first, with a cursor, as metadata only: audit id, action type, decision, answer source and timestamp.

**Architecture:**

- **The index.** Schema V114 adds a partial index on `audit_log(id)` over the decided rows, so a page is read in order and never scans the table.
- **The read.** A new `audit/consent-history.ts` runs one fixed statement. It extracts `answerSource` inside SQLite behind `json_valid`, so `action_json` never reaches JavaScript, and narrows it to the recorded enum.
- **The method.** `audit.consentHistory` in `ipc/audit-rpc.ts`, refused to every kind but `cli`, `ui` and `editor` before the params and any query (I63). LAN-forbidden by the existing `audit` namespace entry (I5); not renderer-callable (I7).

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

- Its first statement: `ctx.callerKind` absent or `!isOwnerReadKind(ctx.callerKind)` throws `AuditRpcError(-32000, "ERR_AUDIT_CONSENT_HISTORY_FORBIDDEN_CLIENT: …")`.
- It runs before `paramsObject`, before `ensureIndex` and before any prepare.
- `requireProofCaller` (`-32001`) is not changed.

**No write.** The read appends no audit row and no egress row, and changes no state. No dispatcher, LAN, renderer or HTTP change.

**Triple rule.** The I63 statement and stated bounds, the I5 and I7 sentences in `docs/SECURITY-INVARIANTS.md`, their tests (`security-invariants/i63-editor-kind-consent-history.test.ts`, the pins in `i05-lan-method-allowlist.test.ts` and `i07-tauri-allowlist.test.ts`) and the production wiring (the handler) land in the same commit (Task 3).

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
  - `packages/gateway/src/security-invariants/i63-editor-kind.test.ts` (494, unbaselined, 6 lines left): not touched; the I63 tests go in a new file.
- Headroom: `index/migrations/column-steps.ts` 179, `ipc/audit-rpc.ts` 310, `ipc/audit-rpc.test.ts` 237, `security-invariants/i05-lan-method-allowlist.test.ts` 430, `security-invariants/i07-tauri-allowlist.test.ts` 258 (all unbaselined, limit 500).

**Cross-platform.** LF line endings in every file. No path or newline assumptions; source pins normalise `\r\n`.

**Coverage.** Per-file floors on CI Linux: 85% lines and 80% branches for every new or touched source file, `audit/consent-history.ts`, `index/audit-decision-v114-sql.ts` and `ipc/audit-rpc.ts` included. Every parser's refusal arm, the `null` narrowing of each bad `answerSource` shape, the absent-`callerKind` refusal and the last-page branch must each be exercised.

**Sonar.** Cognitive complexity ≤15 per function; no `.sort` inside an expression; no comparator-less `.sort`; no `NOSONAR`.

**CodeQL.** No host-literal substring or regex checks in tests.

**Gates**, run from the worktree root (`C:/gitrep/Nimbus-wt-consent`):

- the tests next to the files the task touches, `cd packages/gateway && bun test <paths>`;
- `cd packages/gateway && bun test src/security-invariants/`, every task, because `preflight:fast` runs no bun test suites;
- `bun run typecheck`;
- `bun run preflight:fast` (expected output `preflight PASSED`);
- `bunx markdownlint-cli2` on every changed Markdown file.

**Never run whole-repo `bun test`.** The full suite is `bun run test`, in Task 4 only.

## Review Focus

1. **Nothing from the payload.** No query selects `action_json`; a sentinel in a row's payload never appears in a result; `answerSource` is only ever a recorded enum value or `null`. Pinned in Tasks 2 and 3.
2. **The kind gate is first.** A refused kind never prepares a statement, and gets the kind error even with invalid params. Pinned in Task 3 by behaviour and by a source-order pin.
3. **A cut row cannot fail a page.** A row ending `…[truncated]` reads `answerSource: null` and the page returns. Pinned in Task 2.
4. **The index is used and no page sorts.** `EXPLAIN QUERY PLAN` names `idx_audit_log_decision` and no `TEMP B-TREE` for every variant. Pinned in Task 2.
5. **`runner.ts` shrinks and its baseline is lowered exactly.** Pinned in Task 1 by `bun run audit:file-size`.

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
  - `security-invariants/i63-editor-kind-consent-history.test.ts`;
  - `ipc/audit-rpc-consent-history.test.ts` (or extend `ipc/audit-rpc.test.ts`, 237 lines, if it stays under 500).
- Modify:
  - `packages/gateway/src/ipc/audit-rpc.ts`: `handleConsentHistory`, its parsers (`parseCursor`-style helpers named for this method, so `audit.toolCalls`' parsers are not touched), and `"audit.consentHistory": handleConsentHistory` in `dispatchAuditRpc`;
  - `packages/gateway/src/security-invariants/i05-lan-method-allowlist.test.ts`: one test;
  - `packages/gateway/src/security-invariants/i07-tauri-allowlist.test.ts`: one test, parsing `ALLOWED_METHODS` as the `items.*` test does;
  - `docs/SECURITY-INVARIANTS.md`:
    - I63: the method in "The sort (cost, the proof, …)", the handler in "Wired at", the new test in "Enforced by", and the `audit.list` / `audit.export` sentence in the stated bounds;
    - I5: one sentence in its Phase 8.5 paragraph;
    - I7: one sentence;
  - `.claude/commands/nimbus-ipc.md`: an `audit.consentHistory` row in the `audit.*` table (params, result, owner read kinds with `-32000 ERR_AUDIT_CONSENT_HISTORY_FORBIDDEN_CLIENT`, LAN-forbidden, not on the Tauri allowlist, no side effects).

**Interfaces:**

- Consumes `readConsentHistory`, `CONSENT_HISTORY_PAGE_MAX` (Task 2) and `windowOf` / `paramsObject` / `ensureIndex` (already in `audit-rpc.ts`).
- Produces the IPC method `audit.consentHistory(params?) -> ConsentHistoryPage`.

Steps:

- [ ] **Step 1: Write the failing tests.**
  - `i63-editor-kind-consent-history.test.ts`, through `dispatchAuditRpc` with a real migrated `LocalIndex` (or its `rawDb`, as the other `audit.*` tests build it):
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

### Task 4: Docs and the full gate

**Files:**

- Modify:
  - `docs/roadmap.md`: in Phase 8.5's "Smaller reads for the editor" row, mark the consent-history sub-item shipped (✅ 2026-12-04) with the spec's stated bounds and "the typed client method ships separately, in `nimbus-client`"; the row itself stays open for its other sub-items. Update the Phase 8.5 status line and the phase table row. If the egress-feed slice has merged first, keep its tick and add this one beside it.
  - `docs/CHANGELOG.md`: a 2026-12-04 entry in the house shape: what you can do now, how it works (V114, the read, the gate), stated bounds, known gaps (the cap that can cut `answerSource`; `audit.list` and `audit.export` unrestricted).
  - `docs/architecture.md`: the `audit.consentHistory` line in the IPC catalogue's Audit block, and a `### Consent history (Phase 8.5, 2026-12-04)` section beside "Reviews you receive": the rows, the metadata-only shape, the partial index and why the composite one was rejected.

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
