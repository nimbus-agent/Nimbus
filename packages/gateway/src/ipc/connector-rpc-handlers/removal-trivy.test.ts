// Phase 12 slice 3 (final review M3): `connector remove trivy` while a pass is in flight. The pass
// writes its whole batch at the end, so without the abort the removed findings came back.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import {
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import type { TrivySession } from "../../connectors/lazy-mesh/trivy-runner.ts";
import {
  type FakeRunner,
  fakeRunner,
  itemRows,
  type Workspace,
  workspace,
} from "../../connectors/trivy/trivy-pass.test-helpers.ts";
import { trivyFixtureReport } from "../../connectors/trivy/trivy-report.test-helpers.ts";
import { createTrivySyncable } from "../../connectors/trivy/trivy-syncable.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { Syncable } from "../../sync/types.ts";
import { handleConnectorRemove } from "./removal.ts";

let fixture: RpcFixture;
let w: Workspace;
beforeEach(() => {
  fixture = createRpcFixture();
  w = workspace();
});
afterEach(() => {
  w.cleanup();
  fixture.cleanup();
});

/** A runner whose scans wait for `open()`, so a pass can be held in flight. */
function gatedRunner(): { runner: FakeRunner; open: () => void; scanning: Promise<void> } {
  const runner = fakeRunner();
  let open: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    open = r;
  });
  let started: () => void = () => undefined;
  const scanning = new Promise<void>((r) => {
    started = r;
  });
  const real = runner.exclusive;
  runner.exclusive = (fn) =>
    real((s) => {
      const held: TrivySession = {
        ...s,
        scan: async (repo) => {
          started();
          await gate;
          return s.scan(repo);
        },
      };
      return fn(held);
    });
  return { runner, open: () => open(), scanning };
}

function schedulerWith(syncable: Syncable): { scheduler: SyncScheduler; unregistered: string[] } {
  const unregistered: string[] = [];
  const scheduler = {
    syncableFor: (id: string) => (id === syncable.serviceId ? syncable : undefined),
    unregister: (id: string) => unregistered.push(id),
  } as unknown as SyncScheduler;
  return { scheduler, unregistered };
}

function trivySyncable(runner: FakeRunner): Syncable {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true, offline: true }),
    cacheDir: w.base,
    sandbox: { canConfine: () => null },
    runner,
    roots: () => ({ toml: [w.root(w.ws)], registered: [] }),
    remoteUrl: () => Promise.resolve(null),
  });
}

test("a pass in flight when trivy is removed writes nothing after the removal", async () => {
  const db = fixture.localIndex.getDatabase();
  fixture.localIndex.ensureConnectorSchedulerRegistration("trivy", 60_000, 1_700_000_000_000);
  const repo = w.repo("pay");
  // A first, complete pass indexes the findings.
  const seed = fakeRunner();
  seed.scripts.set(repo, { ok: true, report: trivyFixtureReport() });
  await trivySyncable(seed).sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
  const before = itemRows(db).length;
  expect(before).toBeGreaterThan(0);

  // A second pass is held mid-scan; the owner removes the connector; the pass then resumes.
  const { runner, open, scanning } = gatedRunner();
  runner.scripts.set(repo, { ok: true, report: trivyFixtureReport() });
  const syncable = trivySyncable(runner);
  const pass = syncable.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
  await scanning;
  const { scheduler, unregistered } = schedulerWith(syncable);
  const r = await handleConnectorRemove({
    rec: { serviceId: "trivy" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: scheduler,
    connectorMesh: undefined,
    notify: fixture.notify,
  });
  expect(r.kind).toBe("hit");
  expect((r.value as { itemsDeleted: number }).itemsDeleted).toBe(before);
  expect(unregistered).toContain("trivy");
  expect(itemRows(db)).toHaveLength(0);

  open();
  const result = await pass;
  expect(result.itemsUpserted).toBe(0);
  expect(itemRows(db)).toHaveLength(0);
  expect(runner.scanned).toEqual([repo]);
});

test("a registered syncable with no abort hook is removed as before", async () => {
  fixture.localIndex.ensureConnectorSchedulerRegistration("slack", 60_000, 1_700_000_000_000);
  const plain = {
    serviceId: "slack",
    defaultIntervalMs: 60_000,
    initialSyncDepthDays: 30,
    sync: () => Promise.reject(new Error("not run")),
  } as Syncable;
  const { scheduler, unregistered } = schedulerWith(plain);
  const r = await handleConnectorRemove({
    rec: { serviceId: "slack" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: scheduler,
    connectorMesh: undefined,
    notify: fixture.notify,
  });
  expect(r.kind).toBe("hit");
  expect(unregistered).toContain("slack");
});

test("without a removal the same held pass writes its findings (the race above is real)", async () => {
  const db = fixture.localIndex.getDatabase();
  const repo = w.repo("pay");
  const { runner, open, scanning } = gatedRunner();
  runner.scripts.set(repo, { ok: true, report: trivyFixtureReport() });
  const pass = trivySyncable(runner).sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
  await scanning;
  open();
  const result = await pass;
  expect(result.itemsUpserted).toBeGreaterThan(0);
  expect(itemRows(db)).toHaveLength(result.itemsUpserted);
});
