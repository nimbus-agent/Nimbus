import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupExtensionTestDirs, setupFreshExtensionDb } from "../../test/fixtures/extension.ts";
import { planNothing } from "../../test/helpers/empty-update-plan.ts";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import {
  isInstalledAsDependency,
  setInstalledAsDependency,
} from "../automation/extension-store.ts";
import { forwardDeps, recordInstall, reverseDeps } from "../extensions/dependency-store.ts";
import { newestPrevVersion, prevVersionDir } from "../extensions/version-store.ts";
import { dispatchAutomationRpc, orphanedDependenciesOrNone } from "./automation-rpc.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import { seedExtensionRow } from "./testing/automation-rpc.test-helpers.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

describe("extension.enable / disable / remove", () => {
  // None of the three needs a mesh, and `remove` reports ok even when install_path is missing
  // from disk — its cleanup is best-effort.
  test.each([
    ["enable an existing extension", "extension.enable", "/p/a"],
    ["disable an existing extension", "extension.disable", "/p/a"],
    ["remove with a non-existent install_path", "extension.remove", "/definitely/not/a/real/path"],
  ])("%s returns ok:true", async (_label, method, installPath) => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", installPath);
    const out = await dispatchAutomationRpc({
      method,
      params: { id: "com.example.a" },
      db,
    });
    expect((out as { value: { ok: boolean } }).value.ok).toBe(true);
  });

  test.each([
    ["enable", true],
    ["disable", true],
    ["remove", true],
    ["enable", false],
    ["disable", false],
    ["remove", false],
  ])("extension.%s is announced (installed: %p)", async (action, installed) => {
    const id = "com.example.a";
    const db = seededDb();
    if (installed) seedExtensionRow(db, id, "/definitely/not/a/real/path");
    const announced: unknown[] = [];
    setGatewayEventBroadcast((method, params) => announced.push({ method, ...params }));
    try {
      const run = dispatchAutomationRpc({ method: `extension.${action}`, params: { id }, db });
      // The other two answer `ok: false` for an extension that is not there.
      if (action === "remove" && !installed) await expect(run).rejects.toThrow("not found");
      else await run;
    } finally {
      setGatewayEventBroadcast(undefined);
    }
    expect(announced).toMatchObject([
      {
        method: "gateway.event",
        kind: "extension.stateChanged",
        payload: { extensionId: id, action, ok: installed },
      },
    ]);
  });

  test("enable returns ok:false for missing extension", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "extension.enable",
      params: { id: "com.missing" },
      db,
    });
    expect((out as { value: { ok: boolean } }).value.ok).toBe(false);
  });

  test("disable invokes mesh.stopExtensionClient when mesh is provided", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.example.a", "/p/a");
    const stopped: string[] = [];
    const mesh = {
      async stopExtensionClient(id: string): Promise<void> {
        stopped.push(id);
      },
      isExtensionRunning: () => false,
      async removeExtensionSandbox(): Promise<void> {},
    };
    const out = await dispatchAutomationRpc({
      method: "extension.disable",
      params: { id: "com.example.a" },
      db,
      mesh,
    });
    expect((out as { value: { ok: boolean } }).value.ok).toBe(true);
    expect(stopped).toContain("com.example.a");
  });

  test("disable does not invoke mesh for a missing extension", async () => {
    const db = seededDb();
    let invoked = 0;
    const mesh = {
      async stopExtensionClient(): Promise<void> {
        invoked++;
      },
      isExtensionRunning: () => false,
      async removeExtensionSandbox(): Promise<void> {},
    };
    const out = await dispatchAutomationRpc({
      method: "extension.disable",
      params: { id: "com.missing" },
      db,
      mesh,
    });
    expect((out as { value: { ok: boolean } }).value.ok).toBe(false);
    expect(invoked).toBe(0);
  });

  test("remove deletes the row and best-effort removes the install dir", async () => {
    const db = seededDb();
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-rm-"));
    try {
      seedExtensionRow(db, "com.example.a", tmpDir);
      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "com.example.a" },
        db,
      });
      expect((out as { value: { ok: boolean } }).value.ok).toBe(true);
      expect(db.query("SELECT id FROM extension WHERE id = ?").get("com.example.a")).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("extension.remove deletes the extension's version store", async () => {
    const db = seededDb();
    const root = mkdtempSync(join(tmpdir(), "nimbus-ext-rm-vs-"));
    try {
      const extensionsDir = join(root, "extensions");
      const installPath = join(extensionsDir, "com.example.a");
      mkdirSync(installPath, { recursive: true });
      seedExtensionRow(db, "com.example.a", installPath);
      mkdirSync(prevVersionDir(extensionsDir, "com.example.a", "1.0.0"), { recursive: true });
      expect(newestPrevVersion(extensionsDir, "com.example.a")).toBe("1.0.0");

      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "com.example.a" },
        db,
        extensionsDir,
      });
      expect((out as { value: { ok: boolean } }).value.ok).toBe(true);

      // A later fresh install of the same id finds no prev/.
      expect(newestPrevVersion(extensionsDir, "com.example.a")).toBeUndefined();
      expect(existsSync(installPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("remove rejects missing extension with AutomationRpcError", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "com.missing" },
        db,
      }),
    ).rejects.toThrow(/not found/i);
  });

  test("remove refuses when reverseDeps is non-empty and --force not set", async () => {
    const db = seededDb();
    seedExtensionRow(db, "com.shared.A", "/p/A");
    seedExtensionRow(db, "com.example.B", "/p/B");
    recordInstall(
      db,
      "com.example.B",
      "1.0.0",
      [{ id: "com.shared.A", range: "^1.0.0", resolvedVersion: "1.0.0", registry: null }],
      Date.now(),
    );

    await expect(
      dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "com.shared.A" },
        db,
      }),
    ).rejects.toThrow(/reverse_dep_blocked/);

    expect(db.query("SELECT id FROM extension WHERE id = ?").get("com.shared.A")).not.toBeNull();
  });

  test("remove with force:true removes the extension and clears its forward deps", async () => {
    const db = seededDb();
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-force-rm-"));
    try {
      seedExtensionRow(db, "com.shared.A", tmpDir);
      seedExtensionRow(db, "com.example.B", "/p/B");
      recordInstall(
        db,
        "com.example.B",
        "1.0.0",
        [{ id: "com.shared.A", range: "^1.0.0", resolvedVersion: "1.0.0", registry: null }],
        Date.now(),
      );
      recordInstall(db, "com.shared.A", "1.0.0", [], Date.now());

      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "com.shared.A", force: true },
        db,
      });
      expect((out as { value: { ok: boolean } }).value.ok).toBe(true);

      expect(db.query("SELECT id FROM extension WHERE id = ?").get("com.shared.A")).toBeNull();

      expect(forwardDeps(db, "com.shared.A")).toHaveLength(0);

      expect(reverseDeps(db, "com.shared.A")).toHaveLength(1);
      expect(reverseDeps(db, "com.shared.A")[0]?.extensionId).toBe("com.example.B");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("remove returns the dependency-installed members only it needed, dependents first", async () => {
    const db = seededDb();
    const root = mkdtempSync(join(tmpdir(), "nimbus-ext-rm-orphans-"));
    try {
      for (const id of ["pack", "pack2", "inner", "code.a", "lib", "shared", "explicit"]) {
        mkdirSync(join(root, id), { recursive: true });
        seedExtensionRow(db, id, join(root, id));
      }
      for (const id of ["inner", "code.a", "lib", "shared"]) setInstalledAsDependency(db, id, true);
      const dep = (on: string) => ({
        id: on,
        range: "^1.0.0",
        resolvedVersion: "1.0.0",
        registry: null,
      });
      recordInstall(db, "pack", "1.0.0", [dep("inner"), dep("shared"), dep("explicit")], 1);
      recordInstall(db, "pack2", "1.0.0", [dep("shared")], 1);
      recordInstall(db, "inner", "1.0.0", [dep("code.a")], 1);
      recordInstall(db, "code.a", "1.0.0", [dep("lib")], 1);

      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "pack" },
        db,
      });
      expect((out as { value: unknown }).value).toEqual({
        ok: true,
        orphanedDependencies: ["inner", "code.a", "lib"],
      });
      // Only the removed id goes; the orphans are offered, not removed.
      expect(db.query("SELECT id FROM extension WHERE id = 'inner'").get()).not.toBeNull();
      expect(forwardDeps(db, "pack")).toHaveLength(0);

      // Removing them in the returned order never trips reverse_dep_blocked.
      for (const id of ["inner", "code.a", "lib"]) {
        await dispatchAutomationRpc({ method: "extension.remove", params: { id }, db });
      }
      expect(isInstalledAsDependency(db, "shared")).toBe(true);
    } finally {
      await rmDirWithRetry(root);
    }
  });

  test("a throwing orphan walk offers nothing and the removal still completes", async () => {
    const db = seededDb();
    const root = mkdtempSync(join(tmpdir(), "nimbus-ext-rm-walk-throws-"));
    try {
      for (const id of ["pack", "member"]) {
        mkdirSync(join(root, id), { recursive: true });
        seedExtensionRow(db, id, join(root, id));
      }
      recordInstall(
        db,
        "pack",
        "1.0.0",
        [{ id: "member", range: "^1.0.0", resolvedVersion: "1.0.0", registry: null }],
        1,
      );
      // The walk reads the marker column; without it every marker read throws.
      db.run("ALTER TABLE extension DROP COLUMN installed_as_dependency");
      expect(() => isInstalledAsDependency(db, "member")).toThrow();

      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "pack" },
        db,
      });
      expect((out as { value: unknown }).value).toEqual({ ok: true, orphanedDependencies: [] });
      expect(db.query("SELECT id FROM extension WHERE id = 'pack'").get()).toBeNull();
      // The edges went too, so the member is not left blocked by a removed dependent.
      expect(reverseDeps(db, "member")).toHaveLength(0);
    } finally {
      await rmDirWithRetry(root);
    }
  });

  test("orphanedDependenciesOrNone returns the walk's result, or none when it throws", () => {
    const db = seededDb();
    expect(orphanedDependenciesOrNone(db, "x", () => ["a"])).toEqual(["a"]);
    expect(
      orphanedDependenciesOrNone(db, "x", () => {
        throw new Error("boom");
      }),
    ).toEqual([]);
  });

  test("remove with force:true offers the removed member's own orphans, not the pack's", async () => {
    const db = seededDb();
    const root = mkdtempSync(join(tmpdir(), "nimbus-ext-rm-force-orphans-"));
    try {
      for (const id of ["pack", "member", "lib", "sibling"]) {
        mkdirSync(join(root, id), { recursive: true });
        seedExtensionRow(db, id, join(root, id));
      }
      for (const id of ["member", "lib", "sibling"]) setInstalledAsDependency(db, id, true);
      const dep = (on: string) => ({
        id: on,
        range: "^1.0.0",
        resolvedVersion: "1.0.0",
        registry: null,
      });
      recordInstall(db, "pack", "1.0.0", [dep("member"), dep("sibling")], 1);
      recordInstall(db, "member", "1.0.0", [dep("lib")], 1);

      const forced = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "member", force: true },
        db,
      });
      expect((forced as { value: unknown }).value).toEqual({
        ok: true,
        orphanedDependencies: ["lib"],
      });
      await dispatchAutomationRpc({ method: "extension.remove", params: { id: "lib" }, db });

      // pack -> member now dangles; removing the pack offers only what is still installed.
      const out = await dispatchAutomationRpc({
        method: "extension.remove",
        params: { id: "pack" },
        db,
      });
      expect((out as { value: unknown }).value).toEqual({
        ok: true,
        orphanedDependencies: ["sibling"],
      });
    } finally {
      await rmDirWithRetry(root);
    }
  });
});

describe("extension.sync (removed)", () => {
  test("is no longer an automation method", async () => {
    const { db } = setupFreshExtensionDb();
    try {
      const out = await dispatchAutomationRpc({ method: "extension.sync", params: {}, db });
      expect(out.kind).toBe("miss");
    } finally {
      cleanupExtensionTestDirs();
    }
  });
});

describe("extension.checkForUpdates / extension.update (T2 PR 3)", () => {
  test("extension.checkForUpdates routes to dispatchAutoUpdateRpc when wired", async () => {
    const { AutoUpdateCache } = await import("../extensions/auto-update-cache.ts");
    const { _resetAutoUpdateMutexForTests } = await import("../extensions/auto-update-rpc.ts");
    _resetAutoUpdateMutexForTests();
    const { db } = setupFreshExtensionDb();
    try {
      const cache = new AutoUpdateCache();
      const out = await dispatchAutomationRpc({
        method: "extension.checkForUpdates",
        params: {},
        db,
        autoUpdate: {
          cache,
          forcePoll: async () => {},
          gate: async () => "proceed" as const,
          performUpgrade: async () => ({ orphanedDependencies: [] }),
          performDowngrade: async () => ({ orphanedDependencies: [] }),
          appendAudit: async () => {},
          getInstalledVersion: async () => null,
          hasPrevVersion: async () => false,
          planUpdate: planNothing,
        },
      });
      expect(out).toEqual({ kind: "hit", value: [] });
    } finally {
      cleanupExtensionTestDirs();
    }
  });

  test("extension.update returns cache_miss when no cached entry", async () => {
    const { AutoUpdateCache } = await import("../extensions/auto-update-cache.ts");
    const { _resetAutoUpdateMutexForTests } = await import("../extensions/auto-update-rpc.ts");
    _resetAutoUpdateMutexForTests();
    const { db } = setupFreshExtensionDb();
    try {
      const cache = new AutoUpdateCache();
      const out = await dispatchAutomationRpc({
        method: "extension.update",
        params: { id: "com.nope", toVersion: "1.0.0" },
        db,
        autoUpdate: {
          cache,
          forcePoll: async () => {},
          gate: async () => "proceed" as const,
          performUpgrade: async () => ({ orphanedDependencies: [] }),
          performDowngrade: async () => ({ orphanedDependencies: [] }),
          appendAudit: async () => {},
          getInstalledVersion: async () => null,
          hasPrevVersion: async () => false,
          planUpdate: planNothing,
        },
      });
      expect(out).toEqual({
        kind: "hit",
        value: { applied: false, reason: "cache_miss" },
      });
    } finally {
      cleanupExtensionTestDirs();
    }
  });

  test("returns -32603 when autoUpdate context absent", async () => {
    const { db } = setupFreshExtensionDb();
    try {
      await expect(
        dispatchAutomationRpc({
          method: "extension.checkForUpdates",
          params: {},
          db,
        }),
      ).rejects.toThrow(/auto-update support/);
    } finally {
      cleanupExtensionTestDirs();
    }
  });
});
