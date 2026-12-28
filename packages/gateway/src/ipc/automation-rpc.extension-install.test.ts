import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupExtensionTestDirs,
  makeExtensionTestDir,
  setupFreshExtensionDb,
} from "../../test/fixtures/extension.ts";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import {
  isInstalledAsDependency,
  listExtensions,
  setInstalledAsDependency,
} from "../automation/extension-store.ts";
import { consentDisplayPayload } from "../engine/executor.ts";
import { signatureDisabledRegistry } from "../extensions/hard-disable.ts";
import { resolveExtensionManifestPath } from "../extensions/manifest.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

describe("extension.install", () => {
  test("rejects when extensionsDir is not configured", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: "/some/path" },
        db,
      }),
    ).rejects.toThrow(/extensions directory/i);
  });

  test("rejects when extensionsDir is blank", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: "/some/path" },
        db,
        extensionsDir: "   ",
      }),
    ).rejects.toThrow(/extensions directory/i);
  });

  test("wraps installation failures as AutomationRpcError -32602", async () => {
    const db = seededDb();
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-install-"));
    try {
      let caught: unknown;
      try {
        await dispatchAutomationRpc({
          method: "extension.install",
          params: { sourcePath: "/definitely/not/a/real/source-xyz-12345" },
          db,
          extensionsDir: tmpDir,
          ownerGate: async () => true,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AutomationRpcError);
      expect((caught as AutomationRpcError).rpcCode).toBe(-32602);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a local install's approval states the local evidence", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-local-evidence-"));
    try {
      const src = join(tmpDir, "src");
      mkdirSync(join(src, "dist"), { recursive: true });
      writeFileSync(
        join(src, "nimbus.extension.json"),
        JSON.stringify({ id: "com.example.localev", version: "1.0.0", entry: "dist/index.js" }),
      );
      writeFileSync(join(src, "dist", "index.js"), "export {};\n");
      const seen: Array<Record<string, unknown>> = [];
      await dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: src },
        db: seededDb(),
        extensionsDir: join(tmpDir, "installed"),
        ownerGate: async (action) => {
          seen.push(action.payload ?? {});
          return true;
        },
      });
      expect(seen).toHaveLength(1);
      const shown = consentDisplayPayload({
        type: "extension.install",
        payload: seen[0] ?? {},
      }) as Record<string, unknown>;
      expect(shown["tested"]).toBe("not evaluated (from a local folder)");
      expect(shown["history"]).toBe("none (from a local folder)");
      expect(shown["checked"]).toBe("no checks published (from a local folder)");
      expect("evidenceScope" in shown).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an explicit install of the same package installed as a dependency promotes it", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    try {
      const src = join(makeExtensionTestDir("nimbus-ext-promote-"), "src");
      mkdirSync(join(src, "dist"), { recursive: true });
      writeFileSync(
        join(src, "nimbus.extension.json"),
        JSON.stringify({ id: "promote.me", version: "1.0.0", entry: "dist/index.js" }),
      );
      writeFileSync(join(src, "dist", "index.js"), "export {}\n");
      const asked: unknown[] = [];
      const ownerGate = async (a: unknown): Promise<boolean> => {
        asked.push(a);
        return true;
      };
      const installOnce = () =>
        dispatchAutomationRpc({
          method: "extension.install",
          params: { sourcePath: src },
          db,
          extensionsDir,
          ownerGate,
        });
      await installOnce();
      setInstalledAsDependency(db, "promote.me", true);
      asked.length = 0;
      expect(await installOnce()).toEqual({
        kind: "hit",
        value: { id: "promote.me", version: "1.0.0", promoted: true },
      });
      expect(asked).toEqual([]);
      expect(isInstalledAsDependency(db, "promote.me")).toBe(false);
    } finally {
      db.close();
      cleanupExtensionTestDirs();
    }
  });

  test("rejects missing sourcePath param", async () => {
    const db = seededDb();
    const tmpDir = mkdtempSync(join(tmpdir(), "nimbus-ext-install-"));
    try {
      await expect(
        dispatchAutomationRpc({
          method: "extension.install",
          params: {},
          db,
          extensionsDir: tmpDir,
        }),
      ).rejects.toThrow(AutomationRpcError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("extension.install names an incomplete rollback", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-rollback-"));
  });
  afterEach(() => {
    rmDirWithRetry(tmp);
  });

  test("a refusal whose rollback failed is warned and carries the rollback-incomplete note", async () => {
    const src = join(tmp, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "com.example.half", version: "1.0.0", entry: "dist/index.js" }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const db = seededDb();
    // The edge write after the row commits fails, and so does the rollback's own edge clear.
    db.run("DROP TABLE extension_dependency");
    const warned: unknown[] = [];
    let err: unknown;
    try {
      await dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: src },
        db,
        extensionsDir: join(tmp, "installed"),
        ownerGate: async () => true,
        logger: { warn: (...args: unknown[]) => void warned.push(args) },
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AutomationRpcError);
    expect((err as Error).message).toEndWith(" (rollback incomplete: com.example.half)");
    expect(warned).toHaveLength(1);
    db.close();
  });
});

describe("extension.install approval states reach and the predicted file outcome", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-evidence-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const stage = (hosts: string[], write: string[] = []): string => {
    const src = join(tmp, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.ev",
        version: "1.0.0",
        entry: "dist/index.js",
        permissions: { network: hosts, filesystem: { read: [], write } },
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    return src;
  };

  const perHostRunner = {
    platform: "linux" as const,
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: () => null,
  };

  const install = async (
    src: string,
    evidence: Parameters<typeof dispatchAutomationRpc>[0]["evidence"],
  ): Promise<Array<Record<string, unknown>>> => {
    const asked: Array<Record<string, unknown>> = [];
    await dispatchAutomationRpc({
      method: "extension.install",
      params: { sourcePath: src },
      db: seededDb(),
      extensionsDir: join(tmp, "installed"),
      ownerGate: async (a) => {
        asked.push(a.payload);
        return true;
      },
      ...(evidence === undefined ? {} : { evidence }),
    });
    return asked;
  };

  test("states the reach of the install through the runner", async () => {
    const asked = await install(stage(["a.com", "b.com"]), {
      sandbox: perHostRunner,
      homeDir: tmp,
    });
    expect(asked[0]?.["networkReach"]).toBe("network access to a.com, b.com");
  });

  test("without evidence it says so, and still asks", async () => {
    const asked = await install(stage(["a.com"]), undefined);
    expect(asked).toHaveLength(1);
    expect(String(asked[0]?.["networkReach"])).toContain("not known here");
    expect(String(asked[0]?.["fileAccess"])).toContain("not checked here");
  });

  test("an install whose file outcome cannot run still asks, and says so", async () => {
    const protectedDir = join(tmp, "data");
    mkdirSync(protectedDir, { recursive: true });
    const asked = await install(stage([], [protectedDir]), {
      sandbox: perHostRunner,
      homeDir: tmp,
      grantEnv: {
        platform: process.platform,
        protectedRoots: [protectedDir],
        runtimeReadPaths: [],
        realpath: (p: string) => p,
      },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.["canRunHere"]).toBe(false);
    expect(String(asked[0]?.["fileAccess"])).toContain("can't run here");
  });
});

describe("extension.info states reach and the predicted file outcome", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-ext-info-access-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const evidence = {
    sandbox: {
      platform: "linux" as const,
      isFullyActive: () => true,
      degradedReason: () => null,
      canConfine: () => null,
    },
    grantEnv: {
      platform: process.platform,
      protectedRoots: [] as string[],
      runtimeReadPaths: [] as string[],
      realpath: (p: string) => p,
    },
  };

  const installOne = async (db: Database, write: string[]): Promise<string> => {
    const src = join(tmp, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "com.example.info",
        version: "1.0.0",
        entry: "dist/index.js",
        permissions: { network: ["a.com"], filesystem: { read: [], write } },
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {};\n");
    const extensionsDir = join(tmp, "installed");
    await dispatchAutomationRpc({
      method: "extension.install",
      params: { sourcePath: src },
      db,
      extensionsDir,
      ownerGate: async () => true,
    });
    return extensionsDir;
  };

  const info = async (
    db: Database,
  ): Promise<{ extension: { access?: Record<string, unknown> } }> => {
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.info" },
      db,
      evidence: { ...evidence, homeDir: tmp },
    });
    if (out.kind !== "hit") throw new Error("miss");
    return out.value as { extension: { access?: Record<string, unknown> } };
  };

  test("runs the self-write check on an installed extension", async () => {
    const db = seededDb();
    mkdirSync(join(tmp, "installed"), { recursive: true });
    await installOne(db, [join(tmp, "installed")]);
    const { extension } = await info(db);
    expect(extension.access?.["networkReach"]).toBe("network access to a.com");
    expect(String(extension.access?.["fileAccess"])).toContain(
      "overlaps the extension's own files",
    );
    expect(extension.access?.["canRunHere"]).toBe(false);
    db.close();
  });

  test("an unreadable installed manifest is stated on both lines, never omitted", async () => {
    const db = seededDb();
    await installOne(db, []);
    const row = listExtensions(db).find((r) => r.id === "com.example.info");
    rmSync(row?.install_path ?? "", { recursive: true, force: true });
    const { extension } = await info(db);
    expect(extension.access).toEqual({
      networkReach: "not known here (the manifest could not be read)",
      reachKind: "unknown",
      fileAccess: "not known here (the manifest could not be read)",
      canRunHere: null,
      checked: false,
    });
    db.close();
  });

  test("a manifest that is present but corrupt is stated the same way", async () => {
    const db = seededDb();
    await installOne(db, []);
    const row = listExtensions(db).find((r) => r.id === "com.example.info");
    const manifest = resolveExtensionManifestPath(row?.install_path ?? "");
    expect(manifest).toBeDefined();
    writeFileSync(manifest ?? "", "{ not json");
    const { extension } = await info(db);
    expect(extension.access?.["fileAccess"]).toBe(
      "not known here (the manifest could not be read)",
    );
    expect(extension.access?.["canRunHere"]).toBeNull();
    db.close();
  });

  test("the signature-disabled arm carries access too", async () => {
    const db = seededDb();
    await installOne(db, []);
    signatureDisabledRegistry.mark("com.example.info", "signature_failed");
    try {
      const { extension } = await info(db);
      expect(extension.access?.["networkReach"]).toBe("network access to a.com");
    } finally {
      signatureDisabledRegistry.reset();
    }
    db.close();
  });
});
