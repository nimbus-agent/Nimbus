/**
 * Test-only: what every HTTP-surface harness sets up before it boots a server — a migrated SQLite
 * file in a fresh temp dir, a handle of the harness's own on it, and a clock a test can advance.
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeMigratedDb } from "../index/migrated-db-template.ts";
import type { ReadOnlyHttpServerHandle } from "../ipc/http-server.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import { runQuietly } from "./harness-teardown.ts";

export type HttpHarness = {
  readonly dbPath: string;
  /** The harness's own writable handle, for seeding and asserting; the server opens its own. */
  readonly db: Database;
  readonly nowMs: () => number;
  advance(ms: number): void;
  /** Stops the server, closes the handle and removes the temp dir. */
  stop(handle: ReadOnlyHttpServerHandle): void;
};

export function createHttpHarness(tmpPrefix: string): HttpHarness {
  const tmpDir = mkdtempSync(join(tmpdir(), tmpPrefix));
  const dbPath = join(tmpDir, "nimbus.db");

  // Materialize a migrated database at `dbPath` and hold no handle on it: the server opens its
  // own readonly + writable handles, so a lingering setup connection would be a second writer.
  // This copies a template migrated once per process rather than replaying every migration per
  // harness — `materializeMigratedDb` closes its builder connection before copying, so the file
  // it leaves is complete and unowned.
  materializeMigratedDb(dbPath);

  ensureFullSqlite();
  const db = new Database(dbPath, { create: false, readwrite: true });

  let clockMs = Date.now();

  return {
    dbPath,
    db,
    nowMs: () => clockMs,
    advance(ms: number): void {
      clockMs += ms;
    },
    stop(handle: ReadOnlyHttpServerHandle): void {
      runQuietly([
        () => handle.stop(),
        () => db.close(),
        () => rmSync(tmpDir, { recursive: true, force: true }),
      ]);
    },
  };
}
