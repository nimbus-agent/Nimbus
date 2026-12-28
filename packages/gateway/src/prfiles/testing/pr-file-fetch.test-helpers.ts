import { Database } from "bun:sqlite";
import { EMPTY_NIMBUS_VAULT } from "../../connectors/connector-sync-test-helpers.ts";
import { PR_CHANGED_FILE_V55_SQL } from "../../index/pr-changed-file-v55-sql.ts";
import { buildSyncCapabilities } from "../../sync/sync-capabilities.ts";
import type { SyncContext } from "../../sync/types.ts";
import type { ChangedFileRow } from "../pr-changed-file-store.ts";

export function makeDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`CREATE TABLE item (id TEXT PRIMARY KEY, service TEXT NOT NULL, type TEXT NOT NULL,
    external_id TEXT NOT NULL, modified_at INTEGER NOT NULL, url TEXT)`);
  db.exec(`CREATE TABLE graph_entity (id TEXT PRIMARY KEY, type TEXT NOT NULL)`);
  db.exec(PR_CHANGED_FILE_V55_SQL);
  return db;
}

export function addPr(db: Database, id: string, extId: string, modified: number): void {
  db.exec(
    `INSERT INTO item VALUES ('${id}','github','pr','${extId}', ${String(modified)}, 'https://github.com/o/r/pull/1')`,
  );
}

export const GH_SCOPE = { webOrigin: "https://github.com" } as const;

export const row = (path: string): ChangedFileRow => ({
  path,
  status: "modified",
  counterpartPath: null,
});

export type WarnRecord = { readonly fields: Record<string, unknown>; readonly msg: string };

/** Only the two fields the driver touches; cast keeps the fake honest about that. */
export function fakeCtx(db: Database, acquired: string[], warns?: WarnRecord[]): SyncContext {
  return {
    ...buildSyncCapabilities({ vault: EMPTY_NIMBUS_VAULT, db, depth: "full" }, "github"),
    logger: {
      warn: (fields: Record<string, unknown>, msg: string) => {
        warns?.push({ fields, msg });
      },
      info: () => undefined,
    } as unknown as SyncContext["logger"],
    rateLimiter: {
      tryAcquire: async (s: string) => {
        acquired.push(s);
        return true;
      },
    } as unknown as SyncContext["rateLimiter"],
  } as unknown as SyncContext;
}
