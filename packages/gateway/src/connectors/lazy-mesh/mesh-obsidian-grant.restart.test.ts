import { describe, expect, test } from "bun:test";
import type { MCPClient } from "@mastra/mcp";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import {
  fakeRevoker,
  internals,
  makePaths,
  memoryLedger,
  NOW,
  note,
  obsidianClient,
  type Revokes,
  setupMeshObsidianGrantTests,
  warnings,
} from "./testing/mesh-obsidian-grant.test-helpers.ts";

const fixture = setupMeshObsidianGrantTests();
const { tree } = fixture;

describe("restartObsidian", () => {
  test("detaches the slot at once and revokes what the ledger names", async () => {
    const t = tree();
    const revokes: Revokes = [];
    let approved = true;
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => approved,
      obsidianGrantRevoker: fakeRevoker(true, revokes),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    const first = obsidianClient(m);
    expect(first).toBeDefined();
    approved = false;
    await m.restartObsidian();
    expect(obsidianClient(m)).toBeUndefined();
    expect(revokes).toEqual([[note(t.vault)], [note(t.vault)]]);
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).not.toBe(first);
    // The ledger is empty and the grant off: the respawn ran no helper.
    expect(revokes).toHaveLength(2);
  });

  test("an in-flight call does not hold the restart, a listing, or the next spawn; the old client disconnects after it", async () => {
    const t = tree();
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianGrantRevoker: fakeRevoker(true, []),
    });
    fixture.mesh = m;
    let disconnected = false;
    const drain = new LazyDrainTracker();
    internals(m).lazySlots.set(LAZY_MESH.obsidian, {
      client: {
        listTools: () => Promise.resolve({}),
        disconnect: () => {
          disconnected = true;
          return Promise.resolve();
        },
      } as unknown as MCPClient,
      idleTimer: undefined,
      drain,
    });
    drain.bump(); // a call in flight on the old child
    const epoch = m.getToolsEpoch();
    const t0 = Date.now();
    await m.restartObsidian();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(obsidianClient(m)).toBeUndefined();
    expect(m.getToolsEpoch()).toBeGreaterThan(epoch);
    // A new spawn is not blocked by the old drain, and gets a fresh drain tracker.
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeDefined();
    expect(internals(m).lazySlots.get(LAZY_MESH.obsidian)?.drain).not.toBe(drain);
    expect(disconnected).toBe(false);
    drain.drop();
    for (let i = 0; i < 10 && !disconnected; i++) await Promise.resolve();
    expect(disconnected).toBe(true);
  });

  test("never rejects: a failed revoke is logged", async () => {
    const t = tree();
    const w = warnings();
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      logger: w.logger,
      obsidianGrantLedger: memoryLedger([t.vault]),
      obsidianGrantRevoker: fakeRevoker(true, [], () => Promise.reject(new Error("exit 1"))),
    });
    fixture.mesh = m;
    await m.restartObsidian();
    expect(w.msgs).toEqual(["obsidian sandbox grants not revoked after the opt-in changed"]);
  });

  test("a spawn decision begun before a restart cannot leave a client after it (serial queue)", async () => {
    const t = tree();
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: {
        active: true,
        revoke: () => {
          calls += 1;
          // The first revoke (the spawn's) is held until the restart has been requested.
          return calls === 1 ? gate.promise : Promise.resolve();
        },
      },
    });
    fixture.mesh = m;
    const spawning = m.ensureObsidianRunning();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const restarting = m.restartObsidian();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // The restart waits for the spawn decision; it has not revoked yet.
    expect(calls).toBe(1);
    gate.resolve();
    await Promise.all([spawning, restarting]);
    expect(calls).toBe(2);
    expect(obsidianClient(m)).toBeUndefined();
  });
});
