import { describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPerformDowngrade, createPerformUpgrade } from "./auto-update-orchestrate.ts";
import {
  MANIFEST_V11,
  mkAvailable,
  sha,
  writePackage,
} from "./testing/auto-update-orchestrate.test-helpers.ts";
import { prevVersionDir } from "./version-store.ts";

const MANIFEST_V10 = JSON.stringify({ id: "com.example.a", version: "1.0.0" });

describe("createPerformUpgrade", () => {
  it("downloads, verifies, swaps, invalidates mesh, updates extension row", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");

      const tarballBytes = new TextEncoder().encode("fake-tarball-bytes");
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
      const extractPackage = mock(async (_archive: string, destDir: string) => {
        await writePackage(destDir, MANIFEST_V11, "entry-v1.1");
        await writeFile(join(destDir, "marker.txt"), "new");
        return { sourceRoot: destDir, treeDigest: "d".repeat(64) };
      });

      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => tarballBytes,
        signal: new AbortController().signal,
        sha256OfPackage: async (b) => {
          expect(b).toEqual(tarballBytes);
          return "f".repeat(64);
        },
        extractPackage,
        stopExtensionClient,
        dbUpdateExtensionRow,
      });

      await perform(mkAvailable());

      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("new");
      expect(stopExtensionClient).toHaveBeenCalledWith("com.example.a");
      // The row gets the ENTRY FILE's hash — what startup verification re-measures — never the
      // tarball's.
      expect(dbUpdateExtensionRow).toHaveBeenCalledWith(
        "com.example.a",
        "1.1.0",
        sha(MANIFEST_V11),
        sha("entry-v1.1"),
        "d".repeat(64),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("checks the PACKAGE against packageSha256, not entryHash", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      await mkdir(join(root, "extensions", "com.example.a"), { recursive: true });
      const extractPackage = mock(async () => ({ sourceRoot: "", treeDigest: "" }));
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new Uint8Array([1, 2, 3]),
        signal: new AbortController().signal,
        // Equal to entryHash: the old check accepted this tarball; the fixed one must not.
        sha256OfPackage: async () => sha("entry-v1.1"),
        extractPackage,
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow: async () => {},
      });
      await expect(perform(mkAvailable())).rejects.toThrow(/sha256_mismatch/);
      expect(extractPackage).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a tarball whose extracted entry differs from entryHash, before the swap", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    let pendingDir: string | undefined;
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");
      const stopExtensionClient = mock(async () => {});
      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new Uint8Array([1, 2, 3]),
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: async (_archive, destDir) => {
          pendingDir = destDir;
          await writePackage(destDir, MANIFEST_V11, "tampered-entry");
          return { sourceRoot: destDir, treeDigest: "d".repeat(64) };
        },
        stopExtensionClient,
        dbUpdateExtensionRow,
      });

      await expect(perform(mkAvailable())).rejects.toThrow(/package_hash_mismatch: entry/);
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("old");
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(stopExtensionClient).not.toHaveBeenCalled();
      expect(pendingDir).toBeDefined();
      const { stat: fsStat } = await import("node:fs/promises");
      await expect(fsStat(pendingDir ?? "")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("apply refuses a package whose sha differs (sha256_mismatch, before any disk mutation)", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");

      const stopExtensionClient = mock(async () => {});
      const extractPackage = mock(async () => {
        throw new Error("should not reach extract");
      });
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => new Uint8Array([1, 2, 3]),
        signal: new AbortController().signal,
        sha256OfPackage: async () => "0".repeat(64), // mismatch
        extractPackage,
        stopExtensionClient,
        dbUpdateExtensionRow: async () => {},
      });

      await expect(perform(mkAvailable())).rejects.toThrow(/sha256_mismatch/);
      expect(stopExtensionClient).not.toHaveBeenCalled();
      expect(extractPackage).not.toHaveBeenCalled();
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("old");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("apply refuses when the re-fetched manifest signature fails, before the package is fetched", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "old");
      const fetchPackage = mock(async () => new Uint8Array([1]));
      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {
          throw new Error("signature_failed: ERR_REGISTRY_SIGNATURE_INVALID: does not verify");
        },
        fetchPackage,
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: async () => {
          throw new Error("should not reach extract");
        },
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow,
      });
      await expect(perform(mkAvailable())).rejects.toThrow(/^signature_failed/);
      expect(fetchPackage).not.toHaveBeenCalled();
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("old");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a package that cannot be fetched fails as download_failed", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-"));
    try {
      await mkdir(join(root, "extensions", "com.example.a"), { recursive: true });
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => {
          throw new Error("ERR_REGISTRY_UNREACHABLE: registry answered HTTP 503");
        },
        signal: new AbortController().signal,
        sha256OfPackage: async () => "f".repeat(64),
        extractPackage: async () => {
          throw new Error("should not reach extract");
        },
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow: async () => {},
      });
      await expect(perform(mkAvailable())).rejects.toThrow(
        /^download_failed: ERR_REGISTRY_UNREACHABLE/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** An upgrade whose fetch fails with `thrown`; nothing past the fetch may run. */
  async function upgradeFailingFetch(thrown: unknown): Promise<unknown> {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-fetch-"));
    try {
      const sha256OfPackage = mock(async () => "f".repeat(64));
      const perform = createPerformUpgrade({
        extensionsRoot: join(root, "extensions"),
        reverifyManifest: async () => {},
        fetchPackage: async () => {
          throw thrown;
        },
        signal: new AbortController().signal,
        sha256OfPackage,
        extractPackage: async () => {
          throw new Error("should not reach extract");
        },
        stopExtensionClient: async () => {},
        dbUpdateExtensionRow: async () => {},
      });
      const err = await perform(mkAvailable()).catch((e: unknown) => e);
      expect(sha256OfPackage).not.toHaveBeenCalled();
      return err;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it("a source registry gone since detection keeps its own phase, not download_failed", async () => {
    const err = await upgradeFailingFetch(
      new Error("source_registry_changed: registry main was removed"),
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("source_registry_changed: registry main was removed");
  });

  it("a non-Error fetch failure is stringified into download_failed", async () => {
    const err = await upgradeFailingFetch("socket hang up");
    expect((err as Error).message).toBe("download_failed: socket hang up");
  });

  it("a non-Error source_registry_changed fetch failure also keeps its own phase", async () => {
    const err = await upgradeFailingFetch("source_registry_changed: gone");
    expect((err as Error).message).toBe("source_registry_changed: gone");
  });
});

describe("createPerformDowngrade", () => {
  it("swaps the install dir and prev/<to>, invalidates mesh, updates extension row", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-down-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "vNew");
      await writePackage(
        prevVersionDir(join(root, "extensions"), "com.example.a", "1.0.0"),
        MANIFEST_V10,
        "entry-v1.0",
      );
      await writeFile(
        join(prevVersionDir(join(root, "extensions"), "com.example.a", "1.0.0"), "marker.txt"),
        "vOld",
      );

      const stopExtensionClient = mock(async () => {});
      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformDowngrade({
        extensionsRoot: join(root, "extensions"),
        stopExtensionClient,
        dbUpdateExtensionRow,
      });

      await perform(
        mkAvailable({
          fromVersion: "1.1.0",
          toVersion: "1.0.0",
          manifestHash: sha(MANIFEST_V10),
          entryHash: sha("entry-v1.0"),
        }),
      );

      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("vOld");
      expect(stopExtensionClient).toHaveBeenCalledWith("com.example.a");
      expect(dbUpdateExtensionRow).toHaveBeenCalledWith(
        "com.example.a",
        "1.0.0",
        sha(MANIFEST_V10),
        sha("entry-v1.0"),
        expect.stringMatching(/^[0-9a-f]{64}$/),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a missing _prev/<to> as downgrade_unavailable without touching the row", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-down-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "vNew");
      const stopExtensionClient = mock(async () => {});
      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformDowngrade({
        extensionsRoot: join(root, "extensions"),
        stopExtensionClient,
        dbUpdateExtensionRow,
      });
      await expect(
        perform(mkAvailable({ fromVersion: "1.1.0", toVersion: "1.0.0" })),
      ).rejects.toThrow(/downgrade_unavailable/);
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("vNew");
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(stopExtensionClient).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a _prev package that differs from the registry's claims, before the swap", async () => {
    const root = await mkdtemp(join(tmpdir(), "nimbus-orchestrate-down-"));
    try {
      const extRoot = join(root, "extensions", "com.example.a");
      await mkdir(extRoot, { recursive: true });
      await writeFile(join(extRoot, "marker.txt"), "vNew");
      await writePackage(
        prevVersionDir(join(root, "extensions"), "com.example.a", "1.0.0"),
        MANIFEST_V10,
        "edited-on-disk",
      );

      const stopExtensionClient = mock(async () => {});
      const dbUpdateExtensionRow = mock(async () => {});
      const perform = createPerformDowngrade({
        extensionsRoot: join(root, "extensions"),
        stopExtensionClient,
        dbUpdateExtensionRow,
      });

      await expect(
        perform(
          mkAvailable({
            fromVersion: "1.1.0",
            toVersion: "1.0.0",
            manifestHash: sha(MANIFEST_V10),
            entryHash: sha("entry-v1.0"),
          }),
        ),
      ).rejects.toThrow(/package_hash_mismatch: entry/);
      expect(await readFile(join(extRoot, "marker.txt"), "utf8")).toBe("vNew");
      expect(dbUpdateExtensionRow).not.toHaveBeenCalled();
      expect(stopExtensionClient).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
