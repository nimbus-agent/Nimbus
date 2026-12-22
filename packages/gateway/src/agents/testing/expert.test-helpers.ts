import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

/** Helper: set up a minimal non-empty DB with both sync connectors registered. */
export function makePopulatedDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const now = Date.now();
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["seed:1", "jira", "issue", "seed:1", "seed item", now, now],
  );
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["github"]);
  db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["slack"]);
  return db;
}
