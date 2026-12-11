// Phase 8 S5a-2 (plan amendment 13): the runtime's config dir reaches each run's capabilities through the
// scheduler's one context builder, so Climatiq's spend read applies the owner's `[cost]` rules in production;
// without it the read is refused, never answered from defaults.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import pino from "pino";

import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import type { SyncRuntimeContext } from "./types.ts";

const online = async (): Promise<boolean> => true;

function scheduler(extra: Partial<SyncRuntimeContext>) {
  const db = openMemoryIndexDatabase();
  const sched = new SyncScheduler(
    {
      ...unboundSyncCapabilities(),
      db,
      vault: createMemoryVault(),
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter(),
      sandboxCwd: os.tmpdir(),
      credentialFor: () => ({ credential: "personal" }),
      runTeamList: async () => [],
      depth: "full",
      ...extra,
    },
    {},
    { isOnline: online },
  );
  return { db, sched };
}

describe("the scheduler hands the config dir to the capabilities (Phase 8 S5a-2)", () => {
  test("with the runtime's config dir, climatiq's spend read answers", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "nimbus-sched-cfg-"));
    const { db, sched } = scheduler({ configDir: dir });
    try {
      expect(sched.syncContextFor("climatiq").readCostViewSpendForMonth("2026-11")).toEqual({
        ok: true,
        rows: [],
      });
    } finally {
      await sched.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("without it, the read is refused", async () => {
    const { db, sched } = scheduler({});
    try {
      expect(() => sched.syncContextFor("climatiq").readCostViewSpendForMonth("2026-11")).toThrow(
        "not available",
      );
    } finally {
      await sched.stop();
      db.close();
    }
  });
});
