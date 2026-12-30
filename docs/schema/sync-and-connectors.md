# Schema: sync and connectors

Part of the [Local Database Schema Reference](../schema-reference.md).

## `sync_state`

```sql
-- Sync state per connector (Phase 3.5: extended health model)
CREATE TABLE sync_state (
    connector_id    TEXT PRIMARY KEY,
    last_sync_at    INTEGER,
    next_sync_token TEXT,
    -- Phase 3.5 health columns
    health_state    TEXT NOT NULL DEFAULT 'healthy'
                    CHECK(health_state IN
                      ('healthy','degraded','error','rate_limited','unauthenticated','paused')),
    retry_after     INTEGER,        -- unix ms; non-null when health_state = 'rate_limited'
    backoff_until   INTEGER,        -- unix ms; non-null when in exponential backoff
    backoff_attempt INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,           -- last error message, truncated to 512 chars
    -- Phase 4 WS1: LLM context window discovered during model sync
    context_window_tokens INTEGER,
    -- V56: has a credential for this connector ever been stored?
    -- Separate from health_state on purpose. That column carries a column-level CHECK pinned to
    -- six values, and SQLite cannot widen a CHECK without rebuilding the table -- a drop-and-
    -- rename of the scheduler core table holding live cursors, which the append-only migration
    -- rule forbids. The two also answer different questions: health_state records how the last
    -- REAL attempt went, and removing a credential does not retroactively change that.
    -- getConnectorHealth derives the single `not_configured` state consumers read, so nothing
    -- downstream needs to know there are two columns. DEFAULT 1 because rows exist only for
    -- connectors the scheduler actually ran.
    configured      INTEGER NOT NULL DEFAULT 1
);
```

## `connector_health_history`

```sql
-- Connector health transition history (Phase 3.5) — last 7 days retained
CREATE TABLE connector_health_history (
    id           INTEGER PRIMARY KEY,
    connector_id TEXT NOT NULL,
    from_state   TEXT,
    to_state     TEXT NOT NULL,
    reason       TEXT,
    occurred_at  INTEGER NOT NULL   -- unix ms
);
CREATE INDEX idx_chh_connector_occurred
    ON connector_health_history(connector_id, occurred_at DESC);
```

## `user_mcp_connector` (columns of V65 and V98)

```sql
-- V65 -- owner-approved grants for user MCP servers (2026-10-06). Additive columns on the V11
-- `user_mcp_connector` table; defaults keep every existing row at deny-all.
-- Authoritative source: packages/gateway/src/index/user-mcp-grants-v65-sql.ts
-- `read_paths_json` / `net_hosts_json` are JSON string arrays that become the spawn manifest's
-- filesystem.read / network; `model_access` (set by `--model`) is read by
-- the engine agent's tool offer (`listModelAccessibleUserMcpIds`): only those servers' tools are
-- offered to the model, and only on the local owner's turns.
ALTER TABLE user_mcp_connector ADD COLUMN read_paths_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE user_mcp_connector ADD COLUMN net_hosts_json  TEXT NOT NULL DEFAULT '[]';
ALTER TABLE user_mcp_connector ADD COLUMN model_access    INTEGER NOT NULL DEFAULT 0;

-- V98 -- the directories a user MCP server may WRITE beneath (Phase 28 AD5b-2, 2026-11-15; I15).
-- Authoritative source: packages/gateway/src/index/user-mcp-write-v98-sql.ts
-- A JSON array of canonical directory paths (at most four), approved by a person at registration
-- (`nimbus connector add --mcp ... --write <dir>`) and checked again at every spawn. Written once,
-- by `insertUserMcpConnector` (a registration has no update path). The default keeps every
-- existing row at no write directory; the runner guards the ALTER with a column probe.
ALTER TABLE user_mcp_connector ADD COLUMN write_paths_json TEXT NOT NULL DEFAULT '[]';
```

## `connector_write_enablement`

```sql
-- V83 -- the owner's opt-in for model connector writes (2026-11-04; Phase 9.7 PR A4).
-- One row per connector service the owner enabled; absent = no write of that service is offered
-- to the model. max_wave is the widest migration wave offered (2, 3 or 4). Written only behind
-- the HITL-gated connector.writes.enable approval; removing a row only narrows.
CREATE TABLE connector_write_enablement (
  service TEXT PRIMARY KEY,
  max_wave INTEGER NOT NULL CHECK (max_wave IN (2, 3, 4)),
  enabled_at INTEGER NOT NULL,
  -- V84 (2026-11-05; Phase 9.7 PR B0a): the tool ids the owner approved by name, a sorted JSON
  -- array. The model is offered a row only when its tool id is here (checked at listing and per
  -- call); a pre-V84 row gets '[]' and offers nothing until the owner re-enables the service.
  approved_tool_ids TEXT NOT NULL DEFAULT '[]'
);
```

## V125 — the monday.com call budget (2026-12-26)

Authoritative source: `packages/gateway/src/index/connector-call-budget-v125-sql.ts` (`migrateIndexedV124ToV125` in `index/migrations/column-steps.ts`, registered in `steps-v114-plus.ts`). One row for each connector whose limit is per account and per day, today monday.com only: the day, the calls made in it, and what the service last said about its own count. It is read and written by `index/connector-call-budget-store.ts`, and is a table of its own because `sync --full` and `index rebody` clear the sync cursor and would start a new budget. The step also adds `person.monday_user_id`.

```sql
CREATE TABLE IF NOT EXISTS connector_call_budget (
  service       TEXT PRIMARY KEY,
  day           TEXT NOT NULL,
  calls         INTEGER NOT NULL DEFAULT 0,
  total         INTEGER,
  consumption   INTEGER,
  calls_at_read INTEGER,
  read_at       INTEGER,
  small_account INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE person ADD COLUMN monday_user_id TEXT;
```

## V128 — CloudWatch is asked every 2 minutes (2026-12-30)

Authoritative source: `packages/gateway/src/index/cloudwatch-interval-v128-sql.ts`. No table changes. CloudWatch now brings alarms, so a stored interval of exactly 10 minutes, the old default, becomes 2 minutes, once. Any other interval was the owner's choice and stays.

```sql
UPDATE scheduler_state SET interval_ms = 120000
  WHERE service_id = 'cloudwatch' AND interval_ms = 600000;
```

## V129 — a person's Azure DevOps account (2026-12-30)

Authoritative source: `packages/gateway/src/index/person-azure-devops-v129-sql.ts`. One new column: Microsoft's id of the person, the same in every organization. Tickets name their assignee by it (`assignee_ids`).

```sql
ALTER TABLE person ADD COLUMN azure_devops_id TEXT;
```
