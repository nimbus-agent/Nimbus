import { describe, expect, it, mock } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as tar from "tar";
import { createPerformUpgrade } from "./auto-update-orchestrate.ts";
import { extractPackage as realExtractPackage } from "./package-extract.ts";
import {
  MANIFEST_V11,
  mkAvailable,
  sha,
  writePackage,
} from "./testing/auto-update-orchestrate.test-helpers.ts";
import { pendingDir as pendingVersionDir } from "./version-store.ts";

describe("createPerformUpgrade", () => {
  it("accepts a package hash reported in upper-case hex (comparison is case-insensitive)", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-case-"));
    try {
      const extractPackage = mock(async () => {
        throw new Error("reached extract");
      });
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new TextEncoder().encode("pkg"),
        signal: new AbortController().signal,
        sha256OfPackage: async () => "F".repeat(64),
        extractPackage,
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow: async () => {},
      });
      // Past the hash check: the next step (extract) is what fails, not sha256_mismatch.
      await expect(perform(mkAvailable())).rejects.toThrow("reached extract");
      expect(extractPackage).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up pendingDir and throws swap_failed when applyUpgradeSwap throws", async () => {
    // Trigger: extensionsRoot points to a temp dir where the extension's install
    // directory does NOT exist. applyUpgradeSwap's rename(installPath, newPrevPath)
    // throws ENOENT → the catch block fires → rejects with "swap_failed: ...".
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-swap-fail-"));
    let pendingDir: string | undefined;
    try {
      // extensionsRoot exists but com.example.a does NOT — intentional.
      const extensionsRoot = join(root, "extensions");
      await mkdir(extensionsRoot, { recursive: true });

      const tarballBytes = new TextEncoder().encode("fake-tarball");
      const stopExtensionClient = mock(async (_id: string) => {});
      const dbUpdateExtensionRow = mock(
        async (
          _id: string,
          _version: string,
          _manifestHash: string,
          _entryHash: string,
          _treeDigest: string,
        ) => {},
      );

      // extractPackage creates the pendingDir so applyUpgradeSwap can reach the rename.
      const extractPackage = mock(async (_archive: string, destDir: string) => {
        pendingDir = destDir;
        await writePackage(destDir, MANIFEST_V11, "entry-v1.1");
        return { sourceRoot: destDir, treeDigest: "d".repeat(64) };
      });

      const perform = createPerformUpgrade({
        extensionsRoot,
        reverifyManifest: async () => {},
        fetchPackage: async () => tarballBytes,
        signal: new AbortController().signal,
        // Return exactly update.packageSha256 so the package check passes.
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage,
        stopExtensionClient,
        dbUpdateExtensionRow,
      });

      const err = await perform(mkAvailable()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/^swap_failed:/);

      // pendingDir must have been removed by the catch cleanup.
      if (pendingDir !== undefined) {
        const { stat: fsStat } = await import("node:fs/promises");
        await expect(fsStat(pendingDir)).rejects.toThrow();
      }

      // db row and stopExtensionClient must NOT have been called on failure.
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(stopExtensionClient).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("a refused package leaves the installed version and digest untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-refused-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");
      const dbUpdateExtensionRow = mock(async () => {});
      const stopExtensionClient = mock(async () => {});
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new Uint8Array([1, 2, 3]),
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: async () => {
          throw new Error("package_entry_refused: evil (SymbolicLink)");
        },
        stopExtensionClient,
        dbUpdateExtensionRow,
      });
      await expect(perform(mkAvailable())).rejects.toThrow(/package_entry_refused/);
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("old");
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(stopExtensionClient).not.toHaveBeenCalled();
      // The temp archive is gone too, on the failure path.
      expect(await readdir(join(root, "extensions"))).toEqual(["com.example.a"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a successful upgrade leaves no pending directory or temp archive behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-clean-"));
    try {
      const extensionsRoot = join(root, "extensions");
      const extRoot = join(extensionsRoot, "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");

      // The package sits inside ONE top-level folder, so sourceRoot differs from the extraction dir.
      const build = join(root, "build");
      await writePackage(join(build, "pkg"), MANIFEST_V11, "entry-v1.1");
      const archive = join(root, "pkg.tgz");
      await tar.c({ gzip: true, file: archive, cwd: build }, ["pkg"]);
      const archiveBytes = new Uint8Array(await readFile(archive));

      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformUpgrade({
        extensionsRoot,
        reverifyManifest: async () => {},
        fetchPackage: async () => archiveBytes,
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: realExtractPackage,
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow,
      });
      await perform(mkAvailable());

      expect(await readFile(join(extRoot, "dist", "index.js"), "utf8")).toBe("entry-v1.1");
      expect(dbUpdateExtensionRow).toHaveBeenCalledWith(
        "com.example.a",
        "1.1.0",
        sha(MANIFEST_V11),
        sha("entry-v1.1"),
        expect.stringMatching(/^[0-9a-f]{64}$/),
      );
      const pending = pendingVersionDir(extensionsRoot, "com.example.a", "1.1.0");
      expect(existsSync(pending)).toBe(false);
      expect(existsSync(`${pending}.tgz`)).toBe(false);
      expect((await readdir(dirname(pending))).filter((n) => n.endsWith(".tgz"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a cleanup that throws after a committed swap still resolves and still stops the client", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");
      const stopExtensionClient = mock(async (_id: string) => {});
      const dbUpdateExtensionRow = mock(async () => {});
      const removePath = mock(async (_p: string) => {
        throw new Error("EBUSY: resource busy or locked");
      });
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new Uint8Array([1]),
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: async (_archive: string, destDir: string) => {
          await writePackage(destDir, MANIFEST_V11, "entry-v1.1");
          await writeFile(join(destDir, "marker.txt"), "new");
          return { sourceRoot: destDir, treeDigest: "d".repeat(64) };
        },
        stopExtensionClient,
        dbUpdateExtensionRow,
        removePath,
      });

      await perform(mkAvailable());

      expect(removePath).toHaveBeenCalledTimes(2);
      expect(dbUpdateExtensionRow).toHaveBeenCalledTimes(1);
      expect(stopExtensionClient).toHaveBeenCalledWith("com.example.a");
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("new");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
