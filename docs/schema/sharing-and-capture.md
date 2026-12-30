# Schema: sharing and capture

Part of the [Local Database Schema Reference](../schema-reference.md).

## `share_records`

```sql
-- Share & Virality ledger (Phase 6 Slice 8) — V41.
-- Persists redacted, signed shareable artifacts (transcripts / `--as-recipe` DAGs) with their
-- redaction set + provenance so a share can be listed, re-fetched by content hash, and pruned.
-- No row-level cloud data — only the share envelope. Outbound emit is gated by I27 (share-gate);
-- the body is signed with the Vault-only `share.signing.privkey`.
CREATE TABLE share_records (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    content_hash       TEXT NOT NULL UNIQUE,
    kind               TEXT NOT NULL,         -- "transcript" | "recipe"
    session_id         TEXT,
    created_at         INTEGER NOT NULL,
    expires_at         INTEGER,
    redaction_set_json TEXT NOT NULL,         -- the applied redaction set (audit-logged)
    provenance_json    TEXT NOT NULL,
    body_json          TEXT NOT NULL,         -- the redacted, shareable body
    sig_json           TEXT NOT NULL,         -- Ed25519 signature over the body
    sink               TEXT NOT NULL
);
CREATE INDEX idx_share_records_session ON share_records(session_id);
CREATE INDEX idx_share_records_created ON share_records(created_at);
```

## `share_inbox`

```sql
-- Sovereign-mesh share inbox (Phase 6 Slice 8d) — V43.
-- One dual-purpose table keyed by recipient pubkey. `direction='pending'` = a sender-side forward
-- queued for a not-yet-paired recipient (drained on first pair); `direction='received'` = an inbound,
-- INERT forwarded share (viewable/replayable; never merged into the index, never executed — no HITL).
-- `share_json` is the full signed ShareFile (body + sig + forwarding envelope). Forwarding reuses I27.
-- Append-only; manual prune only.
CREATE TABLE share_inbox (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_pubkey TEXT NOT NULL,
    content_hash     TEXT NOT NULL,
    direction        TEXT NOT NULL,        -- "pending" | "received"
    share_json       TEXT NOT NULL,        -- full signed ShareFile (self-contained artifact)
    origin_label     TEXT NOT NULL,        -- denormalized for the attribution chip
    hops             INTEGER NOT NULL,     -- denormalized hop count for the attribution chip
    received_at      INTEGER NOT NULL,
    status           TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_share_inbox_unique
    ON share_inbox(recipient_pubkey, content_hash, direction);
CREATE INDEX idx_share_inbox_recipient ON share_inbox(recipient_pubkey);
CREATE INDEX idx_share_inbox_status    ON share_inbox(status);
```

## `capture`

```sql
-- V67 -- the MCP capture sink queue (I28). One row per capture an MCP client submitted through
-- mcp-sink/capture-gate.ts. kind is note|decision|term|link; a note is live|revoked, every other
-- kind proposed|accepted|rejected|revoked (CHECK). revoke sets state = 'revoked' and decided_at,
-- clears payload_json and item_id, and leaves every other column unchanged; the CHECK enforces only
-- the payload_json half. Only mcp-sink/capture-store.ts
-- names the table (static D32(a)).
-- Authoritative source: packages/gateway/src/index/capture-v67-sql.ts
CREATE TABLE IF NOT EXISTS capture (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK(kind IN ('note','decision','term','link')),
    state         TEXT NOT NULL CHECK(state IN ('live','proposed','accepted','rejected','revoked')),
    item_id       TEXT,
    payload_json  TEXT,
    payload_bytes INTEGER NOT NULL,
    client_label  TEXT,
    session_id    TEXT NOT NULL,
    native_ref    TEXT,
    created_at    INTEGER NOT NULL,
    decided_at    INTEGER,
    CHECK (
      (kind = 'note' AND state IN ('live','revoked'))
      OR (kind <> 'note' AND state IN ('proposed','accepted','rejected','revoked'))
    ),
    CHECK ((state = 'revoked') = (payload_json IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_capture_state_created ON capture(state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capture_created ON capture(created_at);
CREATE INDEX IF NOT EXISTS idx_capture_item_id ON capture(item_id) WHERE item_id IS NOT NULL;

-- V99 -- where a proposer label came from (Phase 28 AD7a, 2026-11-15; D-AD-13).
-- Authoritative source: packages/gateway/src/index/capture-label-source-v99-sql.ts
-- `declared` is the MCP client's own `clientInfo.name`; `kit` is the `--agent <name>` value of the
-- server entry that started `nimbus mcp-server`. Both are the connecting process's claim: shown as
-- UNVERIFIED and read by no decision. The default keeps every earlier row at `declared`; the
-- runner guards the ALTER with a column probe.
ALTER TABLE capture ADD COLUMN label_source TEXT NOT NULL DEFAULT 'declared'
  CHECK (label_source IN ('declared', 'kit'));
```

## Capture provenance (V68)

```sql
-- V68 -- capture provenance (I28, PR 2). decision_record.extraction_source and
-- glossary_term.definition_source admit 'agent'; both tables gain a nullable capture_id (knowledge.md).
-- Both are REBUILT (SQLite cannot widen a CHECK); decision_evidence is held aside and restored
-- because decision_record is its FK parent. Seeds graph_relation_type rows captured_relates_to,
-- captured_fixes, captured_caused_by, captured_supersedes, captured_documents (all directed).
-- Authoritative source: packages/gateway/src/index/capture-native-v68-sql.ts
```

## V97 — the agent door's approval list and the capture rebuild (Phase 28 AD3a-1, 2026-11-13)

`connector_write_door_approval(service, door, tool_id, approved_at, definition_sha256, suspended_at, suspended_sha256, PRIMARY KEY (service, door, tool_id)) WITHOUT ROWID`: one row per write tool the owner approved by name for an outside agent (`door` is `'agent'`; no value CHECK, the store's type is the guard), with the SHA-256 of the tool's listed definition at approval (CHECK length 64). `suspended_at` is set once (sticky) when a later listing no longer matches; `suspended_sha256` is the hash observed then, or NULL when the tool was listed but its schema could not be read (since AD3a-2a a tool that a listing merely omits is not marked, owner ruling OR-AD-14); a hash without a time is refused by a CHECK. Written only by `connectors/connector-writes/door-approval-store.ts` (static D49(b)). No backfill: nothing is approved for any agent after an upgrade.

`capture` is rebuilt (the V69 pattern; every column named on both sides of the copy, row count checked, the three indexes recreated, re-runnable by a `legacy` column probe): it gains `legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1))` with `CHECK (legacy = 0 OR kind = 'action')`, and the error-code CHECK now reads `kind = 'action' AND state IN ('failed','rejected') AND length(error_code) <= 64`. Since AD3a-2a (no migration) the capture gate wrote `legacy = 1` for a proposal accepted under the deprecation window (the type the earlier door accepted, with no approval by name); since AD3b nothing writes or reads the column (a row queued before then keeps the stored value, which is not consulted: such a row is refused at approval only if its type is still not approved for agents by name, and one whose type is now approved proceeds through the same checks as any other), and `finalizeAction` stores a fixed code on a `rejected` action (`ERR_AGENT_TOOL_SUSPENDED` and the guard, before-state, prepare and credential codes); the action payload cap is 320 KiB for a bound row (a commit, an apply) and 64 KiB for every other action, as for the other kinds.
