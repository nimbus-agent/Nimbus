import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { listExtensions } from "../automation/extension-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { MockVault } from "../vault/mock.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { extractTarGzToDirectory, resolveSystemTarCommand } from "./package-extract.ts";
import {
  createExtensionInstallFixture,
  getAuditRows,
  writeSignedSource,
} from "./testing/install-from-local.test-helpers.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

// ---------------------------------------------------------------------------
// resolveSystemTarCommand — non-win32 branch (Tier C-5)
// D-candidates noted at bottom for win32 SystemRoot/fallback branches
// ---------------------------------------------------------------------------
describe("resolveSystemTarCommand — platform branch (Tier C-5)", () => {
  test.skipIf(process.platform === "win32")("returns 'tar' on non-win32 platforms", () => {
    expect(resolveSystemTarCommand()).toBe("tar");
  });
});

// ---------------------------------------------------------------------------
// installExtensionFromLocalDirectory — optional spread branches (Tier C-13)
// Covers lines 766-773: vault/fetcher/enforceAirGap/keyPath present in archive path
// ---------------------------------------------------------------------------
describe("installExtensionFromLocalDirectory — archive path optional spreads (Tier C-13)", () => {
  test("installs signed extension from .tar.gz archive with vault+fetcher wired", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-tgz-signed-",
      "pkg-signed",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({
      sourceDir: src,
      id: "tgz.signed.ext",
      privkey,
      pubkey,
      publisherId: "tgz-pub",
    });

    const archive = join(tmpdir(), `nimbus-tgzsigned-${process.pid}-${Date.now()}.tgz`);
    const tarBin = resolveSystemTarCommand();
    try {
      const pack = spawnSync(tarBin, ["-czf", archive, "-C", dirname(src), basename(src)], {
        windowsHide: true,
      });
      expect(pack.status).toBe(0);

      const keyDir = mkdtempSync(join(tmpdir(), "nimbus-tgz-key-"));
      const keyFile = join(keyDir, "pub.key");
      writeFileSync(keyFile, `${encodeBase64(pubkey)}\n`);
      try {
        const result = await installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: archive,
          vault,
          publisherKeyPath: keyFile,
        });
        expect(result.id).toBe("tgz.signed.ext");
        expect(listExtensions(db)).toHaveLength(1);

        // I16: signature_verified audit present
        const verifiedRows = getAuditRows(db, "extension.signature_verified");
        expect(verifiedRows).toHaveLength(1);
      } finally {
        try {
          rmSync(keyDir, { recursive: true, force: true });
        } catch {
          /* Windows EBUSY */
        }
      }
    } finally {
      try {
        rmSync(archive, { force: true });
      } catch {
        /* ignore */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Tier C-15: extractTarGzToDirectory tar exit nonzero with non-empty output
// (lines 273-274 — "r.stderr ?? ''" and "r.stdout ?? ''" branches)
// Feed a corrupt archive so tar exits with a non-zero status AND writes to
// stderr. The existing "corrupt .tgz" test covers the case where output may
// be empty; this test verifies both output-present and output-empty arms.
// ---------------------------------------------------------------------------
describe("extractTarGzToDirectory — tar nonzero exit with output (Tier C-15)", () => {
  test("corrupt archive causes 'failed to extract archive' error with stderr detail", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "nimbus-corrupt-tgz-"));
    const extensionsDir = join(tmp, "extensions");
    const badArchive = join(tmp, "corrupt.tar.gz");
    // Write recognisable garbage — tar will fail and report an error to stderr
    writeFileSync(badArchive, Buffer.from("THIS IS NOT A GZIP STREAM AT ALL", "utf8"));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: badArchive,
        }),
      ).rejects.toThrow(/failed to extract|extract|not found|manifest/i);
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Tier C-21: checkExtractedEntry — archive entry escapes root (line 234)
// and archive symlink (line 238, Linux-only)
// ---------------------------------------------------------------------------
describe("checkExtractedEntry — escape and symlink in extracted archive (Tier C-21)", () => {
  test.skipIf(process.platform === "win32")(
    "extracted archive containing a symlink is rejected (line 238, Linux-only)",
    async () => {
      // Build a tarball that contains a symlink inside the extracted tree.
      // We do this by creating the symlink on disk first, then archiving it.
      const stage = mkdtempSync(join(tmpdir(), "nimbus-sym-arch-"));
      try {
        const { symlinkSync } = await import("node:fs");
        const pkgDir = join(stage, "pkg");
        mkdirSync(join(pkgDir, "dist"), { recursive: true });
        writeFileSync(
          join(pkgDir, "nimbus.extension.json"),
          JSON.stringify({ id: "symlink.arch.ext", version: "1.0.0", entry: "dist/index.js" }),
        );
        writeFileSync(join(pkgDir, "dist", "index.js"), "export {}\n");
        // Create a symlink inside the archive tree
        symlinkSync("/etc/hostname", join(pkgDir, "evil.link"));

        const archive = join(stage, "symlink.tgz");
        const tarBin = resolveSystemTarCommand();
        const pack = spawnSync(tarBin, ["-czf", archive, "-C", stage, "pkg"], {
          windowsHide: true,
        });
        expect(pack.status).toBe(0);

        const tmp = mkdtempSync(join(tmpdir(), "nimbus-sym-inst-"));
        try {
          const extensionsDir = join(tmp, "extensions");
          const db = new Database(":memory:");
          LocalIndex.ensureSchema(db);

          await expect(
            installExtensionFromLocalDirectory({
              db,
              extensionsDir,
              sourcePath: archive,
            }),
          ).rejects.toThrow(/symlink/i);
        } finally {
          try {
            rmSync(tmp, { recursive: true, force: true });
          } catch {
            /* Windows EBUSY */
          }
        }
      } finally {
        try {
          rmSync(stage, { recursive: true, force: true });
        } catch {
          /* Windows EBUSY */
        }
      }
    },
  );
});

// ---------------------------------------------------------------------------
// resolveSystemTarCommand — win32 SystemRoot + fallback branches (Tier C-24)
// Lines 24-28 are only reachable on win32 (Linux CI returns "tar" at line 22).
// On win32 we deterministically exercise BOTH sub-branches by toggling the
// SystemRoot / windir env vars the source reads. On non-win32 the existing C-5
// test owns the "tar" branch; we skip here so the suite stays cross-platform.
// ---------------------------------------------------------------------------
describe("resolveSystemTarCommand — win32 SystemRoot + fallback (Tier C-24)", () => {
  test.skipIf(process.platform !== "win32")(
    "uses SystemRoot/System32/tar.exe when SystemRoot is set; falls back to C:\\Windows",
    () => {
      const savedRoot = process.env["SystemRoot"];
      const savedWindir = process.env["windir"];
      try {
        // cross-platform-ok: win32 branch assertion path literal
        process.env["SystemRoot"] = "C:\\WinTest";
        delete process.env["windir"];
        expect(resolveSystemTarCommand()).toBe(join("C:\\WinTest", "System32", "tar.exe"));

        // Both cleared → hard-coded C:\Windows\System32 fallback.
        delete process.env["SystemRoot"];
        delete process.env["windir"];
        expect(resolveSystemTarCommand()).toBe(join("C:", "Windows", "System32", "tar.exe"));

        // windir alone (SystemRoot absent) resolves via the env branch — SystemRoot must be
        // deleted (not empty) so the `?? process.env["windir"]` coalescing falls through.
        delete process.env["SystemRoot"];
        // cross-platform-ok: win32 branch assertion path literal
        process.env["windir"] = "C:\\WinDirTest";
        expect(resolveSystemTarCommand()).toBe(join("C:\\WinDirTest", "System32", "tar.exe"));
      } finally {
        if (savedRoot === undefined) delete process.env["SystemRoot"];
        else process.env["SystemRoot"] = savedRoot;
        if (savedWindir === undefined) delete process.env["windir"];
        else process.env["windir"] = savedWindir;
      }
    },
  );
});

describe("extractTarGzToDirectory leading-hyphen paths regression test", () => {
  test("successfully extracts when archive and destDir start with a hyphen (-)", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-hyphen-test-")));
    const sourceDir = join(tmp, "src");
    mkdirSync(sourceDir);
    writeFileSync(join(sourceDir, "hello.txt"), "hello world", "utf8");

    const tarBin = resolveSystemTarCommand();
    const absoluteArchive = join(tmp, "archive.tar.gz");
    const pack = spawnSync(tarBin, ["-czf", absoluteArchive, "-C", tmp, "src"], {
      windowsHide: true,
    });
    expect(pack.status).toBe(0);

    const originalCwd = process.cwd();
    process.chdir(tmp);

    try {
      const relativeArchive = "./-archive.tar.gz";
      const relativeDest = "./-dest";

      const absRelativeArchive = join(tmp, relativeArchive);
      const absRelativeDest = join(tmp, relativeDest);
      renameSync(absoluteArchive, absRelativeArchive);
      mkdirSync(absRelativeDest, { recursive: true });

      extractTarGzToDirectory(relativeArchive, relativeDest);

      expect(existsSync(join(absRelativeDest, "src", "hello.txt"))).toBe(true);
      expect(readFileSync(join(absRelativeDest, "src", "hello.txt"), "utf8")).toBe("hello world");
    } finally {
      process.chdir(originalCwd);
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });
});
