import { Database } from "bun:sqlite";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { insertWatcher } from "../watcher-store.ts";

export function makeDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

export function insertAlertFiredWatcher(
  db: Database,
  name: string,
  conditionJson: string,
  createdAt: number,
): string {
  return insertWatcher(db, {
    name,
    enabled: 1,
    condition_type: "alert_fired",
    condition_json: conditionJson,
    action_type: "notify",
    action_json: "{}",
    created_at: createdAt,
  });
}

export function insertSentryAlert(
  db: Database,
  externalId: string,
  title: string,
  t0: number,
): void {
  upsertIndexedItem(db, {
    service: "sentry",
    type: "alert",
    externalId,
    title,
    modifiedAt: t0 + 1000,
    syncedAt: t0 + 1000,
  });
}
