import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RegistryError } from "@nimbus-dev/registry-format";
import { assertInstalled } from "../../test/helpers/assert-installed.ts";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import {
  getExtensionKind,
  isInstalledAsDependency,
  listExtensions,
  setInstalledAsDependency,
} from "../automation/extension-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  type ExtensionInstallApprovalRequest,
  installExtensionFromLocalDirectory,
} from "./install-from-local.ts";
import { createExtensionInstallFixture } from "./testing/install-from-local.test-helpers.ts";

describe("installExtensionFromLocalDirectory — cross-registry dependencies and starter packs", () => {
  test("a local install with a cross-registry dependency is satisfied by any installed copy", async () => {
    const fx = createExtensionInstallFixture("nimbus-install-cross-local-", "dep");
    writeFileSync(
      join(fx.src, "nimbus.extension.json"),
      JSON.stringify({ id: "test.ext.dep", version: "1.2.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(fx.src, "dist", "index.js"), "export {};\n", "utf8");
    await installExtensionFromLocalDirectory({
      db: fx.db,
      extensionsDir: fx.extensionsDir,
      sourcePath: fx.src,
    });

    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-cross-root-"));
    try {
      const srcRoot = join(tmp, "root");
      mkdirSync(join(srcRoot, "dist"), { recursive: true });
      writeFileSync(
        join(srcRoot, "nimbus.extension.json"),
        JSON.stringify({
          id: "test.ext.cross",
          version: "1.0.0",
          entry: "dist/index.js",
          dependsOn: { "test.ext.dep": { range: "^1.0.0", registry: "nimbus-official" } },
        }),
        "utf8",
      );
      writeFileSync(join(srcRoot, "dist", "index.js"), "export {};\n", "utf8");
      let asked = 0;
      const result = await installExtensionFromLocalDirectory({
        db: fx.db,
        extensionsDir: fx.extensionsDir,
        sourcePath: srcRoot,
        approve: async () => {
          asked++;
          return true;
        },
      });
      expect(asked).toBe(1);
      assertInstalled(result);
      const root = result.installed.find((n) => n.id === "test.ext.cross");
      expect(root?.deps).toEqual([
        { id: "test.ext.dep", range: "^1.0.0", resolvedVersion: "1.2.0", registry: null },
      ]);
      expect(result.installed.find((n) => n.id === "test.ext.dep")?.newlyInstalled).toBe(false);
      expect(
        listExtensions(fx.db)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["test.ext.cross", "test.ext.dep"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  /** Installs `test.ext.dep@1.2.0` from a local folder, so a pack needing it can resolve. */
  async function withInstalledDep(prefix: string) {
    const fx = createExtensionInstallFixture(prefix, "dep");
    writeFileSync(
      join(fx.src, "nimbus.extension.json"),
      JSON.stringify({ id: "test.ext.dep", version: "1.2.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(fx.src, "dist", "index.js"), "export {};\n", "utf8");
    await installExtensionFromLocalDirectory({
      db: fx.db,
      extensionsDir: fx.extensionsDir,
      sourcePath: fx.src,
    });
    const packSrc = join(dirname(fx.src), "pack");
    mkdirSync(packSrc, { recursive: true });
    return { ...fx, packSrc };
  }

  const PACK_MANIFEST = {
    id: "test.ext.pack",
    version: "1.0.0",
    kind: "starter-pack",
    dependsOn: { "test.ext.dep": "^1.0.0" },
  };

  test("a local pack installs when its dependencies are installed", async () => {
    const fx = await withInstalledDep("nimbus-install-pack-local-");
    try {
      const manifestText = JSON.stringify(PACK_MANIFEST);
      writeFileSync(join(fx.packSrc, "nimbus.extension.json"), manifestText, "utf8");
      let asked = 0;
      const result = await installExtensionFromLocalDirectory({
        db: fx.db,
        extensionsDir: fx.extensionsDir,
        sourcePath: fx.packSrc,
        approve: async () => {
          asked++;
          return true;
        },
      });
      expect(asked).toBe(1);
      const manifestSha = createHash("sha256").update(manifestText).digest("hex");
      assertInstalled(result);
      expect(result.entryHash).toBe(manifestSha);
      const pack = listExtensions(fx.db).find((r) => r.id === "test.ext.pack");
      expect(pack?.kind).toBe("starter-pack");
      expect(pack?.entry_hash).toBe(manifestSha);
      expect(listExtensions(fx.db).find((r) => r.id === "test.ext.dep")?.kind).toBe("extension");
      expect(getExtensionKind(fx.db, "test.ext.pack")).toBe("starter-pack");
      expect(getExtensionKind(fx.db, "test.ext.dep")).toBe("extension");
      expect(getExtensionKind(fx.db, "test.ext.absent")).toBeUndefined();
      expect(isInstalledAsDependency(fx.db, "test.ext.pack")).toBe(false);
    } finally {
      fx.db.close();
      rmDirWithRetry(dirname(fx.src));
    }
  });

  test("a local pack under the legacy manifest name is refused with a clear message", async () => {
    const fx = await withInstalledDep("nimbus-install-pack-legacy-");
    try {
      writeFileSync(
        join(fx.packSrc, "nimbus-extension.json"),
        JSON.stringify(PACK_MANIFEST),
        "utf8",
      );
      let asked = 0;
      let caught: unknown;
      try {
        await installExtensionFromLocalDirectory({
          db: fx.db,
          extensionsDir: fx.extensionsDir,
          sourcePath: fx.packSrc,
          approve: async () => {
            asked++;
            return true;
          },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(RegistryError);
      expect((caught as RegistryError).code).toBe("ERR_REGISTRY_MANIFEST_INVALID");
      expect((caught as RegistryError).detail).toBe(
        "a starter pack's manifest must be named nimbus.extension.json",
      );
      expect(asked).toBe(0);
      expect(listExtensions(fx.db).map((r) => r.id)).toEqual(["test.ext.dep"]);
      expect(existsSync(join(fx.extensionsDir, "test.ext.pack"))).toBe(false);
    } finally {
      fx.db.close();
      rmDirWithRetry(dirname(fx.src));
    }
  });
});

describe("installExtensionFromLocalDirectory — an explicit install of a dependency promotes it", () => {
  const ID = "test.ext.promote";

  async function withInstalled(
    fn: (fx: {
      db: Database;
      extensionsDir: string;
      root: string;
      writeSource: (name: string, manifest: Record<string, unknown>) => string;
      asked: ExtensionInstallApprovalRequest[];
      approve: (r: ExtensionInstallApprovalRequest) => Promise<boolean>;
    }) => Promise<void>,
  ): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), "nimbus-promote-"));
    const extensionsDir = join(root, "extensions");
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const writeSource = (name: string, manifest: Record<string, unknown>): string => {
      const src = join(root, name);
      mkdirSync(join(src, "dist"), { recursive: true });
      writeFileSync(join(src, "nimbus.extension.json"), JSON.stringify(manifest), "utf8");
      writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
      return src;
    };
    const asked: ExtensionInstallApprovalRequest[] = [];
    const approve = async (r: ExtensionInstallApprovalRequest): Promise<boolean> => {
      asked.push(r);
      return true;
    };
    try {
      const src = writeSource("src", { id: ID, version: "1.0.0", entry: "dist/index.js" });
      await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src, approve });
      asked.length = 0;
      await fn({ db, extensionsDir, root, writeSource, asked, approve });
    } finally {
      db.close();
      rmDirWithRetry(root);
    }
  }

  test("the same package, installed as a dependency, is promoted with no approval", async () => {
    await withInstalled(async ({ db, extensionsDir, root, asked, approve }) => {
      setInstalledAsDependency(db, ID, true);
      const before = listExtensions(db);
      const out = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: join(root, "src"),
        approve,
      });
      expect(out).toEqual({ id: ID, version: "1.0.0", promoted: true });
      expect(asked).toHaveLength(0);
      expect(isInstalledAsDependency(db, ID)).toBe(false);
      expect(listExtensions(db)).toEqual(before);
    });
  });

  test("a different package reusing the dependency's id is not taken as keeping it", async () => {
    await withInstalled(async ({ db, extensionsDir, writeSource, asked, approve }) => {
      setInstalledAsDependency(db, ID, true);
      const refusal = `${ID}@1.0.0 is already installed; remove it first (nimbus extension remove ${ID}) to reinstall it`;
      // Another version: refused as already installed, before the owner is asked.
      const other = writeSource("other-version", {
        id: ID,
        version: "2.0.0",
        entry: "dist/index.js",
      });
      await expect(
        installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: other, approve }),
      ).rejects.toThrow(refusal);
      expect(isInstalledAsDependency(db, ID)).toBe(true);
      // The same version with other manifest bytes: not promotable, so refused the same way, and
      // nothing promotes the installed copy.
      const bytes = writeSource("other-bytes", {
        id: ID,
        version: "1.0.0",
        entry: "dist/index.js",
        displayName: "Other",
      });
      await expect(
        installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: bytes, approve }),
      ).rejects.toThrow(refusal);
      expect(asked).toHaveLength(0);
      expect(isInstalledAsDependency(db, ID)).toBe(true);
    });
  });

  test("an explicit install of an explicitly installed package is still refused", async () => {
    await withInstalled(async ({ db, extensionsDir, writeSource, asked, approve }) => {
      const src = writeSource("v2", { id: ID, version: "2.0.0", entry: "dist/index.js" });
      await expect(
        installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src, approve }),
      ).rejects.toThrow(
        `${ID}@1.0.0 is already installed; remove it first (nimbus extension remove ${ID}) to reinstall it`,
      );
      expect(asked).toHaveLength(0);
      expect(isInstalledAsDependency(db, ID)).toBe(false);
    });
  });

  test("a same-version local reinstall is refused before solving and before any approval", async () => {
    await withInstalled(async ({ db, extensionsDir, root, asked, approve }) => {
      const before = listExtensions(db);
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: join(root, "src"),
          approve,
        }),
      ).rejects.toThrow(
        `${ID}@1.0.0 is already installed; remove it first (nimbus extension remove ${ID}) to reinstall it`,
      );
      expect(asked).toHaveLength(0);
      expect(listExtensions(db)).toEqual(before);
    });
  });
});
