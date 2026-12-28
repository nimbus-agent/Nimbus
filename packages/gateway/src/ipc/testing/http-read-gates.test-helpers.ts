import { Database } from "bun:sqlite";
import { afterEach, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHttpInvoker } from "../../agent-runs/agent-http-invoke.ts";
import { applyWritablePragmas } from "../../db/writable-pragmas.ts";
import { materializeMigratedDb } from "../../index/migrated-db-template.ts";
import {
  type ReadOnlyHttpServerHandle,
  type ReadOnlyHttpServerOptions,
  startReadOnlyHttpServer,
} from "../http-server.ts";
export const BOGUS_TOKEN = "read-gates-not-a-real-token";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupHttpReadGatesTests() {
  const handles: ReadOnlyHttpServerHandle[] = [];

  const dirs: string[] = [];

  afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
    for (const dir of dirs.splice(0)) {
      try {
        // maxRetries: 0 — a pinned handle must fail fast, never block the hook (#972, #973).
        rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
      } catch {
        /* a leaked temp dir is the accepted trade-off */
      }
    }
  });

  /** A real server over a fresh migrated index; `toml`, when given, becomes its `nimbus.toml`. */
  function serve(opts: ReadOnlyHttpServerOptions = {}, toml?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-http-read-gates-"));
    dirs.push(dir);
    const dbPath = join(dir, "nimbus.db");
    materializeMigratedDb(dbPath);
    // WAL on the FILE before the server opens anything: the template copy is rollback-journal, and a
    // server mounting a write seam flips it to WAL under its own open read-only handle, which raced
    // on macOS with SQLITE_CANTOPEN (see http-egress-routes.test.ts).
    const setup = new Database(dbPath);
    try {
      expect(applyWritablePragmas(setup)).toBe("wal");
    } finally {
      setup.close();
    }
    if (toml !== undefined) writeFileSync(join(dir, "nimbus.toml"), toml);
    // The agents surface mounts only with the run store AND the invoker; these gates test the pair.
    const agentInvoke: AgentHttpInvoker = async () => ({ ok: true, runId: "x" });
    const wired = opts.agentRuns === undefined ? opts : { agentInvoke, ...opts };
    const cfg = toml === undefined ? wired : { ...wired, configDir: dir };
    const handle = startReadOnlyHttpServer(dbPath, 0, cfg);
    handles.push(handle);
    return `http://127.0.0.1:${String(handle.port)}`;
  }

  return { dirs, serve };
}
