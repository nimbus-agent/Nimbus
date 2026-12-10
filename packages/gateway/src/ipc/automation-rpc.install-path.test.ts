import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { listExtensions } from "../automation/extension-store.ts";
import { installExtensionFromLocalDirectory } from "../extensions/install-from-local.ts";
import { EXTENSION_MANIFEST_FILENAME } from "../extensions/manifest.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  checkedInstallSource,
  checkedPublisherKeyPath,
  isWithin,
  requireAbsolute,
} from "./automation-rpc/install-source-path.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";

/**
 * Phase 9 slice 5a (B1 S4-F5/S7-F7): `extension.install` reads only an absolute, real path outside
 * the gateway's own extensions directory, checked before the installer or the owner's prompt.
 */

const openDbs: Database[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function indexDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  openDbs.push(db);
  return db;
}

/** A temp dir by its REAL path (macOS's tmpdir is under a symlink). */
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function unsignedSource(root: string, id: string): string {
  const src = join(root, "src");
  mkdirSync(join(src, "dist"), { recursive: true });
  writeFileSync(
    join(src, EXTENSION_MANIFEST_FILENAME),
    JSON.stringify({ id, version: "1.0.0", entry: "dist/index.js" }),
  );
  writeFileSync(join(src, "dist", "index.js"), "export {}\n");
  return src;
}

/** A directory link (a junction on Windows, which needs no privilege). */
function linkDir(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function rpcCodeOf(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof AutomationRpcError ? e.rpcCode : undefined;
  }
  return undefined;
}

describe("checkedInstallSource", () => {
  test("refuses a relative path", () => {
    const root = tempDir("nimbus-isp-rel-");
    expect(() => checkedInstallSource("ext", join(root, "extensions"))).toThrow(/absolute path/);
    expect(rpcCodeOf(() => checkedInstallSource("ext", join(root, "extensions")))).toBe(-32602);
  });

  test("on Windows rules, refuses a drive-relative or UNC path and accepts a drive path", () => {
    for (const p of [String.raw`\ext`, "/ext", String.raw`\\server\share\ext`, "ext"]) {
      expect(() => requireAbsolute(p, "sourcePath", "win32")).toThrow(/on a drive/);
    }
    expect(() => requireAbsolute(String.raw`C:\ext`, "sourcePath", "win32")).not.toThrow();
    expect(() => requireAbsolute("d:/ext", "sourcePath", "win32")).not.toThrow();
  });

  test("on POSIX rules, a rooted path is absolute and a Windows drive path is not", () => {
    expect(() => requireAbsolute("/ext", "sourcePath", "linux")).not.toThrow();
    expect(() => requireAbsolute(String.raw`C:\ext`, "sourcePath", "linux")).toThrow(
      /must be an absolute path$/,
    );
  });

  test("a source that cannot be resolved for another reason is refused with that reason", () => {
    const root = tempDir("nimbus-isp-long-");
    const tooLong = join(root, "x".repeat(300));
    expect(rpcCodeOf(() => checkedInstallSource(tooLong, join(root, "extensions")))).toBe(-32602);
  });

  test("an extensions directory that cannot be read (not just missing) fails the install", () => {
    const root = tempDir("nimbus-isp-extfile-");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "file"), "x");
    const extDir = join(root, "file", "extensions");
    let code: unknown;
    try {
      realpathSync(extDir);
    } catch (e) {
      code = (e as { code?: unknown }).code;
    }
    const expected = code === "ENOENT" ? undefined : -32603;
    expect(rpcCodeOf(() => checkedInstallSource(join(root, "src"), extDir))).toBe(expected);
  });

  test("names a missing source as not found", () => {
    const root = tempDir("nimbus-isp-missing-");
    const missing = join(root, "nope");
    expect(() => checkedInstallSource(missing, join(root, "extensions"))).toThrow(
      `sourcePath not found: ${missing}`,
    );
  });

  test("refuses the extensions directory itself and anything under it", () => {
    const root = tempDir("nimbus-isp-inside-");
    const ext = join(root, "extensions");
    mkdirSync(join(ext, "com.example.a"), { recursive: true });
    for (const p of [ext, join(ext, "com.example.a")]) {
      expect(() => checkedInstallSource(p, ext)).toThrow(
        /inside the gateway's extensions directory/,
      );
    }
  });

  test("refuses a link that leads into the extensions directory, by its real path", () => {
    const root = tempDir("nimbus-isp-link-in-");
    const ext = join(root, "extensions");
    mkdirSync(join(ext, "com.example.a"), { recursive: true });
    const link = join(root, "innocent");
    linkDir(join(ext, "com.example.a"), link);
    expect(() => checkedInstallSource(link, ext)).toThrow(
      /inside the gateway's extensions directory/,
    );
  });

  test("accepts a sibling whose name only starts like the extensions directory", () => {
    const root = tempDir("nimbus-isp-sibling-");
    const ext = join(root, "extensions");
    mkdirSync(ext);
    const sibling = join(root, "extensions-dev");
    mkdirSync(sibling);
    expect(checkedInstallSource(sibling, ext)).toBe(sibling);
  });

  test("accepts any source before the first install creates the extensions directory", () => {
    const root = tempDir("nimbus-isp-noext-");
    const src = unsignedSource(root, "test.ext.first");
    expect(checkedInstallSource(src, join(root, "extensions"))).toBe(src);
  });

  test("returns the real path of a linked source", () => {
    const root = tempDir("nimbus-isp-real-");
    const src = unsignedSource(root, "test.ext.real");
    const link = join(root, "via-link");
    linkDir(src, link);
    expect(checkedInstallSource(link, join(root, "extensions"))).toBe(src);
  });
});

describe("checkedPublisherKeyPath", () => {
  test("refuses a relative key path and names a missing one", () => {
    const root = tempDir("nimbus-isp-key-");
    expect(() => checkedPublisherKeyPath("publisher.key")).toThrow(/publisherKeyPath must be/);
    const missing = join(root, "publisher.key");
    expect(() => checkedPublisherKeyPath(missing)).toThrow(
      `publisherKeyPath not found: ${missing}`,
    );
    writeFileSync(missing, "key\n");
    expect(checkedPublisherKeyPath(missing)).toBe(missing);
  });
});

describe("isWithin", () => {
  test("is true for a child named `..x`, and false for the parent and a sibling", () => {
    const base = join(sep === "\\" ? "C:\\" : "/", "a", "ext");
    expect(isWithin(base, join(base, "..x"))).toBe(true);
    expect(isWithin(base, join(base, ".."))).toBe(false);
    expect(isWithin(base, `${base}-dev`)).toBe(false);
  });

  test("folds case on Windows only", () => {
    expect(isWithin(String.raw`C:\Nimbus\Ext`, String.raw`c:\nimbus\ext\a`, "win32")).toBe(true);
    expect(isWithin(String.raw`C:\Nimbus\Ext`, String.raw`D:\nimbus\ext`, "win32")).toBe(false);
    expect(isWithin("/Nimbus/Ext", "/nimbus/ext/a", "linux")).toBe(false);
    expect(isWithin("/Nimbus/Ext", "/Nimbus/Ext", "linux")).toBe(true);
  });
});

describe("extension.install through the RPC", () => {
  test("a relative source is refused before the owner is asked, and nothing is installed", async () => {
    const root = tempDir("nimbus-isp-rpc-rel-");
    const db = indexDb();
    const asked: unknown[] = [];
    let caught: unknown;
    try {
      await dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: async (a) => {
          asked.push(a);
          return true;
        },
        params: { sourcePath: "src" },
        db,
        extensionsDir: join(root, "extensions"),
      });
    } catch (e) {
      caught = e;
    }
    expect((caught as AutomationRpcError).rpcCode).toBe(-32602);
    expect(asked).toEqual([]);
    expect(listExtensions(db)).toEqual([]);
  });

  test("a linked source installs from, and is approved at, its real path", async () => {
    const root = tempDir("nimbus-isp-rpc-link-");
    const src = unsignedSource(root, "test.ext.linked");
    const link = join(root, "via-link");
    linkDir(src, link);
    const asked: Array<{ payload?: Record<string, unknown> }> = [];
    const out = await dispatchAutomationRpc({
      method: "extension.install",
      ownerGate: async (a) => {
        asked.push(a as { payload?: Record<string, unknown> });
        return true;
      },
      params: { sourcePath: link },
      db: indexDb(),
      extensionsDir: join(root, "extensions"),
    });
    expect((out as { value: { id: string } }).value.id).toBe("test.ext.linked");
    expect(JSON.stringify(asked)).not.toContain("via-link");
  });

  test("an archive is recognised by the name the caller gave, not its real path's", async () => {
    const root = tempDir("nimbus-isp-blob-");
    const blob = join(root, "blob");
    writeFileSync(blob, "not really a gzip");
    const errorOf = async (opts: { sourceName?: string }) => {
      try {
        await installExtensionFromLocalDirectory({
          db: indexDb(),
          extensionsDir: join(root, "extensions"),
          sourcePath: blob,
          ...opts,
        });
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
      return "installed";
    };
    expect(await errorOf({})).toMatch(/must be a \.tar\.gz or \.tgz archive/);
    // Named as an archive, it gets past the suffix check and fails later, at extraction.
    expect(await errorOf({ sourceName: join(root, "pkg.tgz") })).not.toMatch(/must be a \.tar\.gz/);
  });

  test("a .tgz link to a file named otherwise reaches extraction through the RPC", async () => {
    const root = tempDir("nimbus-isp-tgzlink-");
    const blob = join(root, "blob");
    writeFileSync(blob, "not really a gzip");
    const link = join(root, "pkg.tgz");
    try {
      symlinkSync(blob, link, "file");
    } catch {
      return; // file links need a privilege on Windows; the test above covers the option there
    }
    let message = "";
    try {
      await dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: async () => true,
        params: { sourcePath: link },
        db: indexDb(),
        extensionsDir: join(root, "extensions"),
      });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).not.toBe("");
    expect(message).not.toMatch(/must be a \.tar\.gz/);
  });

  test("the installer refuses a source root that is itself a link (a swap after approval)", async () => {
    const root = tempDir("nimbus-isp-rootlink-");
    const src = unsignedSource(root, "test.ext.rootlink");
    const link = join(root, "via-link");
    linkDir(src, link);
    const db = indexDb();
    let caught: unknown;
    try {
      await installExtensionFromLocalDirectory({
        db,
        extensionsDir: join(root, "extensions"),
        sourcePath: link,
        approve: async () => true,
      });
    } catch (e) {
      caught = e;
    }
    expect(String(caught)).toContain("extension source is a symlink");
    expect(listExtensions(db)).toEqual([]);
  });
});
