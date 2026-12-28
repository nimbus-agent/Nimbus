import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { engineForConfigDir } from "../../incident/__fixtures__/test-engine.ts";
import {
  assembleOncallPushRuntime as assembleRuntime,
  type OncallPushBootDeps,
  type OncallPushRuntime,
} from "../push-runtime.ts";
export const DAY = 86_400_000;
/** Resolves when the logger is next called; fails (never passes) if that takes over 5s. */
export function nextLog(): { signal: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const signal = new Promise<void>((res, rej) => {
    // Ref'd, and cleared once the logger answers. An unref'd guard is inert exactly when it is
    // needed: if the logger is never called, nothing else is ref'd, and under Bun 1.3 on Windows an
    // unref'd timer never fires then — the file hung at 100% CPU instead of failing after 5 s.
    const guard = setTimeout(() => rej(new Error("logger was never called within 5s")), 5000);
    resolve = () => {
      clearTimeout(guard);
      res();
    };
  });
  return { signal, resolve };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupPushRuntimeTests() {
  let db: Database;

  let configDir: string;

  const logs: string[] = [];

  let onLog: () => void = () => {};

  const boot = (now = 1000) =>
    assembleOncallPushRuntime({
      settleImmediately: true,
      db,
      configDir,
      notifications: { show: () => {} },
      logger: {
        error: (_o, m) => {
          logs.push(m);
          onLog();
        },
      },
      now: () => now,
    });

  beforeEach(() => {
    db = createMemoryIndexDb();
    configDir = mkdtempSync(join(tmpdir(), "oncall-push-rt-"));
    logs.length = 0;
    onLog = () => {};
  });

  // Every runtime a test assembles is stopped, so its live `enabled` reader never outlives it.
  const runtimes: OncallPushRuntime[] = [];

  function assembleOncallPushRuntime(
    deps: Omit<OncallPushBootDeps, "records"> & {
      readonly records?: OncallPushBootDeps["records"];
    },
  ): OncallPushRuntime {
    const rt = assembleRuntime({
      ...deps,
      records: deps.records ?? engineForConfigDir(deps.db, deps.configDir, deps.now ?? Date.now),
    });
    runtimes.push(rt);
    return rt;
  }

  afterEach(() => {
    for (const rt of runtimes.splice(0)) rt.stop();
    db.close();
    rmSync(configDir, { recursive: true, force: true });
  });

  return {
    get db() {
      return db;
    },
    set db(value: typeof db) {
      db = value;
    },
    get configDir() {
      return configDir;
    },
    logs,
    get onLog() {
      return onLog;
    },
    set onLog(value: typeof onLog) {
      onLog = value;
    },
    boot,
    assembleOncallPushRuntime,
  };
}
