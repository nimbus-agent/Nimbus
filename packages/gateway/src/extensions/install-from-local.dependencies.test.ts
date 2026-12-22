import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertInstalled } from "../../test/helpers/assert-installed.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { createExtensionInstallFixture } from "./testing/install-from-local.test-helpers.ts";

describe("installExtensionFromLocalDirectory — dependency resolution (T2 PR 4)", () => {
  test("installs closure leaf-first: already-installed dep is skipped, root is newly installed", async () => {
    const {
      extensionsDir,
      src: srcA,
      db,
    } = createExtensionInstallFixture("nimbus-closure-dep-", "ext-a");
    writeFileSync(
      join(srcA, "nimbus.extension.json"),
      JSON.stringify({ id: "closure.dep.a", version: "1.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(srcA, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: srcA });

    const tmp = mkdtempSync(join(tmpdir(), "nimbus-closure-root-"));
    const srcB = join(tmp, "ext-b");
    mkdirSync(join(srcB, "dist"), { recursive: true });
    writeFileSync(
      join(srcB, "nimbus.extension.json"),
      JSON.stringify({
        id: "closure.root.b",
        version: "1.0.0",
        entry: "dist/index.js",
        dependsOn: { "closure.dep.a": "^1.0.0" },
      }),
      "utf8",
    );
    writeFileSync(join(srcB, "dist", "index.js"), "export {}\n", "utf8");

    const result = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: srcB,
    });

    expect(result.id).toBe("closure.root.b");
    expect(result.version).toBe("1.0.0");

    assertInstalled(result);
    expect(result.installed).toHaveLength(2);

    const depNode = result.installed.find((n) => n.id === "closure.dep.a");
    const rootNode = result.installed.find((n) => n.id === "closure.root.b");
    expect(depNode).toBeDefined();
    expect(rootNode).toBeDefined();
    expect(depNode?.newlyInstalled).toBe(false);
    expect(rootNode?.newlyInstalled).toBe(true);

    expect(rootNode?.deps).toHaveLength(1);
    expect(rootNode?.deps[0]?.id).toBe("closure.dep.a");

    const depIdx = result.installed.findIndex((n) => n.id === "closure.dep.a");
    const rootIdx = result.installed.findIndex((n) => n.id === "closure.root.b");
    expect(depIdx).toBeLessThan(rootIdx);

    rmSync(tmp, { recursive: true, force: true });
  });

  test("refuses install on conflict; zero disk mutation", async () => {
    const {
      extensionsDir,
      src: srcA,
      db,
    } = createExtensionInstallFixture("nimbus-conflict-dep-", "ext-a-conflict");
    writeFileSync(
      join(srcA, "nimbus.extension.json"),
      JSON.stringify({ id: "conflict.dep.a", version: "1.5.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(srcA, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: srcA });

    const tmp = mkdtempSync(join(tmpdir(), "nimbus-conflict-root-"));
    const srcB = join(tmp, "ext-b-conflict");
    mkdirSync(join(srcB, "dist"), { recursive: true });
    writeFileSync(
      join(srcB, "nimbus.extension.json"),
      JSON.stringify({
        id: "conflict.root.b",
        version: "1.0.0",
        entry: "dist/index.js",
        dependsOn: { "conflict.dep.a": "^2.0.0" },
      }),
      "utf8",
    );
    writeFileSync(join(srcB, "dist", "index.js"), "export {}\n", "utf8");

    try {
      await expect(
        installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: srcB }),
      ).rejects.toThrow(/dependency_conflict/i);

      const { existsSync } = await import("node:fs");
      expect(existsSync(join(extensionsDir, "conflict.root.b"))).toBe(false);

      const rows = listExtensions(db);
      expect(rows.every((r) => r.id !== "conflict.root.b")).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rolls back newly-created directories on failure mid-install", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-rollback-",
      "ext-rollback",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "rollback.root", version: "1.0.0", entry: "dist/missing.js" }),
      "utf8",
    );

    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/entry file missing/i);

    const { existsSync } = await import("node:fs");
    expect(existsSync(join(extensionsDir, "rollback.root"))).toBe(false);

    expect(listExtensions(db)).toHaveLength(0);
  });
});

describe("installExtensionFromLocalDirectory — dependencies resolve only against what is installed", () => {
  test("a dependency that is not installed refuses the install before any disk mutation (nothing is fetched)", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-dep-noregistry-",
      "root-noreg",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "root.noreg",
        version: "1.0.0",
        entry: "dist/index.js",
        dependsOn: { "dep.uninstalled": "^1.0.0" },
      }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n");

    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/dep\.uninstalled/);

    const { existsSync } = await import("node:fs");
    expect(existsSync(join(extensionsDir, "root.noreg"))).toBe(false);
    expect(listExtensions(db).find((e) => e.id === "root.noreg")).toBeUndefined();
  });

  test("an installed dependency satisfies the range and is read from disk", async () => {
    const {
      extensionsDir,
      src: srcA,
      db,
    } = createExtensionInstallFixture("nimbus-dep-fromdisk-", "ext-a-disk");
    writeFileSync(
      join(srcA, "nimbus.extension.json"),
      JSON.stringify({ id: "disk.dep.a", version: "1.0.0", entry: "dist/index.js" }),
    );
    writeFileSync(join(srcA, "dist", "index.js"), "export {}\n");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: srcA });

    const tmp = mkdtempSync(join(tmpdir(), "nimbus-fromdisk-root-"));
    try {
      const srcB = join(tmp, "ext-b-disk");
      mkdirSync(join(srcB, "dist"), { recursive: true });
      writeFileSync(
        join(srcB, "nimbus.extension.json"),
        JSON.stringify({
          id: "disk.root.b",
          version: "1.0.0",
          entry: "dist/index.js",
          dependsOn: { "disk.dep.a": "^1.0.0" },
        }),
      );
      writeFileSync(join(srcB, "dist", "index.js"), "export {}\n");

      const r = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: srcB,
      });
      expect(r.id).toBe("disk.root.b");
      assertInstalled(r);
      const depNode = r.installed.find((n) => n.id === "disk.dep.a");
      expect(depNode?.newlyInstalled).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// extractTarGzToDirectory — tar exit nonzero (Tier C-8)
// Already covered by "corrupt .tgz file" test above.  This confirm alias.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// findExtensionSourceRootInTree — manifest at root vs one-deep vs none
// The one-deep and none paths are covered by archive tests above.
// The "manifest at root" path (line 314) needs a direct archive where the root IS the pkg.
// Already covered by the basic .tar.gz bundle test.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// buildSolverInputs — manifestPath undefined and malformed manifest skip (Tier C-9)
// ---------------------------------------------------------------------------
describe("buildSolverInputs — defensive skip paths (Tier C-9)", () => {
  // buildSolverInputs iterates installed extensions to build activeConstraints.
  // Lines 362 (manifestPath undefined → continue) and 369 (catch malformed → skip) are
  // the branches under test. We install an extension WITH dependsOn (so it would normally
  // contribute to activeConstraints), corrupt its installed manifest, then install a
  // completely fresh independent extension — the solver must not crash when it cannot
  // read the corrupted extension's activeConstraints entry.

  test("installed extension with missing manifest is skipped in activeConstraints build", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-solver-missingmf-",
      "src-smf",
    );
    // Install extension A (has a dependsOn so it would contribute to activeConstraints)
    const depSrc = join(dirname(src), "dep-smf");
    mkdirSync(join(depSrc, "dist"), { recursive: true });
    writeFileSync(
      join(depSrc, "nimbus.extension.json"),
      JSON.stringify({ id: "solver.dep.smf", version: "1.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(depSrc, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: depSrc });

    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "solver.ext.smf",
        version: "1.0.0",
        entry: "dist/index.js",
        dependsOn: { "solver.dep.smf": "^1.0.0" },
      }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src });

    // Remove the installed manifest of solver.ext.smf to trigger the manifestPath=undefined branch
    rmSync(join(extensionsDir, "solver.ext.smf", "nimbus.extension.json"), { force: true });

    // Now install a completely independent extension — buildSolverInputs must not crash
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-solver-ind-"));
    try {
      const srcC = join(tmp, "ext-c");
      mkdirSync(join(srcC, "dist"), { recursive: true });
      writeFileSync(
        join(srcC, "nimbus.extension.json"),
        JSON.stringify({ id: "solver.ind.c", version: "1.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(srcC, "dist", "index.js"), "export {}\n", "utf8");

      const result = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: srcC,
      });
      expect(result.id).toBe("solver.ind.c");
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });

  test("installed extension with malformed manifest JSON is skipped in activeConstraints build", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-solver-badmf-",
      "src-bmf",
    );
    // Install extension with dependsOn so it would add to activeConstraints
    const depSrc = join(dirname(src), "dep-bmf");
    mkdirSync(join(depSrc, "dist"), { recursive: true });
    writeFileSync(
      join(depSrc, "nimbus.extension.json"),
      JSON.stringify({ id: "solver.dep.bmf", version: "1.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(depSrc, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: depSrc });

    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "solver.ext.bmf",
        version: "1.0.0",
        entry: "dist/index.js",
        dependsOn: { "solver.dep.bmf": "^1.0.0" },
      }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src });

    // Overwrite the installed manifest with garbage JSON to trigger the catch-skip branch
    writeFileSync(
      join(extensionsDir, "solver.ext.bmf", "nimbus.extension.json"),
      "not valid json {{{{",
    );

    // Install a fresh independent extension — must not crash
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-solver-bad-root-"));
    try {
      const srcD = join(tmp, "ext-d");
      mkdirSync(join(srcD, "dist"), { recursive: true });
      writeFileSync(
        join(srcD, "nimbus.extension.json"),
        JSON.stringify({ id: "solver.ind.d", version: "1.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(srcD, "dist", "index.js"), "export {}\n", "utf8");

      const result = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: srcD,
      });
      expect(result.id).toBe("solver.ind.d");
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });
});
