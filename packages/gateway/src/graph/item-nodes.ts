/** The graph nodes that stand for one item each. */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";
import type { ItemLinkedEntityType } from "./relationship-graph.ts";

/**
 * The type of the node that has an item's id as its key, by the item's type. Null when the item has no node of its
 * own: a commit is told by its sha, a package by its version, a review by who wrote it, and items share those. A
 * data model with a `dataModelKey` has its node under that key, which others name too: no sync deletes one alone, and
 * the erasure of a service takes them (`service-nodes.ts`).
 */
const NODE_TYPE_OF_ITEM = {
  pr: "pr",
  issue: "issue",
  ci_run: "ci_run",
  deployment: "deployment",
  alert: "alert",
  message: "message",
  incident: "incident",
  error_issue: "error_issue",
  git_commit: null,
  dependency: null,
  api_endpoint: "api_endpoint",
  code_symbol: "symbol",
  obsidian_note: "obsidian_note",
  data_model: "data_model",
  dashboard: "dashboard",
  data_quality_test: "data_quality_test",
  review: null,
} as const satisfies Readonly<Record<ItemLinkedEntityType, string | null>>;

const NODE_TYPES_SQL = Object.values(NODE_TYPE_OF_ITEM)
  .filter((type) => type !== null)
  .map((type) => `'${type}'`)
  .join(", ");
const IS_ITEM_NODE = `type IN (${NODE_TYPES_SQL})`;

const DELETE_CHUNK = 500;
const marksFor = (values: readonly string[]): string => values.map(() => "?").join(", ");

/** The node an indexed item is linked to, or undefined when the populator never graphed it. */
export function itemNodeId(db: Database, itemId: string): string | undefined {
  const row = db
    .query(
      `SELECT id FROM graph_entity WHERE external_id = ? AND ${IS_ITEM_NODE} ORDER BY type LIMIT 1`,
    )
    .get(itemId) as { id: string } | null;
  return row?.id;
}

/** In chunks: a service can have more items than one statement may have parameters. */
export function deleteNodesOfItems(db: Database, itemIds: readonly string[]): void {
  for (let i = 0; i < itemIds.length; i += DELETE_CHUNK) {
    const ids = itemIds.slice(i, i + DELETE_CHUNK);
    const files = filesDefining(db, ids);
    dbRun(
      db,
      `DELETE FROM graph_entity WHERE external_id IN (${marksFor(ids)}) AND ${IS_ITEM_NODE}`,
      ids,
    );
    dropFilesWithoutSymbols(db, files);
  }
}

/** The files the symbols among these items are defined in, at most one for each. */
function filesDefining(db: Database, itemIds: readonly string[]): string[] {
  const rows = db
    .query(
      `SELECT DISTINCT r.to_id AS id FROM graph_entity s
         JOIN graph_relation r ON r.from_id = s.id AND r.type = 'defined_in'
        WHERE s.type = 'symbol' AND s.external_id IN (${marksFor(itemIds)})`,
    )
    .all(...itemIds) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * A file is in the graph for its symbols and for who owns it. Once its last symbol is gone, the edge the symbols
 * brought goes too, and then the file itself, unless the ownership pass still holds it (`reapOrphansForRoot`).
 */
function dropFilesWithoutSymbols(db: Database, fileIds: readonly string[]): void {
  if (fileIds.length === 0) return;
  const files = marksFor(fileIds);
  dbRun(
    db,
    `DELETE FROM graph_relation WHERE type = 'in_repo' AND from_id IN (${files})
       AND NOT EXISTS (SELECT 1 FROM graph_relation d
                        WHERE d.to_id = graph_relation.from_id AND d.type = 'defined_in')`,
    [...fileIds],
  );
  dbRun(
    db,
    `DELETE FROM graph_entity WHERE id IN (${files})
       AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.from_id = graph_entity.id)
       AND NOT EXISTS (SELECT 1 FROM graph_relation r WHERE r.to_id = graph_entity.id)`,
    [...fileIds],
  );
}

/** In `_meta`, by raw SQL: `ALLOWED_META_KEYS` guards the accessors IPC can reach. */
const DONE_KEY = "symbols_without_item_dropped";

/**
 * Until 2026-12-28 a function that vanished from the code stayed in the graph. Drops the ones left from then, once
 * per index, and says how many there were.
 */
export function dropSymbolsWithoutItemOnce(db: Database): number {
  if (db.query("SELECT 1 FROM _meta WHERE key = ?").get(DONE_KEY) !== null) return 0;
  return dbTransaction(db, () => {
    const gone = db
      .query(
        `SELECT external_id AS id FROM graph_entity
          WHERE type = 'symbol' AND NOT EXISTS (SELECT 1 FROM item i WHERE i.id = graph_entity.external_id)`,
      )
      .all() as { id: string }[];
    deleteNodesOfItems(
      db,
      gone.map((r) => r.id),
    );
    dbRun(db, "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, '1')", [DONE_KEY]);
    return gone.length;
  });
}
