import { Database } from "bun:sqlite";
import pino from "pino";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { tryLoadSqliteVec } from "../../index/sqlite-vec-load.ts";
import { MockVault } from "../../vault/mock.ts";

export function freshCtx() {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const events: Array<{ method: string; params: unknown }> = [];
  const ctx = {
    db,
    vault: new MockVault(),
    paths: { dataDir: "/tmp/nimbus-test", runtimeDir: "/tmp/nimbus-test" },
    logger: pino({ level: "silent" }),
    notify: (method: string, params: unknown) => {
      events.push({ method, params });
    },
  };
  return { db, ctx, events };
}
