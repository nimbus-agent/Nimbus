import { Database } from "bun:sqlite";
import { GRAPH_V7_MIGRATION_SQL } from "../graph-v7-sql.ts";
import { PR_CHANGED_FILE_V55_SQL } from "../pr-changed-file-v55-sql.ts";
import { UNIFIED_ITEM_V3_SCHEMA_SQL } from "../unified-item-v3-sql.ts";

// ---------------------------------------------------------------------------
// File-local test harness. Not exported: importing a `.test.ts` module
// re-executes its `describe`/`test` calls, silently re-running this whole
// suite inside the importer.
// ---------------------------------------------------------------------------

export const makeDb = (): Database => {
  const db = new Database(":memory:");
  db.exec(UNIFIED_ITEM_V3_SCHEMA_SQL);
  db.exec(GRAPH_V7_MIGRATION_SQL);
  db.exec(PR_CHANGED_FILE_V55_SQL);
  return db;
};

export const runIds = (
  db: Database,
  built: { sql: string; vals: Array<string | number> },
): string[] => {
  const rows = db.query(built.sql).all(...built.vals) as Array<{ id: string }>;
  return rows.map((r) => r.id);
};

export const insertGraphRelation = (
  db: Database,
  fromEntityId: string,
  toEntityId: string,
  type: string,
  createdAt: number,
): void => {
  db.query(
    `INSERT INTO graph_relation (from_id, to_id, type, weight, created_at)
     VALUES (?1, ?2, ?3, 1.0, ?4)`,
  ).run(fromEntityId, toEntityId, type, createdAt);
};

// -- graph_entity BRIDGE seeds ------------------------------------------------
//
// Neither `item.id` nor `person.id` joins to `graph_relation.from_id` directly:
// the real populator upserts a `graph_entity` whose `external_id` is the
// item/person id and emits edges FROM that entity's own primary key. These
// helpers build exactly that shape, never `from_id = item.id` directly.
let entitySeq = 0;

const nextEntityId = (): string => {
  entitySeq += 1;
  return `entity-${entitySeq}`;
};

export const insertGraphEntity = (
  db: Database,
  type: string,
  externalId: string,
  label: string,
): string => {
  const id = nextEntityId();
  db.query(`INSERT INTO graph_entity (id, type, external_id, label) VALUES (?1, ?2, ?3, ?4)`).run(
    id,
    type,
    externalId,
    label,
  );
  return id;
};
