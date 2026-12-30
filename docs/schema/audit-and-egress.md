# Schema: audit and egress

Part of the [Local Database Schema Reference](../schema-reference.md).

## `audit_log`

```sql
-- Full audit trail — append-only; written before each action executes.
-- BLAKE3-chained for tamper evidence (row_hash / prev_hash added by V18);
-- session_id added by V24. Verified by `nimbus audit verify`.
CREATE TABLE audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp   INTEGER NOT NULL,
    action_type TEXT NOT NULL,
    action_json TEXT NOT NULL,      -- JSON
    hitl_status TEXT NOT NULL,      -- "approved"|"rejected"|"not_required"|"standing_approved"
    row_hash    TEXT,               -- BLAKE3(prev_hash || canonical_row_bytes) — V18
    prev_hash   TEXT                -- chain link to previous row — V18
);

-- Audit session rehydration (Phase 4 WS6 — V24 migration)
ALTER TABLE audit_log ADD COLUMN session_id TEXT;
CREATE INDEX idx_audit_log_session_id ON audit_log(session_id);
```

## `tool_call_log`

```sql
-- Tool-call audit log (Phase 5 T6 PR 2 — V29 migration)
-- Forensic complement to invariant I11 (the <tool_output> envelope on the
-- LLM-facing path). Written at both wrapToolOutput sites (engine/agent.ts
-- wrapToolForLlm + connectors/lazy-mesh/mesh/tool-audit.ts, called by mesh.ts listTools) via writeToolCallLog
-- in db/tool-call-log.ts (best-effort — never breaks the LLM-facing path).
-- Envelopes >64 KiB are truncated with a "...[truncated, N bytes total]" marker.
-- Read surface: audit.toolCalls IPC (read-only, IPC-only — NOT LAN-callable per
-- I5, NOT in Tauri ALLOWED_METHODS per I7, NOT exposed via the HTTP API).
CREATE TABLE tool_call_log (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT,                                       -- NULL when no agentRequestContext.run in scope
    tool_id         TEXT NOT NULL,                              -- "github_repo_pr_list" | "searchLocalIndex" | ...
    service         TEXT NOT NULL,                              -- "github" | "filesystem" | "local" | ...
    called_at       INTEGER NOT NULL,                           -- unix ms when the wrapped tool was invoked
    duration_ms     INTEGER NOT NULL,                           -- wall-clock ms from invocation to envelope emission
    result_envelope TEXT NOT NULL,                              -- full <tool_output>...</tool_output> (capped 64 KiB)
    status          TEXT NOT NULL CHECK(status IN ('ok','error'))
);
CREATE INDEX idx_tool_call_log_session   ON tool_call_log(session_id);
CREATE INDEX idx_tool_call_log_tool_time ON tool_call_log(tool_id, called_at);
CREATE INDEX idx_tool_call_log_called_at ON tool_call_log(called_at);

-- Recipe params capture (Phase 6 Slice 8b) — V42.
-- Adds the SECRET-redacted JSON of each tool call's input params to tool_call_log (V29), so a
-- session can be reconstructed as a declarative recipe DAG with real per-step params. Nullable +
-- no backfill: rows logged before V42 read back NULL. Secrets stripped at write via redactAuditPayload.
ALTER TABLE tool_call_log ADD COLUMN params_json TEXT;
```

## `egress_ledger`

```sql
-- Egress ledger (S1 "Local Brain" — provable-locality primitive) — V44.
-- An always-on, append-only, BLAKE3-chained ledger of every outbound action the executor
-- AUTHORIZES. Written from `engine/executor.ts` `gate()` BEFORE `connectors.dispatch` — a denied
-- gate records a `result_status='blocked'` row; an append failure aborts the action (fail-closed,
-- never dispatches). `destination` is the `serviceOf()` action-type prefix (NEVER a raw URL with a
-- query-string secret); `payload_summary` is `redactAuditPayload(action.payload)` capped at 256
-- bytes (a debugging aid, not the security boundary). `source_type='prune'` is the single tombstone
-- row class (the only sanctioned mutation — HITL-gated `egress.prune` — continues the chain rather
-- than leaving a silent gap). Chain reuses db/audit-chain.ts genesis + BLAKE3; offline verify is
-- timing-safe (I10). Append-only; manual prune only. See I29 / static D22.
CREATE TABLE egress_ledger (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp       INTEGER NOT NULL,
    source_type     TEXT NOT NULL,          -- "task" | "sync" | "model" | "prune" | ...
    source_id       TEXT,
    destination     TEXT NOT NULL,          -- serviceOf() action-type prefix (e.g. "github")
    method          TEXT NOT NULL,          -- the action type
    payload_summary TEXT NOT NULL,          -- redactAuditPayload, capped 256 bytes
    hitl_status     TEXT NOT NULL CHECK(hitl_status IN
                      ('approved','not_required','rejected','standing_approved')),
    result_status   TEXT NOT NULL CHECK(result_status IN ('authorized','blocked')),
    row_hash        TEXT NOT NULL,          -- BLAKE3(prev_hash || canonical_row_bytes)
    prev_hash       TEXT NOT NULL           -- chain link to previous row (genesis = 64×'0')
);
CREATE INDEX idx_egress_ledger_ts     ON egress_ledger(timestamp);
CREATE INDEX idx_egress_ledger_source ON egress_ledger(source_type, source_id);
CREATE INDEX idx_egress_ledger_dest   ON egress_ledger(destination);
-- `source_id` vocabulary for `source_type = 'task'` (Phase 28 AD4, no DDL change): the row of an outside agent's
-- connector action AND of each of its before-state reads, prepare read and change-set discard carries
-- `agent:<captureId>` (`cap_` plus 32 hex), never the client's label (the label is in the unhashed
-- `payload_summary` as `{"agent":{"label":...}}`). The range is written only by the gateway for an agent action:
-- a request's own session id (a client string) that starts with `agent:` is stored as `session:<id>`.
-- The index above serves `source_id >= 'agent:' AND < 'agent;'`.
```

## V114 — the audit decision index (Phase 8.5, consent history, 2026-12-04)

Authoritative source: `packages/gateway/src/index/audit-decision-v114-sql.ts` (`simpleStep(113, 114, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE INDEX IF NOT EXISTS idx_audit_log_decision ON audit_log(id)
  WHERE hitl_status IN ('approved','rejected','standing_approved');
```

- **Why partial.** `audit.consentHistory` reads the newest decided rows in `id` order. A partial index on `id` is read in order, stops at the page limit, and holds only decided rows, so a page costs the same whatever share of the table is decided. A composite `(hitl_status, id)` index cannot serve `IN (...)` with `ORDER BY id DESC` in order. The read's query repeats the `IN` term byte for byte so SQLite can prove the index applies.
- **Write cost.** Only a decided row adds an index entry. `not_required` rows, the bulk of the table, add none.
- **No backfill.** No table or column changes. Building the index reads `audit_log` once at upgrade, in the step's transaction.
- **Later rebuilds keep it.** V87's table rebuild snapshots every index of `audit_log` and re-creates it verbatim.
