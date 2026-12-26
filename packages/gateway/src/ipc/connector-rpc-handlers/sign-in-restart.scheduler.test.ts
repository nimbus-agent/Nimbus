/** `connector.auth` against the real scheduler: the three ways a sign-in used to leave a connector stopped. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../../index/local-index.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { ctxFor, OK, online } from "../../sync/testing/scheduler.coverage.test-helpers.ts";
import { sleep } from "../../sync/testing/scheduler.test-helpers.ts";
import type { Syncable, SyncResult } from "../../sync/types.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";

let db: Database;
let vault: NimbusVault;
let sched: SyncScheduler;

beforeEach(async () => {
  db = openMemoryIndexDatabase();
  vault = createMockVault();
  await vault.set("github.pat", "ghp_old");
  sched = new SyncScheduler(ctxFor(db, { vault }), {}, { isOnline: online, random: () => 0 });
});

afterEach(async () => {
  await sched.stop();
  db.close();
});

function signIn(using: NimbusVault = vault): Promise<unknown> {
  return authenticateConnector({
    rec: { service: "github", token: "ghp_new" },
    vault: using,
    localIndex: new LocalIndex(db),
    openUrl: async () => {},
    syncScheduler: sched,
    connectorMesh: undefined,
    runCredentialProbe: async () => ({ kind: "valid" }),
  });
}

function github(sync: () => Promise<SyncResult>): Syncable {
  return { serviceId: "github", defaultIntervalMs: 3_600_000, initialSyncDepthDays: 30, sync };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i += 1) await sleep(10);
}

describe("connector.auth and the running scheduler", () => {
  test("five failures, a sign-in, and the next tick runs the sync without force", async () => {
    let failing = true;
    let good = 0;
    sched.register(
      github(async () => {
        if (failing) throw new Error("boom");
        good += 1;
        return OK;
      }),
    );
    for (let i = 0; i < 5; i += 1) await expect(sched.forceSync("github")).rejects.toThrow();
    sched.start();
    failing = false;
    await sleep(80);
    expect(good).toBe(0);
    await signIn();
    await until(() => good > 0);
    expect(good).toBe(1);
  });

  test("a run in flight that then fails does not undo the sign-in", async () => {
    const runs: PromiseWithResolvers<SyncResult>[] = [];
    sched.register(
      github(() => {
        const run = Promise.withResolvers<SyncResult>();
        runs.push(run);
        return run.promise;
      }),
    );
    for (let i = 0; i < 4; i += 1) {
      const forced = sched.forceSync("github");
      await until(() => runs.length > i);
      runs[i]?.reject(new Error("boom"));
      await expect(forced).rejects.toThrow();
    }
    const fifth = sched.forceSync("github").catch(() => "failed");
    await until(() => runs.length === 5);
    await signIn();
    runs[4]?.reject(new Error("boom"));
    expect(await fifth).toBe("failed");
    expect(loadSchedulerState(db, "github")?.status).toBe("ok");
    await until(() => runs.length === 6);
    expect(runs).toHaveLength(6);
    runs[5]?.resolve(OK);
  });

  test("a run that finds the key gone in the middle of the sign-in does not wait an interval", async () => {
    let good = 0;
    sched.register(
      github(async () => {
        good += 1;
        return OK;
      }),
    );
    // The handler deletes the old PAT before it writes the new one: a run looks in between.
    const looking: NimbusVault = {
      get: (key) => vault.get(key),
      set: (key, value) => vault.set(key, value),
      listKeys: (prefix) => vault.listKeys(prefix),
      delete: async (key) => {
        await vault.delete(key);
        if (key === "github.pat") await sched.forceSync("github");
      },
    };
    await signIn(looking);
    expect(good).toBe(0);
    expect(loadSchedulerState(db, "github")?.next_sync_at ?? 0).toBeLessThanOrEqual(Date.now());
    sched.start();
    await until(() => good > 0);
    expect(good).toBe(1);
  });
});
