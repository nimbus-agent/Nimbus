import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

/** An in-memory index on the current schema, with no rows. The caller closes it. */
export function seededDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}
