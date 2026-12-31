# Schema: briefings and incidents

Part of the [Local Database Schema Reference](../schema-reference.md).

## `pushed_brief`

```sql
-- V64 -- the on-call pushed brief (PR 1 of 3, 2026-10-02). Gated by [oncall.push] (default off).
-- Authoritative source: packages/gateway/src/index/oncall-push-v64-sql.ts
-- Only oncall-push/push-store.ts names either table.
--
-- `incident_id` is the PRIMARY KEY on purpose: one brief per incident, so the table itself is the
-- dedup and no time cursor exists to drift. A failed assembly is stored (status 'failed' plus a
-- failure_code) rather than dropped, and `nimbus oncall pushed <id> --retry` re-assembles it.
-- Retention (`[oncall.push] retention_days`, default 90) prunes by created_at; a GDPR purge does
-- NOT sweep this table.
CREATE TABLE IF NOT EXISTS pushed_brief (
    incident_id    TEXT PRIMARY KEY,
    session_id     TEXT,
    status         TEXT NOT NULL CHECK (status IN ('ok','failed')),
    failure_code   TEXT,
    brief_markdown TEXT,
    brief_json     TEXT,
    created_at     INTEGER NOT NULL,
    delivery_json  TEXT NOT NULL DEFAULT '{}',
    retried_at     INTEGER
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_pushed_brief_created_at ON pushed_brief (created_at);
```

## `oncall_push_state`

```sql
-- Singleton: holds the boot-reconciled `enabled_at`, the floor (minus a 5-minute grace) below
-- which an incident is never pushed, so enabling never backfills history.
CREATE TABLE IF NOT EXISTS oncall_push_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    enabled_at INTEGER NOT NULL
);
```

## V91 — my open work snapshots (Phase 10 MB1, 2026-11-11)

Authoritative source: `packages/gateway/src/index/work-snapshot-v91-sql.ts`. Written only by `index/work-snapshot-store.ts` through the `replaceWorkSnapshot` sync capability (static D24 rule `work-snapshot-confined`). A member is a pointer to an `item` row; the trigger is the cascade (`item` is not a foreign-key parent here). No backfill.

```sql
CREATE TABLE IF NOT EXISTS work_snapshot (
  service TEXT NOT NULL,             -- jira | linear | github
  relation TEXT NOT NULL CHECK (relation IN ('assigned','review_requested','authored_open')),
  item_id TEXT NOT NULL,             -- item.id
  captured_at INTEGER NOT NULL,      -- epoch ms of the replace that wrote the row
  PRIMARY KEY (service, relation, item_id)
);
CREATE INDEX IF NOT EXISTS work_snapshot_item ON work_snapshot (item_id);
CREATE TRIGGER IF NOT EXISTS work_snapshot_item_delete AFTER DELETE ON item
BEGIN
  DELETE FROM work_snapshot WHERE item_id = OLD.id;
END;
```

## V92 — Slack read markers (Phase 10 MB4, 2026-11-11)

Authoritative source: `packages/gateway/src/index/chat-read-marker-v92-sql.ts`. Written only by `index/chat-read-marker-store.ts` through the `setChatReadMarkers` sync capability (static D24 rule `chat-read-marker-confined`); removed by `removeConnectorIndexData` and `nimbus data delete`. No trigger (rows are not keyed by `item`) and no backfill.

```sql
CREATE TABLE IF NOT EXISTS chat_read_marker (
  service TEXT NOT NULL,             -- slack
  channel_id TEXT NOT NULL,          -- Slack conversation id
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('public_channel','private_channel','im','mpim')),
  last_read_ts TEXT NOT NULL,        -- Slack's last_read, ^d{10}.d{6}$, compared as text
  captured_at INTEGER NOT NULL,      -- epoch ms of the pass that wrote the row
  PRIMARY KEY (service, channel_id)
);
```

## V93 — morning briefing runs and deadline notices (Phase 10 MB5, 2026-11-12)

Authoritative source: `packages/gateway/src/index/briefing-v93-sql.ts`. Written only by `briefing/briefing-store.ts`. `slot_at` and `error_msg` are additions to the spec's table; the start of a run is `fired_by`, never `trigger` (static D44(d)). `item` is not a foreign-key parent, so the trigger is the cascade. No backfill.

```sql
CREATE TABLE IF NOT EXISTS briefing_run (
  id TEXT PRIMARY KEY,
  fired_at INTEGER NOT NULL,
  fired_by TEXT NOT NULL CHECK (fired_by IN ('schedule','manual')),
  status TEXT NOT NULL CHECK (status IN ('ok','skipped','failed')),
  headline TEXT NOT NULL,            -- the toast body: counts only
  markdown TEXT, counts_json TEXT,
  toast_outcome TEXT,                -- delivered|not_delivering|rate_limited|unavailable|failed|demo
  slot_at INTEGER,                   -- the scheduled instant a schedule run or skip answers
  error_msg TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS briefing_run_slot ON briefing_run (slot_at) WHERE slot_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS briefing_run_fired ON briefing_run (fired_at DESC);
CREATE TABLE IF NOT EXISTS deadline_notice (
  item_id TEXT PRIMARY KEY,
  due_at_ms INTEGER NOT NULL,        -- the RAW due value the notice was shown for
  notified_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS deadline_notice_item_delete AFTER DELETE ON item
BEGIN DELETE FROM deadline_notice WHERE item_id = OLD.id; END;
```

## V96 — alert sources, deploy edge types and the one-shot regraph marker (Phase 10 IC2, 2026-11-12)

Authoritative source: `packages/gateway/src/index/incident-alert-sources-v96-sql.ts`. V95 is LAN forward secrecy's `lan_peers.proto_version` (FS1); V96 chains after it.

```sql
INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES ('deployed', 1), ('built_by', 1);
CREATE INDEX IF NOT EXISTS idx_deployment_items_sha ON deployment_items (sha);
INSERT OR IGNORE INTO _meta (key, value) VALUES ('regraph_pending_ic2', '1');
```

The marker is raw SQL on purpose (`ALLOWED_META_KEYS` guards the IPC-reachable accessors); `graph/regraph-once.ts` reads it at boot, re-grafts deployments, incidents, error issues and data-quality tests, and deletes it.

## V100 — incident records and their versions (Phase 10 IC3, 2026-11-16)

Authoritative source: `packages/gateway/src/index/incident-record-v100-sql.ts`. V97 to V99 are the agent door (`connector_write_door_approval`, the `capture` rebuild, `capture.label_source`); V100 chains after them. Written ONLY by `incident/incident-store.ts` (static D46(d)); the records of an erased service, with their versions and the pushed briefs built from them, are deleted by `incident/incident-erasure.ts` in the eraser's own transaction. Re-runnable (`CREATE ... IF NOT EXISTS` only); no backfill: the next engine pass, or `nimbus incident show`, assembles.

```sql
CREATE TABLE IF NOT EXISTS incident_record (
  id               TEXT PRIMARY KEY,           -- 'inc_' + the first 16 hex of SHA-256(trigger_item_id): stable across a re-assembly
  trigger_item_id  TEXT NOT NULL UNIQUE,       -- the trigger item: one record per item (a collision is a hard error)
  trigger_service  TEXT NOT NULL,              -- pagerduty | jira | sentry | montecarlo | bigeye | prometheus | grafana | datadog | cloudwatch (no CHECK: SQLite cannot alter one)
  trigger_type     TEXT NOT NULL,
  service          TEXT,                       -- the bound Nimbus service, NULL when unbound
  title            TEXT NOT NULL,              -- capped, single-lined
  severity         TEXT,                       -- the NORMALISED label (sev1, p1, fatal); Bigeye has none
  opened_at_ms     INTEGER,                    -- the source's own open time; NULL when it records none (Bigeye)
  status           TEXT NOT NULL CHECK (status IN ('open', 'closed', 'unknown')),
  version          INTEGER NOT NULL CHECK (version >= 1),
  assembled_at_ms  INTEGER NOT NULL,           -- when the stored version's content was assembled
  checked_at_ms    INTEGER NOT NULL,           -- when the engine last re-assembled it, changed or not
  record_sha256    TEXT NOT NULL,              -- the hash of the factual core (version, assembly time, freshness excluded)
  cited_services   TEXT NOT NULL,              -- a sorted JSON array of the services whose items the record cites (erasure)
  record_json      TEXT NOT NULL CHECK (length(CAST(record_json AS BLOB)) <= 131072),
  markdown         TEXT NOT NULL CHECK (length(CAST(markdown AS BLOB)) <= 131072)
);
CREATE INDEX IF NOT EXISTS incident_record_open      ON incident_record (status, opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_service   ON incident_record (service, opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_opened    ON incident_record (opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_retention ON incident_record (opened_at_ms, assembled_at_ms);
CREATE INDEX IF NOT EXISTS incident_record_checked   ON incident_record (status, checked_at_ms, id);
CREATE TABLE IF NOT EXISTS incident_record_version (
  record_id       TEXT NOT NULL REFERENCES incident_record(id) ON DELETE CASCADE,
  version         INTEGER NOT NULL CHECK (version >= 1),
  assembled_at_ms INTEGER NOT NULL,
  record_sha256   TEXT NOT NULL,
  cited_services  TEXT NOT NULL,
  record_json     TEXT NOT NULL CHECK (length(CAST(record_json AS BLOB)) <= 131072),
  PRIMARY KEY (record_id, version)
) WITHOUT ROWID;
```

A row whose `trigger_service` is `guardduty` is the record of a security threat (since 2026-12-30, no migration): only `incident/owner-records.ts` answers it, every other reader uses `OUTAGE_RECORDS` (I75, D61).

Why the shape: there is NO foreign key to `item` (an upstream deletion must not erase the record that says the incident existed, as for `item_history`); every list query orders `opened_at_ms DESC, id` and each index ends in `id`, so SQLite sorts NULL last with no temporary B-tree (the migration test asserts the plans); the retention predicate is written as two arms (`opened_at_ms IS NOT NULL AND opened_at_ms < ?` OR `opened_at_ms IS NULL AND assembled_at_ms < ?`), never a `COALESCE`, which defeats the index; the engine's refresh selection reads `incident_record_checked` once per status, since an `IN (...)` of two statuses needs a sort; version N's `record_json` is immutable once written, the version table keeps no Markdown (re-rendered by the same pure renderer), and the store deletes versions itself before the record because `PRAGMA foreign_keys` is set per connection and the cascade is only a backstop. A pushed brief is tied to a record by `pushed_brief.incident_id = incident_record.trigger_item_id` (the V64 primary key), so the push needs no schema change.

## V102 — the incident remediation proposals (Phase 10 IC5a, 2026-11-17)

Authoritative source: `packages/gateway/src/index/incident-proposal-v102-sql.ts`. It follows V101, the signed workflow import ([sessions, models and workflows](./sessions-models-and-workflows.md#v101--signed-workflow-import-provenance-and-the-replay-floor-s4-workflow-import-i59-2026-11-16)), and adds the two tables below. Re-runnable (`CREATE ... IF NOT EXISTS` only); no backfill. NO foreign key to `incident_record`, by design: a pruned record must not erase the fact that Nimbus acted. An OWNER erasure (`connector remove`, `nimbus data delete`) deletes the proposals of the records it erases (`incident/incident-erasure.ts`); retention pruning keeps them. Written ONLY by `incident/proposal-store.ts` (static D46(c)).

```sql
CREATE TABLE IF NOT EXISTS incident_proposal (
  id              TEXT PRIMARY KEY,   -- 'prp_' + 16 hex of SHA-256(record id, kind, tool id, canonical input): version-independent
  record_id       TEXT NOT NULL,      -- the incident_record it was derived for
  record_version  INTEGER NOT NULL CHECK (record_version >= 1),   -- the record version it was last derived from
  kind            TEXT NOT NULL,      -- rollback_deploy | repeat_last | acknowledge | close
  tool_id         TEXT NOT NULL,      -- the connector write tool (a row of the write table)
  input_json      TEXT NOT NULL CHECK (length(CAST(input_json AS BLOB)) <= 8192),    -- the exact tool input the action is built from
  evidence_json   TEXT NOT NULL CHECK (length(CAST(evidence_json AS BLOB)) <= 16384), -- item ids, the rule, blast radius, reasons, dry-run line
  confidence      INTEGER CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 100)),  -- always NULL since 2026-12-30: proposals give reasons, no number
  reversibility   TEXT NOT NULL CHECK (reversibility IN ('reversible', 'irreversible', 'unknown')), -- the DECLARED class
  status          TEXT NOT NULL CHECK (status IN ('proposed', 'executing', 'executed', 'failed', 'denied', 'expired', 'superseded')),
  created_at_ms   INTEGER NOT NULL,
  expires_at_ms   INTEGER NOT NULL,   -- created + 2 hours (TTL)
  updated_at_ms   INTEGER NOT NULL,
  action_id       TEXT UNIQUE,        -- 'act_' + 16 hex, minted at the claim; what `nimbus incident undo` takes
  captured_json   TEXT CHECK (captured_json IS NULL OR length(CAST(captured_json AS BLOB)) <= 4096), -- the before-state values the inverse needs
  undo_status     TEXT CHECK (undo_status IS NULL OR undo_status IN ('undoing', 'undone')),            -- a declined or failed undo goes back to NULL
  undone_at_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS incident_proposal_record ON incident_proposal (record_id, status, id);

CREATE TABLE IF NOT EXISTS incident_engine_state (
  key           TEXT PRIMARY KEY,     -- 'advisory' (value 'on' or 'off'; absent = off)
  value         TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

Status moves are single conditional statements: `proposed` to `executing` (the claim, which also checks the TTL), then `executed`, `failed` or `denied`; `proposed` to `expired` (past its TTL) or `superseded` (a re-derivation no longer offers it). Only an explicit owner LISTING revives an `expired`, `superseded`, `denied` or `failed` proposal that is still derived; `executing` and `executed` are never revived; an `executing` row older than 30 minutes becomes `failed`, and an `undoing` one older than that is released to NULL (a crashed gateway). The engine's record JSON (`INCIDENT_ENGINE_VERSION` 2) gains `prior.incidents[].actions`, the count of `executed` proposals of that earlier incident.

## `incident_proposal` (column of V106)

```sql
-- V106 -- `incident_proposal.executed_at_ms`: the stable time an action finished running (2026-11-23;
-- `nimbus incident undo` with no id). Set once by `finishProposal` when a claimed proposal becomes
-- `executed`; NULL for a proposal that never ran and for an executed row from before V106 that was
-- already undone. Backfilled from `updated_at_ms` for executed rows with no undo. Written only by
-- `incident/proposal-store.ts` (static D46(c)). Authoritative source:
-- packages/gateway/src/index/incident-executed-at-v106-sql.ts
ALTER TABLE incident_proposal ADD COLUMN executed_at_ms INTEGER;
```

## V127 — what was decided about each monitoring alert (2026-12-30)

Authoritative source: `packages/gateway/src/index/incident-alert-decision-v127-sql.ts`. A critical alert of a monitoring tool (Prometheus, Grafana, Datadog, CloudWatch) joins the incident record of the page about the same outage, or opens its own. This table keeps the decision, so nothing is decided twice and nothing opens days later. Written only by `incident/alert-decision-store.ts` (static D46(d)).

- `record_item_id` is the item whose record it is: the alert itself (`own`), or the page or alert it joined. `record_made_at_ms` is null until that record exists. A record erased because it quoted a removed connector sets it back to null, so it is made again without the quote; one that retention deleted is not made again.
- `created_at` is when Nimbus first had to decide, by this computer's clock; it starts anew when that clock turns out to have been ahead. `opened_at_ms` is the tool's own time.
- The row goes with the alert's item, through a trigger. Removing a paging tool also removes its ids from the rows of other tools' alerts.
- `_meta.incident_alert_decisions_since_ms` keeps when the table was made: alerts that were over before get no record.

```sql
CREATE TABLE IF NOT EXISTS incident_alert_decision (
  item_id           TEXT PRIMARY KEY,
  state             TEXT NOT NULL CHECK (state IN ('waiting','joined','own','skipped')),
  opened_at_ms      INTEGER NOT NULL,
  record_item_id    TEXT,
  record_made_at_ms INTEGER,
  decided_at_ms     INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_record
  ON incident_alert_decision(record_item_id);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_state
  ON incident_alert_decision(state, opened_at_ms);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_due
  ON incident_alert_decision(record_item_id, opened_at_ms)
  WHERE record_item_id IS NOT NULL AND record_made_at_ms IS NULL;
```

## V130 — which deployment the owner marked as the cause (2026-12-30)

Authoritative source: `packages/gateway/src/index/incident-cause-v130-sql.ts`. One row per incident the owner answered for: one listed deployment, or `none` of them. "Not sure" has no row. Written only by `incident/cause-store.ts` (static D46(d)).

- `record_version` is the version the owner looked at. A new version keeps the mark, and the text then names the marked version.
- `deployment_id` has no foreign key: a deployment that leaves the index does not take the mark with it. Erasing the service that reported it does, as long as the deployment is still in the index then.
- The row goes with its record. The store deletes it itself, because foreign keys may be off and a record made again for the same alert has the same id.

```sql
CREATE TABLE IF NOT EXISTS incident_cause (
  record_id      TEXT PRIMARY KEY REFERENCES incident_record(id) ON DELETE CASCADE,
  record_version INTEGER NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('deployment', 'none')),
  deployment_id  TEXT,
  decided_at_ms  INTEGER NOT NULL,
  CHECK ((verdict = 'deployment') = (deployment_id IS NOT NULL))
);
```
