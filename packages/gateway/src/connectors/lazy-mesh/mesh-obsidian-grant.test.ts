/**
 * Phase 9.7 B4b (I15): the mesh side of the Obsidian write grant. The Windows revoke before every
 * Obsidian spawn and after an opt-in change, its fail-closed refusal, the serial queue that keeps a
 * restart's stop after any spawn decision begun before it, the enable-prompt scope, and Obsidian's
 * tools in the dispatcher listing. The revoker is injected (no helper process); the spawned
 * `MCPClient` is real but never connected, so nothing is started.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import { fileObsidianGrantLedger, obsidianGrantLedgerFile } from "./obsidian-grant-ledger.ts";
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
const { tempBase, tree } = fixture;

describe("the Obsidian pre-spawn revoke (Windows) and its ledger", () => {
  test("grant off and an empty ledger: no revoke, no helper run, the spawn proceeds", async () => {
    const t = tree();
    const revokes: Revokes = [];
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => false,
      obsidianGrantRevoker: fakeRevoker(true, revokes),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    expect(revokes).toEqual([]);
    expect(obsidianClient(m)).toBeDefined();
  });

  test("grant on: today's note is revoked and recorded in the ledger BEFORE the client exists", async () => {
    const t = tree();
    const paths = makePaths(t.base);
    const revokes: Revokes = [];
    let clientAtRevoke: MCPClient | undefined;
    let ledgerAtRevoke: readonly string[] = ["unset"];
    const ledger = fileObsidianGrantLedger(obsidianGrantLedgerFile(paths.configDir));
    const m = new LazyConnectorMesh(paths, createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: {
        active: true,
        revoke: (p) => {
          clientAtRevoke = obsidianClient(m);
          ledgerAtRevoke = ledger.load();
          revokes.push([...p]);
          return Promise.resolve();
        },
      },
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    // Only today's daily-note FILE: never the vault, never the root.
    expect(revokes).toEqual([[note(t.vault)]]);
    expect(clientAtRevoke).toBeUndefined();
    expect(ledgerAtRevoke).toEqual([]);
    expect(ledger.load()).toEqual([note(t.vault)]);
    expect(obsidianClient(m)).toBeDefined();
  });

  test("the ledger survives a gateway restart: a note no longer granted is still revoked", async () => {
    const t = tree();
    const paths = makePaths(t.base);
    const first = new LazyConnectorMesh(paths, createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: fakeRevoker(true, []),
    });
    await first.ensureObsidianRunning();
    await first.disconnect();
    // The vault stops being a vault (its .obsidian is gone) while the gateway is down.
    rmSync(join(t.vault, ".obsidian"), { recursive: true, force: true });
    const revokes: Revokes = [];
    const m = new LazyConnectorMesh(paths, createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => false,
      obsidianGrantRevoker: fakeRevoker(true, revokes),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    expect(revokes).toEqual([[note(t.vault)]]);
    const ledger = fileObsidianGrantLedger(obsidianGrantLedgerFile(paths.configDir));
    expect(ledger.load()).toEqual([]);
  });

  test("a failed revoke refuses the spawn, keeps the ledger, and is logged once per failing streak", async () => {
    const t = tree();
    const revokes: Revokes = [];
    let fail = true;
    const w = warnings();
    const store = memoryLedger([join(t.base, "old-vault")]);
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      logger: w.logger,
      obsidianGrantLedger: store,
      obsidianGrantRevoker: fakeRevoker(true, revokes, () =>
        fail ? Promise.reject(new Error("helper exit 1")) : Promise.resolve(),
      ),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeUndefined();
    expect(revokes).toHaveLength(2);
    expect(store.load()).toEqual([join(t.base, "old-vault")]);
    expect(w.msgs.filter((x) => x.includes("could not be revoked"))).toHaveLength(1);
    fail = false;
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeDefined();
    expect(store.load()).toEqual([]);
  });

  test("an unreadable ledger refuses the spawn (fail closed)", async () => {
    const t = tree();
    const paths = makePaths(t.base);
    const file = obsidianGrantLedgerFile(paths.configDir);
    mkdirSync(join(paths.configDir, "sandbox-grants"), { recursive: true });
    writeFileSync(file, "{not json");
    const revokes: Revokes = [];
    const m = new LazyConnectorMesh(paths, createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianGrantRevoker: fakeRevoker(true, revokes),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeUndefined();
    expect(revokes).toEqual([]);
  });

  test("the revoke names only the ledger and this spawn's files: never a vault, a nested one or a root", async () => {
    const t = tree();
    const nested = join(t.vault, "inner");
    mkdirSync(join(nested, ".obsidian"), { recursive: true });
    const revokes: Revokes = [];
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: fakeRevoker(true, revokes),
      obsidianGrantLedger: memoryLedger([join(t.base, "old-note.md")]),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    expect(revokes).toEqual([[join(t.base, "old-note.md"), note(t.vault)]]);
  });

  test("the UTC date changes: the next call detaches the client, revokes yesterday's note and grants today's", async () => {
    const t = tree();
    const revokes: Revokes = [];
    let now = new Date(Date.UTC(2026, 10, 5, 23, 59));
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => now,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: fakeRevoker(true, revokes),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    const first = obsidianClient(m);
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBe(first); // same day: reused
    now = new Date(Date.UTC(2026, 10, 6, 0, 1));
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeDefined();
    expect(obsidianClient(m)).not.toBe(first);
    expect(revokes).toEqual([[note(t.vault)], [note(t.vault), join(t.vault, "2026-11-06.md")]]);
  });

  test("without a grant the date change restarts nothing", async () => {
    const t = tree();
    let now = new Date(Date.UTC(2026, 10, 5, 23, 59));
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => now,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => false,
      obsidianGrantRevoker: fakeRevoker(true, []),
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    const first = obsidianClient(m);
    now = new Date(Date.UTC(2026, 10, 6, 0, 1));
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBe(first);
  });

  test("off Windows the revoker is inert: never called, no ledger written, the spawn proceeds", async () => {
    const t = tree();
    const revokes: Revokes = [];
    const store = memoryLedger([]);
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      obsidianWriteGrantEnabled: () => true,
      obsidianGrantRevoker: fakeRevoker(false, revokes),
      obsidianGrantLedger: store,
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    await m.restartObsidian();
    expect(revokes).toEqual([]);
    expect(store.saves).toBe(0);
  });

  test("the production revoker follows the platform option: inert on linux", async () => {
    const t = tree();
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
      platform: "linux",
    });
    fixture.mesh = m;
    await m.ensureObsidianRunning();
    expect(obsidianClient(m)).toBeDefined();
  });
});

describe("obsidianWriteScope (the enable prompt's preview)", () => {
  test("names the roots as configured, each kept vault's daily-note pattern and each skipped vault", () => {
    const t = tree();
    const nested = join(t.vault, "inner");
    mkdirSync(join(nested, ".obsidian"), { recursive: true });
    const m = new LazyConnectorMesh(makePaths(t.base), createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [t.root],
    });
    fixture.mesh = m;
    expect(m.obsidianWriteScope()).toEqual({
      roots: [t.root],
      notes: [join(t.vault, "YYYY-MM-DD.md")],
      skipped: [{ path: nested, reason: "nested" }],
    });
  });

  test("a vault inside a protected Nimbus directory is skipped by the production rule", () => {
    const base = tempBase();
    const paths = makePaths(base);
    const vault = join(paths.extensionsDir, "v");
    mkdirSync(join(vault, ".obsidian"), { recursive: true });
    const m = new LazyConnectorMesh(paths, createMockVault(), {
      now: () => NOW,
      obsidianVaultPaths: [join(base, "nimbus")],
    });
    fixture.mesh = m;
    expect(m.obsidianWriteScope()).toEqual({
      roots: [join(base, "nimbus")],
      notes: [],
      skipped: [{ path: vault, reason: "protected" }],
    });
  });

  test("no roots: nothing", () => {
    const m = new LazyConnectorMesh(makePaths(tempBase()), createMockVault());
    fixture.mesh = m;
    expect(m.obsidianWriteScope()).toEqual({ roots: [], notes: [], skipped: [] });
  });
});

describe("the dispatcher listing includes Obsidian (review fix 4)", () => {
  function fakeClient(tools: Record<string, unknown>): MCPClient {
    return {
      listTools: () => Promise.resolve(tools),
      disconnect: () => Promise.resolve(),
    } as unknown as MCPClient;
  }

  test("a live Obsidian slot's tools are in the merged map, after the filesystem spawn gate", async () => {
    const gate = Promise.withResolvers<void>();
    const m = new LazyConnectorMesh(makePaths(tempBase()), createMockVault(), {
      now: () => NOW,
      filesystemSpawnGate: gate.promise,
    });
    fixture.mesh = m;
    let obsidianListings = 0;
    internals(m).filesystem = fakeClient({});
    internals(m).lazySlots.set(LAZY_MESH.obsidian, {
      client: {
        listTools: () => {
          obsidianListings += 1;
          return Promise.resolve({
            obsidian_obsidian_append_to_daily_note: { execute: async () => "ok" },
          });
        },
        disconnect: () => Promise.resolve(),
      } as unknown as MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });
    const pending = m.listToolsForDispatcher();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(obsidianListings).toBe(0);
    gate.resolve();
    const merged = await pending;
    expect(Object.keys(merged)).toContain("obsidian_obsidian_append_to_daily_note");
  });
});
