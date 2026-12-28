import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { insertExtensionRow } from "../automation/extension-store.ts";
import {
  PRE_T2_DISABLE_REASON,
  preT2DisabledRegistry,
  preT2DisableMessage,
  signatureDisabledRegistry,
} from "../extensions/hard-disable.ts";
import { EXTENSION_MANIFEST_FILENAME } from "../extensions/manifest.ts";
import { prevVersionsDir } from "../extensions/version-store.ts";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import { setupAutomationRpcEdgesTests } from "./testing/automation-rpc.edges.test-helpers.ts";

const { indexDb, tempDir } = setupAutomationRpcEdgesTests();

describe("extension.list / extension.info — pre-T2 and prev decorations", () => {
  function seedRow(db: Database, id: string, installPath: string): void {
    insertExtensionRow(db, {
      id,
      version: "2.0.0",
      install_path: installPath,
      manifest_hash: "m".repeat(64),
      entry_hash: "e".repeat(64),
      enabled: 0,
      installed_at: 1,
      last_verified_at: 1,
    });
  }

  test("a pre-T2 row is flagged needs_reinstall, and only it survives the needs-reinstall filter", async () => {
    const db = indexDb();
    // Install paths under a fresh temp dir: a `_prev/` probe beside them can only ever see this
    // test's own (empty) directory, never one the shared OS temp root happens to hold.
    const root = tempDir("nimbus-pret2-list-");
    seedRow(db, "com.example.legacy", join(root, "legacy", "active"));
    seedRow(db, "com.example.modern", join(root, "modern", "active"));
    preT2DisabledRegistry.mark("com.example.legacy");

    const all = await dispatchAutomationRpc({ method: "extension.list", params: {}, db });
    const rows = (all as { value: { extensions: Array<Record<string, unknown>> } }).value
      .extensions;
    const byId = new Map(rows.map((r) => [r["id"], r]));
    expect(byId.get("com.example.legacy")?.["disabled_reason"]).toBe(PRE_T2_DISABLE_REASON);
    expect(byId.get("com.example.legacy")?.["needs_reinstall"]).toBe(true);
    expect(byId.get("com.example.modern")).not.toHaveProperty("disabled_reason");
    expect(byId.get("com.example.modern")).not.toHaveProperty("needs_reinstall");

    const filtered = await dispatchAutomationRpc({
      method: "extension.list",
      params: { filter: "needs-reinstall" },
      db,
    });
    expect(
      (filtered as { value: { extensions: Array<{ id: string }> } }).value.extensions.map(
        (e) => e.id,
      ),
    ).toEqual(["com.example.legacy"]);
  });

  test("extension.info on a pre-T2 row returns the reinstall message and its deps", async () => {
    const db = indexDb();
    seedRow(db, "com.example.legacy", join(tempDir("nimbus-pret2-info-"), "legacy", "active"));
    preT2DisabledRegistry.mark("com.example.legacy");
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.legacy" },
      db,
    });
    const value = (out as { value: { extension: Record<string, unknown>; message: string } }).value;
    expect(value.message).toBe(preT2DisableMessage("com.example.legacy", "2.0.0"));
    expect(value.extension["disabled_reason"]).toBe(PRE_T2_DISABLE_REASON);
    expect(value.extension["needs_reinstall"]).toBe(true);
    expect(value.extension["forwardDeps"]).toEqual([]);
    expect(value.extension["reverseDeps"]).toEqual([]);
  });

  describe("author metadata (funding and license)", () => {
    const MANIFEST = JSON.stringify({
      id: "com.example.meta",
      name: "Meta",
      version: "1.0.0",
      entry: "dist/index.js",
      permissions: { network: [] },
      funding: [{ url: "https://github.com/sponsors/acme" }],
      license: "MIT",
    });

    function seedWithManifest(db: Database): string {
      const root = tempDir("nimbus-author-meta-");
      const installPath = join(root, "meta", "active");
      mkdirSync(installPath, { recursive: true });
      writeFileSync(join(installPath, EXTENSION_MANIFEST_FILENAME), MANIFEST);
      insertExtensionRow(db, {
        id: "com.example.meta",
        version: "1.0.0",
        install_path: installPath,
        manifest_hash: createHash("sha256").update(MANIFEST).digest("hex"),
        entry_hash: "e".repeat(64),
        enabled: 1,
        installed_at: 1,
        last_verified_at: 1,
      });
      return installPath;
    }

    async function infoOf(db: Database): Promise<Record<string, unknown>> {
      const out = await dispatchAutomationRpc({
        method: "extension.info",
        params: { id: "com.example.meta" },
        db,
      });
      return (out as { value: { extension: Record<string, unknown> } }).value.extension;
    }

    test("extension.info returns funding and license from the hash-checked manifest", async () => {
      const db = indexDb();
      seedWithManifest(db);
      const ext = await infoOf(db);
      expect(ext["funding"]).toEqual([{ url: "https://github.com/sponsors/acme" }]);
      expect(ext["license"]).toBe("MIT");
    });

    test("a signature-disabled row still carries them", async () => {
      const db = indexDb();
      seedWithManifest(db);
      signatureDisabledRegistry.mark("com.example.meta", "signature_failed");
      try {
        const ext = await infoOf(db);
        expect(ext["disabled_reason"]).toBeDefined();
        expect(ext["funding"]).toEqual([{ url: "https://github.com/sponsors/acme" }]);
        expect(ext["license"]).toBe("MIT");
      } finally {
        signatureDisabledRegistry.reset();
      }
    });

    test("a manifest edited after install reports no metadata", async () => {
      const db = indexDb();
      const installPath = seedWithManifest(db);
      writeFileSync(join(installPath, EXTENSION_MANIFEST_FILENAME), MANIFEST.replace("MIT", "GPL"));
      const ext = await infoOf(db);
      expect(ext["funding"]).toBeNull();
      expect(ext["license"]).toBeNull();
    });
  });

  /** The flat install is `<extensionsDir>/<id>`; `prevVersionsDir(extensionsDir, id)` holds the rollback copies. */
  function extensionsDirWithPrev(prev: "two" | "semver" | "prerelease" | "empty" | "file"): string {
    const extensionsDir = join(tempDir("nimbus-ext-root-"), "extensions");
    mkdirSync(join(extensionsDir, "com.example.a"), { recursive: true });
    const prevDir = prevVersionsDir(extensionsDir, "com.example.a");
    const mk = (v: string) => mkdirSync(join(prevDir, v), { recursive: true });
    if (prev === "two") {
      mk("1.4.0");
      mk("1.3.0");
    }
    if (prev === "semver") {
      // A code-unit sort picks 1.9.0; semver precedence picks 1.10.0.
      mk("1.9.0");
      mk("1.10.0");
    }
    if (prev === "prerelease") {
      // Prerelease identifiers compare in ASCII order, so "beta" outranks "RC1" whatever order
      // the filesystem lists them in.
      mk("1.4.0-RC1");
      mk("1.4.0-beta");
    }
    if (prev === "empty") mkdirSync(prevDir, { recursive: true });
    if (prev === "file") {
      mkdirSync(dirname(prevDir), { recursive: true });
      writeFileSync(prevDir, "not a directory");
    }
    return extensionsDir;
  }

  async function infoPrevVersion(extensionsDir: string): Promise<unknown> {
    const db = indexDb();
    seedRow(db, "com.example.a", join(extensionsDir, "com.example.a"));
    const out = await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "com.example.a" },
      db,
      extensionsDir,
    });
    return (out as { value: { extension: Record<string, unknown> } }).value.extension[
      "prevVersion"
    ];
  }

  test("prevVersion is the newest version kept under prev/ when several are present", async () => {
    expect(await infoPrevVersion(extensionsDirWithPrev("two"))).toBe("1.4.0");
  });

  test("the order is semver precedence (1.10.0 over 1.9.0), never the filesystem's listing order", async () => {
    expect(await infoPrevVersion(extensionsDirWithPrev("semver"))).toBe("1.10.0");
    expect(await infoPrevVersion(extensionsDirWithPrev("prerelease"))).toBe("1.4.0-beta");
  });

  test("an empty prev/ means no previous version", async () => {
    expect(await infoPrevVersion(extensionsDirWithPrev("empty"))).toBeNull();
  });

  test("an unreadable prev/ (a file, not a directory) still returns the row, with no version", async () => {
    expect(await infoPrevVersion(extensionsDirWithPrev("file"))).toBeNull();
  });
});
