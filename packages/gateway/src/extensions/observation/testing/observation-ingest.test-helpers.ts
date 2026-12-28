import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertExtensionRow } from "../../../automation/extension-store.ts";
import { dbRun } from "../../../db/write.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { ObservationIngestDeps } from "../observation-ingest.ts";
export const EXT = "com.example.a";
export const RUN = "ext_com_example_a.1700000000000.deadbeef";

export function body(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    label: { extensionId: EXT, version: "1.0.0" },
    seq: 0,
    runStart: true,
    os: "linux",
    networkObserved: true,
    fromMs: 1000,
    toMs: 61_000,
    final: false,
    entries: [
      { o: "used", h: "api.github.com", p: 443, n: 2 },
      { o: "refused", h: "undeclared.invalid", p: 0, n: 3 },
    ],
    dropped: 0,
    ...over,
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupObservationIngestTests() {
  let root: string;

  let dir: string;

  let db: Database;

  let logs: string[];

  let nowMs: number;

  function deps(over: Partial<ObservationIngestDeps> = {}): ObservationIngestDeps {
    return {
      db,
      dir,
      now: () => nowMs,
      isInstalled: (id) => id === EXT,
      serviceIdFor: (id) => (id === EXT ? "ext_com_example_a" : undefined),
      log: (l) => logs.push(l),
      ...over,
    };
  }

  function put(name: string, b: Record<string, unknown> | string): string {
    const path = join(dir, name);
    writeFileSync(path, typeof b === "string" ? b : JSON.stringify(b));
    return path;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "obs-ingest-"));
    dir = join(root, "obs");
    mkdirSync(dir);
    db = new Database(join(root, "i.db"));
    dbRun(db, "PRAGMA foreign_keys = ON");
    runIndexedSchemaMigrations(db, 82);
    insertExtensionRow(db, {
      id: EXT,
      version: "1.0.0",
      install_path: join(root, "install"),
      manifest_hash: "m",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
    logs = [];
    // Small, so the 90-day age-out at the end of each pass removes none of these windows.
    nowMs = 1_000_000;
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  return {
    get root() {
      return root;
    },
    get dir() {
      return dir;
    },
    get db() {
      return db;
    },
    get logs() {
      return logs;
    },
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: typeof nowMs) {
      nowMs = value;
    },
    deps,
    put,
  };
}
