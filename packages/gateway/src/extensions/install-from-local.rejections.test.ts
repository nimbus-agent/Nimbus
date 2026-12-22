import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { LocalIndex } from "../index/local-index.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { resolveSystemTarCommand } from "./package-extract.ts";
import { createExtensionInstallFixture } from "./testing/install-from-local.test-helpers.ts";

describe("install-from-local — early-rejection / error-handling branches (Tier C-1)", () => {
  test("source path that does not exist throws", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-noent-"));
    const extensionsDir = join(tmp, "extensions");
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: join(tmp, "does-not-exist"),
        }),
      ).rejects.toThrow(/source path does not exist/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("file source with wrong extension is rejected (not .tar.gz / .tgz)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-wrongext-"));
    const extensionsDir = join(tmp, "extensions");
    const filePath = join(tmp, "not-an-archive.zip");
    writeFileSync(filePath, "not a tarball");
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: filePath,
        }),
      ).rejects.toThrow(/\.tar\.gz or \.tgz/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("directory without manifest is rejected", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-no-manifest-"));
    const extensionsDir = join(tmp, "extensions");
    const src = join(tmp, "src-empty");
    mkdirSync(src, { recursive: true });
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: src,
        }),
      ).rejects.toThrow(/manifest not found/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a destination directory no extension row owns is named as a leftover of a failed install", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-dest-exists-",
      "src-v1",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "dest.exists.ext", version: "1.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
    await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src });

    const db2 = new Database(":memory:");
    LocalIndex.ensureSchema(db2);

    const src2 = join(dirname(src), "src-v2");
    mkdirSync(join(src2, "dist"), { recursive: true });
    writeFileSync(
      join(src2, "nimbus.extension.json"),
      JSON.stringify({ id: "dest.exists.ext", version: "2.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(src2, "dist", "index.js"), "export {}\n", "utf8");

    // db2 has no row for the directory: what is in the way is a leftover, not an installed extension.
    const dest = join(extensionsDir, "dest.exists.ext");
    await expect(
      installExtensionFromLocalDirectory({ db: db2, extensionsDir, sourcePath: src2 }),
    ).rejects.toThrow(
      `a directory from an earlier failed install is in the way at ${dest}; remove it and retry`,
    );
    db2.close();
  });

  test("a destination directory an extension row owns still reads as already installed", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-dest-owned-",
      "src-owned",
    );
    try {
      writeFileSync(
        join(src, "nimbus.extension.json"),
        JSON.stringify({ id: "dest.owned.ext", version: "1.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
      await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src });
      const dest = join(extensionsDir, "dest.owned.ext");
      expect(listExtensions(db).map((r) => r.install_path)).toEqual([dest]);
      // Another version through a registry-sourced call: it skips the plain local early refusal,
      // so the root install itself meets the directory, which the installed row owns. Never the
      // leftover copy, which would tell the owner to delete a live install.
      const src2 = join(dirname(src), "src-owned-v2");
      mkdirSync(join(src2, "dist"), { recursive: true });
      writeFileSync(
        join(src2, "nimbus.extension.json"),
        JSON.stringify({ id: "dest.owned.ext", version: "2.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(src2, "dist", "index.js"), "export {}\n", "utf8");
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: src2,
          sourceRegistry: "main",
          rootFingerprint: "ab".repeat(16),
        }),
      ).rejects.toThrow(`extension already installed at ${dest}`);
      expect(existsSync(dest)).toBe(true);
    } finally {
      db.close();
      rmDirWithRetry(dirname(src));
    }
  });

  test("a row with the id owns the directory even when its stored path differs only in case", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-dest-case-",
      "src-case",
    );
    try {
      writeFileSync(
        join(src, "nimbus.extension.json"),
        JSON.stringify({ id: "dest.case.ext", version: "1.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
      await installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src });
      const dest = join(extensionsDir, "dest.case.ext");
      // The stored path no longer resolves to `dest` as a string (a case difference on Windows, or
      // a moved extensions directory): only the id still names the live install.
      dbRun(db, "UPDATE extension SET install_path = ? WHERE id = ?", [
        join(extensionsDir, "DEST.CASE.EXT"),
        "dest.case.ext",
      ]);
      const src2 = join(dirname(src), "src-case-v2");
      mkdirSync(join(src2, "dist"), { recursive: true });
      writeFileSync(
        join(src2, "nimbus.extension.json"),
        JSON.stringify({ id: "dest.case.ext", version: "2.0.0", entry: "dist/index.js" }),
        "utf8",
      );
      writeFileSync(join(src2, "dist", "index.js"), "export {}\n", "utf8");
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: src2,
          sourceRegistry: "main",
          rootFingerprint: "ab".repeat(16),
        }),
      ).rejects.toThrow(`extension already installed at ${dest}`);
      expect(existsSync(dest)).toBe(true);
    } finally {
      db.close();
      rmDirWithRetry(dirname(src));
    }
  });

  test("manifest with absolute entry path is rejected", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-absentry-",
      "src-abs",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "abs.entry.ext", version: "1.0.0", entry: "/etc/passwd" }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");

    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/relative path/i);

    const { existsSync } = await import("node:fs");
    expect(existsSync(join(extensionsDir, "abs.entry.ext"))).toBe(false);
  });

  test("manifest with entry that escapes install dir is rejected", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-escape-",
      "src-escape",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "escape.ext", version: "1.0.0", entry: "../../../escape.js" }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");

    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/escapes install directory/i);
  });

  test("corrupt .tgz file produces tar extraction error", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-badtgz-"));
    const extensionsDir = join(tmp, "extensions");
    const badArchive = join(tmp, "bad.tgz");
    writeFileSync(badArchive, "not a real gzip archive at all");
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: badArchive,
        }),
      ).rejects.toThrow(/failed to extract|extract|extension manifest|not found/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("archive without manifest at root or one-deep is rejected", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-nomf-arch-"));
    const extensionsDir = join(tmp, "extensions");
    const stage = join(tmp, "stage");
    mkdirSync(join(stage, "level1", "level2"), { recursive: true });
    writeFileSync(join(stage, "level1", "level2", "nimbus.extension.json"), "{}");

    const archive = join(tmp, "buried.tgz");
    const tarBin = resolveSystemTarCommand();
    const pack = spawnSync(tarBin, ["-czf", archive, "-C", stage, "level1"], {
      windowsHide: true,
    });
    expect(pack.status).toBe(0);

    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: archive,
        }),
      ).rejects.toThrow(/nimbus\.extension\.json|not contain/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("archive with manifest in subdirectory installs (one-deep fallback)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-install-onedeep-"));
    const extensionsDir = join(tmp, "extensions");
    const stage = join(tmp, "stage");
    const pkgDir = join(stage, "pkg-inner");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(
      join(pkgDir, "nimbus.extension.json"),
      JSON.stringify({ id: "one.deep.ext", version: "1.0.0", entry: "dist/index.js" }),
    );
    writeFileSync(join(pkgDir, "dist", "index.js"), "export {}\n");

    const archive = join(tmp, "onedeep.tgz");
    const tarBin = resolveSystemTarCommand();
    const pack = spawnSync(tarBin, ["-czf", archive, "-C", stage, "pkg-inner"], {
      windowsHide: true,
    });
    expect(pack.status).toBe(0);

    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      const r = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: archive,
      });
      expect(r.id).toBe("one.deep.ext");
      expect(listExtensions(db)).toHaveLength(1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("manifest missing entry file rolls back install dir", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-missing-entry-",
      "src-missing",
    );
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "missing.entry.ext", version: "1.0.0", entry: "dist/nope.js" }),
      "utf8",
    );
    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/entry file missing/i);

    const { existsSync } = await import("node:fs");
    expect(existsSync(join(extensionsDir, "missing.entry.ext"))).toBe(false);
  });
});
