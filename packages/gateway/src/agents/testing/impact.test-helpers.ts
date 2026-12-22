import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}
