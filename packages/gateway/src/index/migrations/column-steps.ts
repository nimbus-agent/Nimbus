import type { Database } from "bun:sqlite";
import { dbExec, dbRun, dbTransaction } from "../../db/write.ts";
import { CAPTURE_LABEL_SOURCE_V99_SQL } from "../capture-label-source-v99-sql.ts";
import {
  CALL_BUDGET_V125_DESCRIPTION,
  CALL_BUDGET_V125_SQL,
  PERSON_MONDAY_ID_V125_ALTER_SQL,
} from "../connector-call-budget-v125-sql.ts";
import {
  COST_LINE_QUANTITY_V110_COLUMNS,
  COST_LINE_QUANTITY_V110_DESCRIPTION,
} from "../cost-line-quantity-v110-sql.ts";
import { EXTENSION_PROVENANCE_V105_SQL } from "../extension-provenance-v105-sql.ts";
import { INCIDENT_EXECUTED_AT_V106_SQL } from "../incident-executed-at-v106-sql.ts";
import {
  ITEM_PARENT_V113_ALTER_SQL,
  ITEM_PARENT_V113_DESCRIPTION,
  ITEM_PARENT_V113_SQL,
} from "../item-parent-v113-sql.ts";
import { LAN_PEER_PROTO_V95_SQL } from "../lan-peer-proto-v95-sql.ts";
import { LLM_CONTEXT_WINDOW_V16_ALTER_SQL, LLM_MODELS_V16_SQL } from "../llm-models-v16-sql.ts";
import {
  PERSON_AZURE_DEVOPS_V129_ALTER_SQL,
  PERSON_AZURE_DEVOPS_V129_DESCRIPTION,
} from "../person-azure-devops-v129-sql.ts";
import { PERSON_HANDLES_V5_ALTER_SQL } from "../person-handles-v5-sql.ts";
import { PERSON_LINKED_V4_ALTER_SQL } from "../person-linked-v4-sql.ts";
import {
  POLICY_FREEZE_V118_ALTER_SQL,
  POLICY_FREEZE_V118_DESCRIPTION,
} from "../policy-freeze-v118-sql.ts";
import { USER_MCP_WRITE_V98_SQL } from "../user-mcp-write-v98-sql.ts";

/**
 * Migration steps that add a column, kept out of `runner.ts` (which may not grow). Each is guarded by a
 * column probe: SQLite has no `ADD COLUMN IF NOT EXISTS`, and a step must be re-runnable (the migration
 * suites rewind `user_version` and run every step again).
 */

export function recordMigration(
  db: Database,
  version: number,
  description: string,
  now: number,
): void {
  dbRun(
    db,
    `INSERT OR IGNORE INTO _schema_migrations (version, description, applied_at) VALUES (?, ?, ?)`,
    [version, description, now],
  );
}

function hasColumn(db: Database, table: string, columnName: string): boolean {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === columnName);
}

/** V4 - `person.linked` (moved here from `runner.ts`, unchanged). */
export function migrateIndexedV3ToV4(db: Database, now: number): void {
  dbTransaction(db, () => {
    if (!hasColumn(db, "person", "linked")) {
      dbExec(db, PERSON_LINKED_V4_ALTER_SQL.trim());
    }
    dbRun(
      db,
      `UPDATE person SET linked = 0 WHERE canonical_email IS NULL OR trim(canonical_email) = ''`,
    );
    dbExec(db, "PRAGMA user_version = 4");
    recordMigration(db, 4, "person.linked column", now);
  });
}

/** V5 - the extra `person` handles (moved here from `runner.ts`, unchanged). */
export function migrateIndexedV4ToV5(db: Database, now: number): void {
  dbTransaction(db, () => {
    if (!hasColumn(db, "person", "bitbucket_uuid")) {
      dbExec(db, PERSON_HANDLES_V5_ALTER_SQL.trim());
    }
    dbExec(db, "PRAGMA user_version = 5");
    recordMigration(db, 5, "person bitbucket_uuid + microsoft_user_id + discord_user_id", now);
  });
}

/**
 * V105 - `extension.provenance_json` and `extension.provenance_bundle` (offline provenance
 * re-verification, slice 2; I51).
 */
export function migrateIndexedV104ToV105(db: Database, now: number): void {
  dbTransaction(db, () => {
    const [jsonSql, bundleSql] = EXTENSION_PROVENANCE_V105_SQL;
    if (jsonSql !== undefined && !hasColumn(db, "extension", "provenance_json"))
      dbExec(db, jsonSql);
    if (bundleSql !== undefined && !hasColumn(db, "extension", "provenance_bundle")) {
      dbExec(db, bundleSql);
    }
    dbExec(db, "PRAGMA user_version = 105");
    recordMigration(db, 105, "installed extension provenance and Sigstore bundle", now);
  });
}

/**
 * V106 - `incident_proposal.executed_at_ms` (the incident engine, `nimbus incident undo` with no id). The
 * backfill takes `updated_at_ms` for an executed row that was never undone: nothing else touches such a row
 * after its run finished, so it is the time the run ended.
 */
export function migrateIndexedV105ToV106(db: Database, now: number): void {
  dbTransaction(db, () => {
    const [alterSql, backfillSql] = INCIDENT_EXECUTED_AT_V106_SQL;
    if (alterSql !== undefined && !hasColumn(db, "incident_proposal", "executed_at_ms")) {
      dbExec(db, alterSql);
    }
    if (backfillSql !== undefined) dbExec(db, backfillSql);
    dbExec(db, "PRAGMA user_version = 106");
    recordMigration(
      db,
      106,
      "incident proposal executed-at time (nimbus incident undo, no id)",
      now,
    );
  });
}

/**
 * V98 - `user_mcp_connector.write_paths_json` (Phase 28 AD5b, I15). Guarded by a column probe, as V95 is:
 * SQLite has no `ADD COLUMN IF NOT EXISTS`, and a step must be re-runnable.
 */
export function migrateIndexedV97ToV98(db: Database, now: number): void {
  dbTransaction(db, () => {
    if (!hasColumn(db, "user_mcp_connector", "write_paths_json")) {
      dbExec(db, USER_MCP_WRITE_V98_SQL.trim());
    }
    dbExec(db, "PRAGMA user_version = 98");
    recordMigration(db, 98, "user MCP write directories (Phase 28 AD5b)", now);
  });
}

/** V99 - `capture.label_source` (Phase 28 AD7a, D-AD-13). Guarded by a column probe, as V98 is. */
export function migrateIndexedV98ToV99(db: Database, now: number): void {
  dbTransaction(db, () => {
    if (!hasColumn(db, "capture", "label_source")) {
      dbExec(db, CAPTURE_LABEL_SOURCE_V99_SQL.trim());
    }
    dbExec(db, "PRAGMA user_version = 99");
    recordMigration(db, 99, "capture label source (Phase 28 AD7a)", now);
  });
}

/** V95 - `lan_peers.proto_version` (Phase 10 FS1). */
export function migrateIndexedV94ToV95(db: Database, now: number): void {
  dbTransaction(db, () => {
    if (!hasColumn(db, "lan_peers", "proto_version")) {
      dbExec(db, LAN_PEER_PROTO_V95_SQL.trim());
    }
    dbExec(db, "PRAGMA user_version = 95");
    recordMigration(db, 95, "lan peer protocol version (Phase 10 FS1)", now);
  });
}

/** V110 - `cost_line.consumed_quantity`, `consumed_unit` and `priced` (Phase 7, the Cost Pack, slice 8). */
export function migrateIndexedV109ToV110(db: Database, now: number): void {
  dbTransaction(db, () => {
    // The columns are read ONCE, before any ALTER, by a statement finalized here: a cached statement run again
    // after an ALTER changed the table left the connection unable to close on Windows (the file stayed locked).
    const probe = db.prepare("PRAGMA table_info(cost_line)");
    let present: Set<string>;
    try {
      present = new Set((probe.all() as Array<{ name: string }>).map((r) => r.name));
    } finally {
      probe.finalize();
    }
    for (const c of COST_LINE_QUANTITY_V110_COLUMNS) {
      if (!present.has(c.name)) dbExec(db, c.sql);
    }
    dbExec(db, "PRAGMA user_version = 110");
    recordMigration(db, 110, COST_LINE_QUANTITY_V110_DESCRIPTION, now);
  });
}

/**
 * V113 - `item.parent_item_id` and `idx_item_parent`, and `resolve_key` cleared on existing `review` rows
 * (Phase 8.5, reviews you receive). The probe is finalized before the `ALTER`, as V110's is, for the same reason.
 */
export function migrateIndexedV112ToV113(db: Database, now: number): void {
  dbTransaction(db, () => {
    const probe = db.prepare("PRAGMA table_info(item)");
    let present: boolean;
    try {
      present = (probe.all() as Array<{ name: string }>).some((r) => r.name === "parent_item_id");
    } finally {
      probe.finalize();
    }
    if (!present) dbExec(db, ITEM_PARENT_V113_ALTER_SQL);
    for (const sql of ITEM_PARENT_V113_SQL) dbExec(db, sql);
    dbExec(db, "PRAGMA user_version = 113");
    recordMigration(db, 113, ITEM_PARENT_V113_DESCRIPTION, now);
  });
}

function llmModelsSyncStateHasContextWindowColumn(db: Database): boolean {
  const cols = db.query("PRAGMA table_info(sync_state)").all() as Array<{ name: string }>;
  return cols.some((c) => c.name === "context_window_tokens");
}

/** V16 - `llm_models` and `sync_state.context_window_tokens` (moved here from `runner.ts`, unchanged). */
export function migrateIndexedV15ToV16(db: Database, now: number): void {
  dbTransaction(db, () => {
    dbExec(db, LLM_MODELS_V16_SQL);
    if (!llmModelsSyncStateHasContextWindowColumn(db)) {
      dbExec(db, LLM_CONTEXT_WINDOW_V16_ALTER_SQL.trim());
    }
    dbExec(db, "PRAGMA user_version = 16");
    recordMigration(db, 16, "llm_models table + sync_state.context_window_tokens", now);
  });
}

/** V118 - `policy_anchor_pin.frozen` (Phase 12 Wave 5, `nimbus panic`'s policy freeze). Probe finalized first, as V110's is. */
export function migrateIndexedV117ToV118(db: Database, now: number): void {
  dbTransaction(db, () => {
    const probe = db.prepare("PRAGMA table_info(policy_anchor_pin)");
    let present: boolean;
    try {
      present = (probe.all() as Array<{ name: string }>).some((r) => r.name === "frozen");
    } finally {
      probe.finalize();
    }
    if (!present) dbExec(db, POLICY_FREEZE_V118_ALTER_SQL);
    dbExec(db, "PRAGMA user_version = 118");
    recordMigration(db, 118, POLICY_FREEZE_V118_DESCRIPTION, now);
  });
}

/** V125 - the connector call budget table and `person.monday_user_id`. */
export function migrateIndexedV124ToV125(db: Database, now: number): void {
  dbTransaction(db, () => {
    dbExec(db, CALL_BUDGET_V125_SQL);
    const probe = db.prepare("PRAGMA table_info(person)");
    let present: boolean;
    try {
      present = (probe.all() as Array<{ name: string }>).some((r) => r.name === "monday_user_id");
    } finally {
      probe.finalize();
    }
    if (!present) dbExec(db, PERSON_MONDAY_ID_V125_ALTER_SQL);
    dbExec(db, "PRAGMA user_version = 125");
    recordMigration(db, 125, CALL_BUDGET_V125_DESCRIPTION, now);
  });
}

/** V129 - `person.azure_devops_id`. */
export function migrateIndexedV128ToV129(db: Database, now: number): void {
  dbTransaction(db, () => {
    const probe = db.prepare("PRAGMA table_info(person)");
    let present: boolean;
    try {
      present = (probe.all() as Array<{ name: string }>).some((r) => r.name === "azure_devops_id");
    } finally {
      probe.finalize();
    }
    if (!present) dbExec(db, PERSON_AZURE_DEVOPS_V129_ALTER_SQL);
    dbExec(db, "PRAGMA user_version = 129");
    recordMigration(db, 129, PERSON_AZURE_DEVOPS_V129_DESCRIPTION, now);
  });
}
