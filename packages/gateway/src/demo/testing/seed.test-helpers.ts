import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";

export type FreshDemoRoot = {
  readonly db: Database;
  readonly configDir: string;
  readonly dataDir: string;
};

/**
 * `fresh()` gives an empty index and empty demo folders; everything it made is gone after each test. What a test
 * started on them it hands to `stopFirst`, which runs before they go.
 */
export function setupSeedTests(): {
  readonly fresh: () => FreshDemoRoot;
  readonly stopFirst: (stop: () => void) => void;
} {
  const stops: (() => void)[] = [];
  const dbs: Database[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    for (const db of dbs.splice(0)) db.close();
    for (const r of roots.splice(0))
      rmSync(r, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return {
    stopFirst: (stop) => {
      stops.push(stop);
    },
    fresh: () => {
      const root = mkdtempSync(join(tmpdir(), "nimbus-demo-seed-"));
      roots.push(root);
      const configDir = join(root, "config");
      const dataDir = join(root, "data");
      mkdirSync(configDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      const db = new Database(":memory:");
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
      dbs.push(db);
      return { db, configDir, dataDir };
    },
  };
}

/** The `n` of a `SELECT COUNT(*) AS n` query. */
export function count(db: Database, sql: string, params: unknown[] = []): number {
  const row = db.query(sql).get(...(params as [])) as { n: number } | null;
  return row?.n ?? 0;
}
