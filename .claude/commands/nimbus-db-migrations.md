---
name: nimbus-db-migrations
description: >
  Authoring SQLite migrations in the Nimbus Gateway: file location + V<N> numbering, the
  runner contract (transaction wrapping, pre-migration backups, ledger recording), the
  append-only/forward-only schema rule, large-backfill batching, the _schema_migrations
  ledger, the new-table checklist, and FTS5/vec0 virtual-table cautions. Use when adding
  or debugging a migration, adding/dropping a table or column, backfilling safely, or
  asking why a migration can't be rolled back / what V<N> to use. Consult before creating
  any file under packages/gateway/src/index/.
---

# Nimbus DB Migrations

## Migration Location

Migrations are registered in **one array**, `INDEXED_SCHEMA_STEPS` in `packages/gateway/src/index/migrations/step-table.ts`, which the runner (`runner.ts` beside it) applies in order. There is no directory of numbered migration files — each migration step is an entry of that array. A new plain-SQL step is appended as a `simpleStep(...)` to `packages/gateway/src/index/migrations/steps-v114-plus.ts` (`STEPS_V114_PLUS`, spread into `INDEXED_SCHEMA_STEPS`); a bespoke step function goes in `hand-written-steps.ts`, or in the file its neighbours use.

The SQL for each step lives in a sibling constant file following the naming pattern:

```
packages/gateway/src/index/<topic>-v<N>-sql.ts
```

Examples:
- `packages/gateway/src/index/tool-call-log-v29-sql.ts` — V29 `tool_call_log` table
- `packages/gateway/src/index/vec-items-1536-v30-sql.ts` — V30 `vec_items_1536` virtual table
- `packages/gateway/src/index/extension-dependency-v31-sql.ts` — V31 `extension_dependency` table

The SQL constant is exported from the file and consumed by a `simpleStep(...)` in `migrations/steps-v114-plus.ts` (V114 and later) or in `migrations/step-table.ts` (earlier versions), or by a step function in `migrations/hand-written-steps.ts`.

**Version numbers are strictly sequential — never reuse or skip a number.** Template for a small table: **V64** — "on-call pushed briefs", `oncall-push-v64-sql.ts`: `pushed_brief` (keyed on `incident_id`, so the table itself is the dedup) and the singleton `oncall_push_state`. Recent predecessors: **V63** fleet subject enumeration (`fleet_brief` REBUILT rather than altered, to gain a `NOT NULL` `subject_key` without a placeholder default; sweep-cursor columns on `fleet_job_state`, subject counters on `fleet_run`), **V62** no table at all — two `vec_rowid` join indexes that fixed the quadratic vector-search plan, **V61** `generated_tool` (saved generated tools, existence only), **V60** `fleet_job_state` / `fleet_run` / `fleet_brief`, **V59** `media_grant`, the multimodal remote-model grants behind invariant `I37` / static `D27` (artifact-scoped, per-vendor remote-vision consent; `media-grant-store.ts` is its SOLE writer, `media-discovery.ts` holds one correlated `EXISTS` read, and `index/media-grant-v59-sql.ts` is the DDL — D27(b) confines the table name to exactly those three files), **V58** `media_pass_cursor` (the resumable multimodal understanding pass), **V57** `cu_session`/`cu_action` (the computer-use session + action stream, `I35`), **V56** `sync_state.configured` (never-set-up connectors — the signal `I29`'s `sync` class gates its append on), **V55** `pr_changed_file` + `pr_files_state`, **V54** `graph_entity.metadata` namespacing (no new table), **V53** the pre-mortem theme tables, **V52** the derived `item.resolve_key`, **V51** the ownership graph. **Derive the number from `INDEXED_SCHEMA_STEPS` in `migrations/step-table.ts`, not from this sentence** — it sat at V55 through four migrations, and later at V59 through five more. [`docs/schema-reference.md`](../../docs/schema-reference.md) is the authoritative dated list.

**V130** (the marked cause, 2026-12-30) — `packages/gateway/src/index/incident-cause-v130-sql.ts`: `incident_cause`, one row per incident record the owner answered for. Its foreign key may be off, so `incident/incident-store.ts` also deletes the rows with their records. Written only by `incident/cause-store.ts` (static D46(d)).

**V129** (Azure DevOps ids, 2026-12-30) — `packages/gateway/src/index/person-azure-devops-v129-sql.ts`: one column, `person.azure_devops_id`, added behind a column probe as `monday_user_id` was.

**V128** (CloudWatch every 2 minutes, 2026-12-30) — `packages/gateway/src/index/cloudwatch-interval-v128-sql.ts`: no table; one `UPDATE` that moves a stored interval of exactly the old default to the new one. The model for changing a connector's default interval, which is stored per install.

**V127** (monitoring alerts, 2026-12-30) — `packages/gateway/src/index/incident-alert-decision-v127-sql.ts`: `incident_alert_decision`, one row per monitoring alert that was decided on (waiting, joined, own, skipped), with a delete trigger on `item`. Written only by `incident/alert-decision-store.ts` (static D46(d)).

**V108** (Phase 10, OR-S4-DATA-INPUTS) — `packages/gateway/src/index/schema-history-v108-sql.ts`: `schema_history`, one row per observation that changes a Snowflake or BigQuery table's column set (or turns it incomplete), written only by `index/schema-history.ts`. Before it, V107 — `packages/gateway/src/index/episodic-memory-v107-sql.ts`: `episodic_pending_turn` (the owner's message and the final answer of a turn, until its session is summarised) and `episodic_memory` (one summary per ended session, with a 384-float BLOB from the local embedder; recall is a cosine scan in the store, no sqlite-vec row). No foreign key, no trigger. Written only by `memory/episodic-store.ts` (static D52). It chains after V106. Previous: **Phase 10 IC5a: V102** — `packages/gateway/src/index/incident-proposal-v102-sql.ts`: `incident_proposal` (the engine's remediation proposals, an atomic status lifecycle, `action_id`, the captured before-state, the single undo) and `incident_engine_state` (the advisory switch), NO foreign key to `incident_record`. V101 is held by the workflow import (PR #2040): the IC5a branch registers a no-op `simpleStep(100, 101, ...)` placeholder (the V95 precedent) that the second PR to merge replaces. Written only by `incident/proposal-store.ts` (static D46(c)). Previous: **Phase 10 IC3: V100** — `packages/gateway/src/index/incident-record-v100-sql.ts`: `incident_record` (one row per incident trigger item, the factual-core hash, `checked_at_ms`, `cited_services` for erasure, the size CHECKs) and `incident_record_version` (immutable `record_json` per version), five indexes whose order and trailing `id` match the list queries (NULL open times sort last with no temp B-tree; the retention predicate is two arms, never a `COALESCE`), NO foreign key to `item`. A `simpleStep(99, 100, ...)`; re-runnable, no backfill. Written only by `incident/incident-store.ts` (static D46(d)); erased with the service that a record cites by `incident/incident-erasure.ts`. Previous: **Phase 28 AD7a: V99** — `packages/gateway/src/index/capture-label-source-v99-sql.ts`: `capture.label_source TEXT NOT NULL DEFAULT 'declared' CHECK IN ('declared','kit')`, guarded by a column probe (`hasColumn`, `migrations/column-steps.ts`) like V98. Previous: **Phase 28 AD5b-2: V98** — `packages/gateway/src/index/user-mcp-write-v98-sql.ts`: `user_mcp_connector.write_paths_json TEXT NOT NULL DEFAULT '[]'`, the directories a user MCP server may write beneath (I15), guarded by a column probe in `migrateIndexedV97ToV98` as V95 is. Written once, by `insertUserMcpConnector`. Previous: **(Phase 28 AD3a-1): V97** — `packages/gateway/src/index/agent-door-v97-sql.ts`: `connector_write_door_approval` (the owner's per-door approval list with the definition hash; written only by `connectors/connector-writes/door-approval-store.ts`, static D49(b)) and the `capture` rebuild (`legacy`, an error code allowed on a `rejected` action; row count checked, re-runnable via a `legacy` column probe). Previous: **Phase 10 IC2: V96** — `packages/gateway/src/index/incident-alert-sources-v96-sql.ts`: the `deployed` and `built_by` relation types, `idx_deployment_items_sha`, and the `regraph_pending_ic2` `_meta` marker (V95 is the `lan_peers.proto_version` migration of FS1, which replaced the no-op placeholder V96 was first built over). Previous: **Phase 10 IC1: V94** — `packages/gateway/src/index/item-history-v94-sql.ts`: `item_history` (allowlisted state-key changes plus `__created` and `__deleted`; NO foreign key and NO trigger by design; the third index serves the prune). Written only by `packages/gateway/src/index/item-history.ts` (static D46(b)). Before it: **Phase 10 MB5: V93** — `packages/gateway/src/index/briefing-v93-sql.ts`: `briefing_run` (one row per composed, skipped or failed briefing; how it started is `fired_by`, never `trigger`, static D44(d)) and `deadline_notice` (the one notice already shown per item) plus an `AFTER DELETE ON item` trigger. Written only by `packages/gateway/src/briefing/briefing-store.ts`. Before it: **Phase 10 MB4: V92** — `packages/gateway/src/index/chat-read-marker-v92-sql.ts`: `chat_read_marker` (the owner's Slack `last_read` per conversation), no trigger. Written only by `packages/gateway/src/index/chat-read-marker-store.ts` (static D24 rule `chat-read-marker-confined`). Before it: **Phase 10 MB1: V91** — `packages/gateway/src/index/work-snapshot-v91-sql.ts`: `work_snapshot` (my open work per service and relation) plus an `AFTER DELETE ON item` cascade trigger. Written only by `packages/gateway/src/index/work-snapshot-store.ts` (static D24 rule `work-snapshot-confined`); the numbers between V64 and V91 are in `index/migrations/step-table.ts` `INDEXED_SCHEMA_STEPS`, the canonical list.


**Previous (Phase 10 FS1): V95** — `packages/gateway/src/index/lan-peer-proto-v95-sql.ts`: `lan_peers.proto_version INTEGER NOT NULL DEFAULT 1 CHECK (1, 2)`, the LAN downgrade ratchet (invariant I56), guarded by a column probe in `migrateIndexedV94ToV95` (`lan_peers` has no `ADD COLUMN IF NOT EXISTS`, and a step must be re-runnable: the suites rewind `user_version`). V94 is the incident engine's item history (IC1), which V95 chains after.

**Previous (Phase 10 IC1): V94** — `packages/gateway/src/index/item-history-v94-sql.ts`: `item_history` (allowlisted state-key changes plus `__created` and `__deleted`; NO foreign key and NO trigger by design; the third index serves the prune). Written only by `packages/gateway/src/index/item-history.ts` (static D46(b)). Before it: **Phase 10 MB5: V93** — `packages/gateway/src/index/briefing-v93-sql.ts`: `briefing_run` (one row per composed, skipped or failed briefing; how it started is `fired_by`, never `trigger`, static D44(d)) and `deadline_notice` (the one notice already shown per item) plus an `AFTER DELETE ON item` trigger. Written only by `packages/gateway/src/briefing/briefing-store.ts`. Before it: **Phase 10 MB4: V92** — `packages/gateway/src/index/chat-read-marker-v92-sql.ts`: `chat_read_marker` (the owner's Slack `last_read` per conversation), no trigger. Written only by `packages/gateway/src/index/chat-read-marker-store.ts` (static D24 rule `chat-read-marker-confined`). Before it: **Phase 10 MB1: V91** — `packages/gateway/src/index/work-snapshot-v91-sql.ts`: `work_snapshot` (my open work per service and relation) plus an `AFTER DELETE ON item` cascade trigger. Written only by `packages/gateway/src/index/work-snapshot-store.ts` (static D24 rule `work-snapshot-confined`); the numbers between V64 and V91 are in `index/migrations/step-table.ts` `INDEXED_SCHEMA_STEPS`, the canonical list.

## Migration Runner Contract

The runner in `packages/gateway/src/index/migrations/runner.ts`:

- First refuses an index whose `user_version` is above the target (`IndexSchemaNewerError`, code `ERR_INDEX_SCHEMA_NEWER`, `index/migrations/schema-refusal.ts`) before writing anything, so a lower target now throws instead of being a no-op. `openGatewaySqlite` and the embedding worker's `setupDb` probe the file read-only first (`refuseNewerIndexFile`), before any write-capable open.
- Applies each `INDEXED_SCHEMA_STEPS` entry in order via `applyIndexedSchemaStep`.
- Wraps each step in **a single transaction**.
- Builds a **fresh** database (`user_version` 0 and nothing but the `_schema_migrations` ledger) with `PRAGMA synchronous = OFF`, then restores the connection's own level and checkpoints a WAL file before returning; an upgrade keeps full durability. See `isFreshIndexDatabase` / `withRelaxedSyncForFreshBuild` in `packages/gateway/src/index/migrations/runner.ts`.
- Writes ONE **pre-migration backup** per run, lazily, before the first step that actually runs (`oneBackupPerRun`); every later step's rollback message names that same backup. A fresh database at version 0 gets none — there is nothing to restore.
- Records each step in `_schema_migrations` on success via `recordMigration`.
- On a thrown step: the transaction is rolled back and a `MigrationRollbackError` is thrown (with the pre-migration backup path in its message when one was written). No ledger entry is recorded for a failed migration — only successful migrations are recorded. The caller must handle the exception.

**Never write a migration that cannot be safely rolled back within a transaction.**

## Pre-migration Backup Rule

The backup is written automatically, ONCE per run, before the first pending step (`oneBackupPerRun`, called through `applyIndexedSchemaStep`; since #1671 — it used to be one per step, so a fresh install wrote 70 backups of an empty database). A fresh database at version 0 gets none. **Never skip it on an upgrade.** If the backup write fails, the migration is **aborted** — this is intentional.

The backup lives at:

```
<dataDir>/backups/pre-migration-<N>-<timestamp>-<uuid>.db.gz
```

(`<uuid>` is a random UUID appended for uniqueness; there is no `V` prefix on the version number, and the file is gzip-compressed with a `.gz` extension.)

The backup policy lives in `index/migrations/migration-backup.ts` (`MigrationBackupOptions`, `oneBackupPerRun`, `pruneOldBackups`). Its `beforeFirstStep` hook runs once per run, after the backup (null for version 0) and BEFORE the first step; a throw stops every step. The gateway's boot (`platform/assemble/index-boot.ts`) uses it to write the desktop app's rollback record (`updater/desktop-migration-record.ts`, Phase 9 slice 4c-2): after a desktop update to this version, `update-state.json` gains `migration: { forVersion, fromSchema, backup, at }`, `backup` being the file name in `backups/`. The app's rollback restores that backup before the older gateway starts, so **a failure to write it refuses the migration** rather than migrating unrecorded. Renaming the backup file pattern breaks the record's name check: change both.

## Migration File Structure

Each migration step is an entry of `INDEXED_SCHEMA_STEPS`. **Preferred shape:** for a straight `CREATE TABLE` / `ALTER TABLE` step with no conditional probe, use the declarative `simpleStep(from, to, description, sqlConstOrArray)` helper — e.g. the V44 egress step is `simpleStep(43, 44, "egress_ledger (provable-locality primitive v44)", EGRESS_LEDGER_V44_SQL)` (see `runner-v44.test.ts`). The hand-written `migrateIndexedV<N>ToV<M>(db, now)` form below remains the escape hatch for steps that need a conditional probe or a batched backfill. The pattern follows:

```typescript
// In packages/gateway/src/index/<topic>-v<N>-sql.ts
export const V<N>_SCHEMA_SQL = `
  CREATE TABLE ...;
  CREATE INDEX ...;
`;

// In packages/gateway/src/index/migrations/hand-written-steps.ts — add and export the step:
export function migrateIndexedVNToVN(db: Database, now: number): void {
  db.transaction(() => {
    dbExec(db, V<N>_SCHEMA_SQL);
    dbExec(db, "PRAGMA user_version = <N>");
    recordMigration(db, <N>, "<description>", now);
  })();
}

// Then import it in steps-v114-plus.ts and append it to STEPS_V114_PLUS, which ends INDEXED_SCHEMA_STEPS:
import { migrateIndexedVNToVN } from "./hand-written-steps.ts";

export const STEPS_V114_PLUS: IndexedSchemaStep[] = [
  // ... existing steps ...
  { fromVersion: <N-1>, toVersion: <N>, apply: migrateIndexedVNToVN },
];
```

See `runner-v31.test.ts` as the canonical test pattern for new migration steps.

**No `down()` function** — Nimbus migrations are append-only and forward-only. If you need to undo a migration, write a new migration that reverses it.

## Append-only Schema Rule

**Never** drop a column, rename a column, or drop a table in a migration unless it was added in the same phase and has no data.

Additive changes only:

- `CREATE TABLE`
- `CREATE INDEX`
- `ALTER TABLE ADD COLUMN`
- `CREATE VIRTUAL TABLE`

If a column rename is truly necessary: add the new column, backfill it, and **leave the old column in place with a deprecation comment**.

## Large Backfill Pattern

Migrations that backfill existing rows must process in batches to avoid locking the DB for extended periods:

```typescript
import { dbRun } from "../../db/write.ts";

const BATCH = 1000;
let offset = 0;
while (true) {
  const rows = db.query("SELECT id FROM table LIMIT ? OFFSET ?").all(BATCH, offset);
  if (rows.length === 0) break;
  db.transaction(() => {
    for (const row of rows) {
      dbRun(db, "UPDATE table SET col = ? WHERE id = ?", [value, row.id]);
    }
  })();
  offset += BATCH;
}
```

**Never process an unbounded number of rows in a single statement inside a migration.**

## `_schema_migrations` Ledger

Columns:

| Column | Type | Notes |
|---|---|---|
| `version` | integer | the `V<N>` number (primary key) |
| `description` | text | from the step definition |
| `applied_at` | integer | unix ms |

The runner inserts a row (`INSERT OR IGNORE`) after each successful migration via `recordMigration`. There is no `status` column — only successful migrations are recorded. **Never write to this table manually.**

## New Table Checklist

When adding a new table, always include:

- A primary key.
- `created_at INTEGER NOT NULL` (unix ms).
- Appropriate indexes for the expected query patterns.
- A `CHECK` constraint on any enum-like column.
- An entry in the schema reference: its SQL on the page of its topic in `docs/schema/`, and a row in the list of tables in [`docs/schema-reference.md`](../../docs/schema-reference.md), the index of those pages (`doc-folders.test.ts` fails without the row).
- All write statements (`INSERT` / `UPDATE` / `DELETE` / `CREATE TABLE` / `CREATE INDEX`) go through `dbRun` / `dbExec` / `dbStmtRun` from `db/write.ts` (invariant `I14`). Direct `db.run(` / `db.exec(` outside the wrapper fails `bun run audit:invariants`.

## Virtual Table Caution

FTS5 and `vec0` virtual tables cannot be created inside a regular `ALTER TABLE` — they must be `CREATE VIRTUAL TABLE` statements.

When deleting rows from a source table that has an FTS5 shadow:

- **Delete from `item` only**: `item_fts` is an external-content table that triggers on `item` keep in step.
- **Never** issue `INSERT INTO item_fts(item_fts) VALUES('rebuild')` inside a migration — that rebuilds the entire index and blocks reads.

## Coverage Gate

`packages/gateway/src/index/migrations/` ≥ **85% line coverage**. Migration steps are covered by the integration test suite (e.g. `runner-v31.test.ts`) which applies all steps against a fresh in-memory SQLite instance on every CI run.

## Authoring Checklist

- [ ] SQL constant created at `packages/gateway/src/index/<topic>-v<N>-sql.ts` with the next sequential version number — no reuse, no gaps.
- [ ] Plain SQL: a `simpleStep(...)` in `steps-v114-plus.ts`. Otherwise a step function `migrateIndexedV<prev>ToV<N>(db, now)` in `hand-written-steps.ts`; wraps in `db.transaction()`; calls `dbExec(db, V<N>_SCHEMA_SQL)`, `dbExec(db, "PRAGMA user_version = <N>")`, and `recordMigration(db, <N>, "description", now)`.
- [ ] Step registered in `STEPS_V114_PLUS` (`steps-v114-plus.ts`), which ends `INDEXED_SCHEMA_STEPS`.
- [ ] All schema changes are additive (`CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE ADD COLUMN`, `CREATE VIRTUAL TABLE`); no drops or renames except for same-phase, no-data items.
- [ ] Backfills process in 1 000-row batches inside `db.transaction()`.
- [ ] No manual writes to `_schema_migrations`.
- [ ] New tables include primary key, `created_at INTEGER NOT NULL`, query-pattern indexes, and `CHECK` constraints on enum columns.
- [ ] FTS5 rows are left to the triggers on `item` — never the `'rebuild'` command.
- [ ] Schema reference updated for any new table: a page in `docs/schema/` and the list in [`docs/schema-reference.md`](../../docs/schema-reference.md).
- [ ] All write statements go through `dbRun` / `dbExec` / `dbStmtRun` from `db/write.ts` — no direct `db.run(` / `db.exec(` (invariant `I14`; `bun run audit:invariants` fails on violations).
- [ ] Integration test added (pattern: `runner-v31.test.ts`) covering the new step; `packages/gateway/src/index/migrations/` line coverage stays ≥ 85%.
