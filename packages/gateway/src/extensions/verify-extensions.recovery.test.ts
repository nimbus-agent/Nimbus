/** Startup verification: crash recovery that promotes a previous version after an interrupted update. */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { cleanupExtensionTestDirs, setupFreshExtensionDb } from "../../test/fixtures/extension.ts";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { insertExtensionRow, listExtensions } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { LocalIndex } from "../index/local-index.ts";
import { forwardDeps, recordInstall } from "./dependency-store.ts";
import { recoveredPendingRehashMessage, recoveredPendingRehashRegistry } from "./hard-disable.ts";
import { computeExtensionPackageHashes } from "./package-hashes.ts";
import { insertRegistry } from "./registry/registry-store.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import { memoryLogger, stageMinimalExtension } from "./testing/verify-extensions.test-helpers.ts";
import { verifyExtensionsBestEffort } from "./verify-extensions.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";
import { prevVersionDir, prevVersionsDir, removeExtensionVersionStore } from "./version-store.ts";

afterEach(() => {
  recoveredPendingRehashRegistry.reset();
  cleanupExtensionTestDirs();
});

describe("verifyExtensionsBestEffort crash recovery (T2 PR 3)", () => {
  test("crash recovery promotes the semver-newest prev and records its measured hashes", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    const id = "com.example.crash-recover";
    try {
      const installPath = join(extensionsDir, id);
      const manifestText = JSON.stringify({ id, version: "1.10.0" });
      // 1.9.0 sorts after 1.10.0 lexically; the semver-newest must win.
      for (const v of ["1.9.0", "1.10.0"]) {
        const prevDir = prevVersionDir(extensionsDir, id, v);
        mkdirSync(join(prevDir, "dist"), { recursive: true });
        writeFileSync(
          join(prevDir, "nimbus.extension.json"),
          v === "1.10.0" ? manifestText : JSON.stringify({ id, version: v }),
          "utf8",
        );
        writeFileSync(join(prevDir, "dist", "index.js"), `// entry ${v}`, "utf8");
      }

      insertExtensionRow(db, {
        id,
        version: "1.11.0", // pretend we were rolling 1.10.0 -> 1.11.0 when we crashed
        install_path: installPath,
        manifest_hash: "a".repeat(64), // the lost version's hashes: must NOT be kept
        entry_hash: "b".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, undefined, extensionsDir);

      expect(readFileSync(join(installPath, "nimbus.extension.json"), "utf8")).toBe(manifestText);
      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.version).toBe("1.10.0");
      // Promoted, described, but NOT blessed: disabled, no digest, pending an owner rehash.
      expect(row?.enabled).toBe(0);
      expect(row?.tree_digest).toBeNull();
      expect(recoveredPendingRehashRegistry.has(id)).toBe(true);
      expect(recoveredPendingRehashMessage(id, "1.10.0")).toContain("extension rehash");
      const measured = computeExtensionPackageHashes(installPath);
      expect(row?.manifest_hash).toBe(measured.manifestHash);
      expect(row?.entry_hash).toBe(measured.entryHash);

      const auditRow = db
        .query(
          `SELECT action_type, action_json FROM audit_log WHERE action_type = ? ORDER BY id DESC LIMIT 1`,
        )
        .get("extension.autoUpdate.crash_recovered") as
        | { action_type: string; action_json: string }
        | undefined;
      expect(auditRow).toBeDefined();
      const parsed = JSON.parse(auditRow!.action_json) as {
        id: string;
        promoted_from: string;
        requires_rehash: boolean;
      };
      expect(parsed.requires_rehash).toBe(true);
      expect(parsed.id).toBe(id);
      expect(parsed.promoted_from).toBe("1.10.0");
    } finally {
      removeExtensionVersionStore(extensionsDir, id);
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      db.close();
    }
  });

  test("crash recovery records the promoted version's kind when it differs from the row's", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    const id = "com.example.crash-kind";
    try {
      // The crash interrupted a pack -> code update: the row says 1.1.0 (code), and the only
      // version left to promote is the 1.0.0 starter pack, whose entry is its manifest.
      const prevDir = prevVersionDir(extensionsDir, id, "1.0.0");
      mkdirSync(prevDir, { recursive: true });
      writeFileSync(
        join(prevDir, "nimbus.extension.json"),
        JSON.stringify({
          id,
          version: "1.0.0",
          kind: "starter-pack",
          dependsOn: { "com.example.member": "^1.0.0" },
        }),
        "utf8",
      );
      insertExtensionRow(db, {
        id,
        version: "1.1.0",
        install_path: join(extensionsDir, id),
        manifest_hash: "a".repeat(64),
        entry_hash: "b".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
        kind: "extension",
      });
      // The 1.1.0 code had been approved to run; the pack recovery promotes has no code (I43).
      upsertRunGrant(db, {
        extension_id: id,
        service_id: "ext_com_example_crash_kind",
        version: "1.1.0",
        tree_digest: "c".repeat(64),
        permissions_json: "{}",
        model_access: 0,
        approved_at: 1,
        credentials_json: "{}",
      });

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, undefined, extensionsDir);

      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.version).toBe("1.0.0");
      expect(row?.kind).toBe("starter-pack");
      expect(getRunGrant(db, id)).toBeNull();
    } finally {
      removeExtensionVersionStore(extensionsDir, id);
      db.close();
      rmDirWithRetry(extensionsDir);
    }
  });

  test("crash recovery rewrites the edges from the promoted version", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    const id = "com.example.crash-edges";
    try {
      // The crash interrupted 1.0.0 -> 1.1.0, which had added com.example.dep-new; 1.0.0 declares
      // com.example.dep-old (from the source registry) and one from a registry named by URL.
      const prevDir = prevVersionDir(extensionsDir, id, "1.0.0");
      mkdirSync(join(prevDir, "dist"), { recursive: true });
      writeFileSync(
        join(prevDir, "nimbus.extension.json"),
        JSON.stringify({
          id,
          version: "1.0.0",
          dependsOn: {
            "com.example.dep-old": "^1.0.0",
            "com.example.dep-url": { range: "^2.0.0", registry: "https://elsewhere.test/" },
            "com.example.dep-other": { range: "^1.0.0", registry: "https://other.test/" },
          },
        }),
        "utf8",
      );
      writeFileSync(join(prevDir, "dist", "index.js"), "// entry 1.0.0", "utf8");
      insertExtensionRow(db, {
        id,
        version: "1.1.0",
        install_path: join(extensionsDir, id),
        manifest_hash: "a".repeat(64),
        entry_hash: "b".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });
      insertExtensionRow(db, {
        id: "com.example.dep-old",
        version: "1.2.0",
        install_path: join(extensionsDir, "com.example.dep-old"),
        manifest_hash: "a".repeat(64),
        entry_hash: "b".repeat(64),
        enabled: 0,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });
      const rootKey = encodeBase64(generateEd25519Keypair().pubkey);
      insertRegistry(db, {
        name: "main",
        url: "https://main.test/",
        rootKey,
        rootFingerprint: publisherKeyFingerprint(rootKey),
        lastSequence: 0,
        lastGeneratedAt: "2026-10-01T00:00:00Z",
        addedAt: 1,
        lastIndexSha256: null,
      });
      const otherKey = encodeBase64(generateEd25519Keypair().pubkey);
      insertRegistry(db, {
        name: "other",
        url: "https://other.test/",
        rootKey: otherKey,
        rootFingerprint: publisherKeyFingerprint(otherKey),
        lastSequence: 0,
        lastGeneratedAt: "2026-10-01T00:00:00Z",
        addedAt: 1,
        lastIndexSha256: null,
      });
      dbRun(
        db,
        "UPDATE extension SET source_registry = ?, source_root_fingerprint = ?, source_channel = ? WHERE id = ?",
        ["main", publisherKeyFingerprint(rootKey), "stable", id],
      );
      recordInstall(
        db,
        id,
        "1.1.0",
        [
          {
            id: "com.example.dep-new",
            range: "^1.0.0",
            resolvedVersion: "1.0.0",
            registry: "main",
          },
        ],
        1,
      );

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, undefined, extensionsDir);

      expect(listExtensions(db).find((r) => r.id === id)?.version).toBe("1.0.0");
      expect([...forwardDeps(db, id)].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: "com.example.dep-old", range: "^1.0.0", registry: "main" },
        // A URL naming an added registry is recorded by that registry's name; one never added, null.
        { id: "com.example.dep-other", range: "^1.0.0", registry: "other" },
        { id: "com.example.dep-url", range: "^2.0.0", registry: null },
      ]);
    } finally {
      removeExtensionVersionStore(extensionsDir, id);
      db.close();
      rmDirWithRetry(extensionsDir);
    }
  });

  test("hard-disables when neither the install dir nor any prev version exists", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const id = "com.example.crash-fail";
      const extRoot = join(extensionsDir, id);
      insertExtensionRow(db, {
        id,
        version: "1.0.0",
        install_path: extRoot,
        manifest_hash: "0".repeat(64),
        entry_hash: "0".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });

      await verifyExtensionsBestEffort(db, logger);

      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.enabled).toBe(0);

      const auditRow = db
        .query(
          `SELECT action_type, action_json FROM audit_log WHERE action_type = ? ORDER BY id DESC LIMIT 1`,
        )
        .get("extension.autoUpdate.crash_recovery_failed") as
        | { action_type: string; action_json: string }
        | undefined;
      expect(auditRow).toBeDefined();
      const parsed = JSON.parse(auditRow!.action_json) as { reason: string };
      expect(parsed.reason).toBe("auto_update_install_path_missing");
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      db.close();
    }
  });
});

describe("verifyExtensionsBestEffort — crash recovery extensions dir", () => {
  function stagePrev(extensionsDir: string, id: string): string {
    const prevDir = prevVersionDir(extensionsDir, id, "1.0.0");
    mkdirSync(join(prevDir, "dist"), { recursive: true });
    writeFileSync(join(prevDir, "nimbus.extension.json"), JSON.stringify({ id, version: "1.0.0" }));
    writeFileSync(join(prevDir, "dist", "index.js"), "// prev");
    return prevDir;
  }

  test("a slash id promotes from <dirname(ext)>/extension-versions/<slug>/prev", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-slash-rec-"));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { logger } = memoryLogger();
    const id = "acme/foo";
    try {
      const extensionsDir = join(root, "extensions");
      mkdirSync(extensionsDir, { recursive: true });
      const installPath = join(extensionsDir, id);
      const prevDir = stagePrev(extensionsDir, id);
      expect(prevDir.startsWith(join(root, "extension-versions"))).toBe(true);
      insertExtensionRow(db, {
        id,
        version: "1.1.0",
        install_path: installPath,
        manifest_hash: "0".repeat(64),
        entry_hash: "0".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, undefined, extensionsDir);

      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.version).toBe("1.0.0");
      expect(row?.enabled).toBe(0);
      expect(row?.tree_digest).toBeNull();
      expect(recoveredPendingRehashRegistry.has(id)).toBe(true);
      expect(existsSync(join(installPath, "nimbus.extension.json"))).toBe(true);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without the extensions dir, recovery is skipped with a log line and the row is disabled", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-slash-norec-"));
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { logger, warns } = memoryLogger();
    const id = "acme/foo";
    try {
      const extensionsDir = join(root, "extensions");
      mkdirSync(extensionsDir, { recursive: true });
      stagePrev(extensionsDir, id);
      insertExtensionRow(db, {
        id,
        version: "1.1.0",
        install_path: join(extensionsDir, id),
        manifest_hash: "0".repeat(64),
        entry_hash: "0".repeat(64),
        enabled: 1,
        installed_at: Date.now(),
        last_verified_at: Date.now(),
      });

      await verifyExtensionsBestEffort(db, logger);

      expect(listExtensions(db).find((r) => r.id === id)?.enabled).toBe(0);
      expect(JSON.stringify(warns)).toContain("crash recovery skipped");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("giving only the recovery dir does not run the orphan sweep", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const orphanDir = join(extensionsDir, "com.orphan");
      mkdirSync(orphanDir, { recursive: true });
      writeFileSync(join(orphanDir, "nimbus.extension.json"), "{}", "utf8");
      stageMinimalExtension(db, extensionsDir, "com.real", "1.0.0");

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, undefined, extensionsDir);

      expect(existsSync(orphanDir)).toBe(true);
    } finally {
      rmSync(extensionsDir, { recursive: true, force: true });
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// tryPromotePrevVersion edge cases
// ---------------------------------------------------------------------------

describe("verifyExtensionsBestEffort — tryPromotePrevVersion branches", () => {
  test("_prev dir exists but is empty → no promotion → hard-disables", async () => {
    // Line 63 — target === undefined (candidates.at(-1) is undefined when _prev/ is empty)
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    const id = "com.example.prev-empty";
    const extRoot = join(extensionsDir, id);
    // Create an empty prev dir (no version subdirs)
    mkdirSync(prevVersionsDir(extensionsDir, id), { recursive: true });
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: extRoot,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: Date.now(),
      last_verified_at: Date.now(),
    });
    try {
      await verifyExtensionsBestEffort(db, logger);
      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.enabled).toBe(0);
    } finally {
      removeExtensionVersionStore(extensionsDir, id);
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });

  test("_prev dir readdir throws (is a file) → no promotion → hard-disables", async () => {
    // Lines 59-60 — readdirSync catch → candidates = []
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    const id = "com.example.prev-file";
    const extRoot = join(extensionsDir, id);
    // Write a FILE named prev so readdirSync(prev) throws ENOTDIR
    mkdirSync(dirname(prevVersionsDir(extensionsDir, id)), { recursive: true });
    writeFileSync(prevVersionsDir(extensionsDir, id), "not-a-dir", "utf8");
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: extRoot,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: Date.now(),
      last_verified_at: Date.now(),
    });
    try {
      await verifyExtensionsBestEffort(db, logger);
      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.enabled).toBe(0);
    } finally {
      removeExtensionVersionStore(extensionsDir, id);
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });

  // D-CANDIDATE: lines 89-94 (renameSync catch in tryPromotePrevVersion).
  // Triggering this requires renameSync to throw on a destination path that does NOT yet exist
  // (if it existed, maybeRecoverMissingActive returns true before reaching tryPromotePrevVersion).
  // Cross-device rename or filesystem-level ACL manipulation would be needed — not reliably
  // reproducible cross-platform without introducing fragile platform-specific code.
});
