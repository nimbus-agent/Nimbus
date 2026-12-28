import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";

export function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

/** Insert an item directly, bypassing the populator, to simulate pre-existing data. */
export function insertRawItem(
  db: Database,
  o: {
    service: string;
    type: string;
    externalId: string;
    title: string;
    body: string;
    at: number;
    metadata?: Record<string, unknown>;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, metadata, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      `${o.service}:${o.externalId}`,
      o.service,
      o.type,
      o.externalId,
      o.title,
      o.body,
      o.at,
      o.at,
      JSON.stringify(o.metadata ?? { repo: "acme/app" }),
    ],
  );
}
