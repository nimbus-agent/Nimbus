/** Startup and strict verification of one extension: the hash checks. */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupExtensionTestDirs, makeExtensionTestDir } from "../../test/fixtures/extension.ts";
import { insertExtensionRow } from "../automation/extension-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { recoveredPendingRehashRegistry } from "./hard-disable.ts";
import { memoryLogger } from "./testing/verify-extensions.test-helpers.ts";
import { verifyExtensionsBestEffort, verifyOneExtensionStrict } from "./verify-extensions.ts";

afterEach(() => {
  recoveredPendingRehashRegistry.reset();
  cleanupExtensionTestDirs();
});

function makeExtensionDir(
  prefix: string,
  id: string,
  entryContent: string,
): { dir: string; manifestHex: string; entryPath: string } {
  const dir = makeExtensionTestDir(prefix);
  const manifestPath = join(dir, "nimbus.extension.json");
  writeFileSync(manifestPath, JSON.stringify({ id, version: "1.0.0", name: id }), "utf8");
  mkdirSync(join(dir, "dist"), { recursive: true });
  const entryPath = join(dir, "dist/index.js");
  writeFileSync(entryPath, entryContent, "utf8");
  const manifestHex = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
  return { dir, manifestHex, entryPath };
}

describe("verifyExtensionsBestEffort", () => {
  test("no-op below schema v10", async () => {
    const db = new Database(":memory:");
    const { logger, warns } = memoryLogger();
    await verifyExtensionsBestEffort(db, logger);
    expect(warns).toHaveLength(0);
  });

  test("manifest hash mismatch logs error and disables extension", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { dir } = makeExtensionDir("nimbus-ext-vfy-", "bad", "console.log(1)\n");

    const t = Date.now();
    insertExtensionRow(db, {
      id: "bad",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      installed_at: t,
      last_verified_at: t,
    });

    const { logger, warns, errors } = memoryLogger();
    await verifyExtensionsBestEffort(db, logger);
    expect(errors.some((w) => JSON.stringify(w).includes("manifest hash mismatch"))).toBe(true);
    expect(warns).toHaveLength(0);
    const row = db.query("SELECT enabled FROM extension WHERE id = ?").get("bad") as {
      enabled: number;
    };
    expect(row.enabled).toBe(0);
  });

  test("entry hash mismatch logs error and disables extension", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { dir, manifestHex } = makeExtensionDir("nimbus-ext-vfy-entry-", "ent", "export {}\n");

    const t = Date.now();
    insertExtensionRow(db, {
      id: "ent",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: manifestHex,
      entry_hash: "0".repeat(64),
      installed_at: t,
      last_verified_at: t,
    });

    const { logger, errors } = memoryLogger();
    await verifyExtensionsBestEffort(db, logger);
    expect(errors.some((w) => JSON.stringify(w).includes("entry hash mismatch"))).toBe(true);
    const row = db.query("SELECT enabled FROM extension WHERE id = ?").get("ent") as {
      enabled: number;
    };
    expect(row.enabled).toBe(0);
  });

  test("manifest hash mismatch calls mesh.stopExtensionClient when mesh is supplied", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const { dir } = makeExtensionDir("nimbus-ext-mesh-stop-", "tampered", "console.log(1)\n");
    const t = Date.now();
    insertExtensionRow(db, {
      id: "tampered",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      installed_at: t,
      last_verified_at: t,
    });
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (id: string) => {
        stopped.push(id);
      },
    };
    const { logger } = memoryLogger();
    await verifyExtensionsBestEffort(db, logger, mesh);
    expect(stopped).toEqual(["tampered"]);
    const row = db.query("SELECT enabled FROM extension WHERE id = ?").get("tampered") as {
      enabled: number;
    };
    expect(row.enabled).toBe(0);
  });
});

describe("verifyOneExtensionStrict (S7-F3)", () => {
  test("returns true when files match, false after entry mutation", () => {
    const initialEntry = "/* original */";
    const { dir, manifestHex, entryPath } = makeExtensionDir(
      "nimbus-strict-",
      "ext.strict",
      initialEntry,
    );
    const entryHex = createHash("sha256").update(readFileSync(entryPath)).digest("hex");
    const row = {
      id: "ext.strict",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: manifestHex,
      entry_hash: entryHex,
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    expect(verifyOneExtensionStrict(row)).toBe(true);
    writeFileSync(entryPath, "/* TAMPERED */", "utf8");
    expect(verifyOneExtensionStrict(row)).toBe(false);
  });

  test("returns false when manifest is mutated", () => {
    const { dir, manifestHex, entryPath } = makeExtensionDir(
      "nimbus-strict-2-",
      "ext.strict.m",
      "x",
    );
    const entryHex = createHash("sha256").update(readFileSync(entryPath)).digest("hex");
    const row = {
      id: "ext.strict.m",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: manifestHex,
      entry_hash: entryHex,
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    expect(verifyOneExtensionStrict(row)).toBe(true);
    writeFileSync(
      join(dir, "nimbus.extension.json"),
      JSON.stringify({ id: "ext.strict.m", version: "1.0.0", name: "tampered" }),
      "utf8",
    );
    expect(verifyOneExtensionStrict(row)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// verifyOneExtensionStrict — additional branch coverage
// ---------------------------------------------------------------------------

describe("verifyOneExtensionStrict — branch coverage", () => {
  test("returns false when install_path has no manifest file", () => {
    // Line 220 — manifestPath === undefined branch
    const dir = mkdtempSync(join(tmpdir(), "nimbus-strict-noman-"));
    // Do NOT write nimbus.extension.json → resolveExtensionManifestPath returns undefined
    const row = {
      id: "ext.no-manifest",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    try {
      expect(verifyOneExtensionStrict(row)).toBe(false);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  test("returns false when manifest file exists but cannot be read (readFileSync throws)", () => {
    // Line 224-225 — readFileSync catch branch
    const dir = mkdtempSync(join(tmpdir(), "nimbus-strict-badread-"));
    // Create a directory at the manifest path so readFileSync throws EISDIR
    const manifestPath = join(dir, "nimbus.extension.json");
    mkdirSync(manifestPath, { recursive: true });
    const row = {
      id: "ext.bad-read",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    try {
      expect(verifyOneExtensionStrict(row)).toBe(false);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  test("returns false when entry field is empty string — defaults to dist/index.js which is missing", () => {
    // Line 230 — manifest.entry === "" branch → defaults dist/index.js, then line 232 existsSync false
    const dir = mkdtempSync(join(tmpdir(), "nimbus-strict-emptyentry-"));
    // manifest with entry: "" so we hit the default path, but NO dist/index.js
    const manifestContent = JSON.stringify({ id: "ext.empty-entry", version: "1.0.0", entry: "" });
    const manifestBytes = Buffer.from(manifestContent, "utf8");
    writeFileSync(join(dir, "nimbus.extension.json"), manifestBytes);
    const manifestHex = createHash("sha256").update(manifestBytes).digest("hex");
    // Do NOT create dist/index.js
    const row = {
      id: "ext.empty-entry",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: manifestHex,
      entry_hash: "0".repeat(64),
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    try {
      expect(verifyOneExtensionStrict(row)).toBe(false);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });

  test("returns false when entry file cannot be read (readFileSync throws after existsSync=true)", () => {
    // Line 236-237 — entryBytes readFileSync catch branch
    const dir = mkdtempSync(join(tmpdir(), "nimbus-strict-entryread-"));
    const manifestContent = JSON.stringify({
      id: "ext.entry-read-err",
      version: "1.0.0",
      entry: "dist/index.js",
    });
    const manifestBytes = Buffer.from(manifestContent, "utf8");
    writeFileSync(join(dir, "nimbus.extension.json"), manifestBytes);
    const manifestHex = createHash("sha256").update(manifestBytes).digest("hex");
    // Create a directory at dist/index.js so existsSync returns true but readFileSync throws EISDIR
    mkdirSync(join(dir, "dist", "index.js"), { recursive: true });
    const row = {
      id: "ext.entry-read-err",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: manifestHex,
      entry_hash: "0".repeat(64),
      enabled: 1 as const,
      installed_at: 0,
      last_verified_at: 0,
      tree_digest: null,
    };
    try {
      expect(verifyOneExtensionStrict(row)).toBe(false);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// runHashVerification — manifest-missing / entry-default / entry-missing
// ---------------------------------------------------------------------------

describe("verifyExtensionsBestEffort — runHashVerification branch coverage", () => {
  test("manifest file missing → warn, touchVerifiedAt, extension stays enabled (not disabled)", async () => {
    // Lines 151-157 — manifestPath === undefined branch in runHashVerification
    // Achieved by making install_path a directory with no manifest file but with _prev present so
    // crash-recovery code still reaches runHashVerification.
    // Easiest: use an install_path that exists (so maybeRecoverMissingActive returns true)
    // but has no manifest file.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const dir = mkdtempSync(join(tmpdir(), "nimbus-noman-rh-"));
    // Create dist/index.js so the dir "exists" but no manifest
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.js"), "// entry", "utf8");
    const now = Date.now();
    insertExtensionRow(db, {
      id: "ext.no-manifest-rh",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    const { logger, warns, errors } = memoryLogger();
    try {
      await verifyExtensionsBestEffort(db, logger);
      expect(warns.some((w) => JSON.stringify(w).includes("manifest file missing"))).toBe(true);
      expect(errors).toHaveLength(0);
      // Extension must NOT be hard-disabled — manifest-missing is a warn path that returns false
      // without calling disableAndStopExtension
      const row = db
        .query("SELECT enabled FROM extension WHERE id = ?")
        .get("ext.no-manifest-rh") as {
        enabled: number;
      };
      expect(row.enabled).toBe(1);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      try {
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });

  test("entry file missing (manifest entry field empty → default dist/index.js) → warn, not disabled", async () => {
    // Lines 176-182 — entry="" defaults to dist/index.js, then existsSync false → warn + touchVerifiedAt
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const dir = mkdtempSync(join(tmpdir(), "nimbus-noentry-rh-"));
    const manifestContent = JSON.stringify({ id: "ext.no-entry-rh", version: "1.0.0", entry: "" });
    const manifestBytes = Buffer.from(manifestContent, "utf8");
    writeFileSync(join(dir, "nimbus.extension.json"), manifestBytes);
    // Do NOT create dist/index.js
    const now = Date.now();
    insertExtensionRow(db, {
      id: "ext.no-entry-rh",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: createHash("sha256").update(manifestBytes).digest("hex"),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    const { logger, warns, errors } = memoryLogger();
    try {
      await verifyExtensionsBestEffort(db, logger);
      expect(warns.some((w) => JSON.stringify(w).includes("entry file missing"))).toBe(true);
      expect(errors).toHaveLength(0);
      const row = db.query("SELECT enabled FROM extension WHERE id = ?").get("ext.no-entry-rh") as {
        enabled: number;
      };
      expect(row.enabled).toBe(1);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      try {
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });

  test("verifyOneExtension catch: runHashVerification throws → warn logged, extension not disabled", async () => {
    // Lines 211-213 — catch block in verifyOneExtension when runHashVerification throws
    // We cause this by making the manifest a directory (existsSync=true but readFileSync throws)
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const dir = mkdtempSync(join(tmpdir(), "nimbus-rh-throw-"));
    // Create a directory named nimbus.extension.json so existsSync(manifestPath) returns true
    // but readFileSync throws EISDIR
    mkdirSync(join(dir, "nimbus.extension.json"), { recursive: true });
    // resolveExtensionManifestPath uses existsSync(join(dir, "nimbus.extension.json")) which
    // returns true for directories → manifestPath is defined → readFileSync throws inside runHashVerification
    const now = Date.now();
    insertExtensionRow(db, {
      id: "ext.rh-throw",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    const { logger, warns } = memoryLogger();
    try {
      await verifyExtensionsBestEffort(db, logger);
      expect(warns.some((w) => JSON.stringify(w).includes("verify failed"))).toBe(true);
      // Extension must remain enabled — the catch path does not disable
      const row = db.query("SELECT enabled FROM extension WHERE id = ?").get("ext.rh-throw") as {
        enabled: number;
      };
      expect(row.enabled).toBe(1);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
      try {
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });
});
