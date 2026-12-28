/**
 * Startup verification passes over the installed set: dependency backfill, the
 * orphan sweep and the completeness guard.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupExtensionTestDirs, setupFreshExtensionDb } from "../../test/fixtures/extension.ts";
import { insertExtensionRow } from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { forwardDeps } from "./dependency-store.ts";
import { recoveredPendingRehashRegistry, signatureDisabledRegistry } from "./hard-disable.ts";
import {
  _resetMissingDependencyRegistry,
  missingDependencyRegistry,
} from "./missing-dependency-registry.ts";
import { memoryLogger, stageMinimalExtension } from "./testing/verify-extensions.test-helpers.ts";
import { verifyExtensionsBestEffort } from "./verify-extensions.ts";

afterEach(() => {
  recoveredPendingRehashRegistry.reset();
  cleanupExtensionTestDirs();
});

describe("verifyExtensionsBestEffort — dep-graph backfill (Task 12)", () => {
  test("backfill populates forward dep edges from on-disk manifest when extension_dependency is empty", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idA = "com.shared.A";
      const idB = "com.example.B";

      const dirA = join(extensionsDir, idA);
      mkdirSync(join(dirA, "dist"), { recursive: true });
      const mfBytesA = Buffer.from(
        JSON.stringify({ id: idA, version: "1.5.0", permissions: {} }),
        "utf8",
      );
      writeFileSync(join(dirA, "nimbus.extension.json"), mfBytesA);
      const entryTextA = "export default {};";
      writeFileSync(join(dirA, "dist", "index.js"), entryTextA);

      const dirB = join(extensionsDir, idB);
      mkdirSync(join(dirB, "dist"), { recursive: true });
      const mfBytesB = Buffer.from(
        JSON.stringify({
          id: idB,
          version: "1.0.0",
          permissions: {},
          dependsOn: { [idA]: "^1.0.0" },
        }),
        "utf8",
      );
      writeFileSync(join(dirB, "nimbus.extension.json"), mfBytesB);
      const entryTextB = "export default {};";
      writeFileSync(join(dirB, "dist", "index.js"), entryTextB);

      const now = Date.now();
      insertExtensionRow(db, {
        id: idA,
        version: "1.5.0",
        install_path: dirA,
        manifest_hash: createHash("sha256").update(mfBytesA).digest("hex"),
        entry_hash: createHash("sha256").update(entryTextA).digest("hex"),
        enabled: 1,
        installed_at: now,
        last_verified_at: now,
      });
      insertExtensionRow(db, {
        id: idB,
        version: "1.0.0",
        install_path: dirB,
        manifest_hash: createHash("sha256").update(mfBytesB).digest("hex"),
        entry_hash: createHash("sha256").update(entryTextB).digest("hex"),
        enabled: 1,
        installed_at: now,
        last_verified_at: now,
      });

      expect(forwardDeps(db, idB)).toHaveLength(0);

      await verifyExtensionsBestEffort(db, logger);

      const deps = forwardDeps(db, idB);
      expect(deps).toHaveLength(1);
      expect(deps[0]?.id).toBe(idA);
      expect(deps[0]?.range).toBe("^1.0.0");

      expect(forwardDeps(db, idA)).toHaveLength(0);
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      db.close();
    }
  });
});

describe("verifyExtensionsBestEffort — orphan-active sweep (Task 12)", () => {
  test("removes dirs with no extension row, leaves dirs with a row intact", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const orphanDir = join(extensionsDir, "com.orphan");
      mkdirSync(join(orphanDir, "dist"), { recursive: true });
      writeFileSync(
        join(orphanDir, "nimbus.extension.json"),
        JSON.stringify({ id: "com.orphan", version: "1.0.0", permissions: {} }),
        "utf8",
      );

      const realId = "com.real";
      const realDir = join(extensionsDir, realId);
      mkdirSync(join(realDir, "dist"), { recursive: true });
      const mfBytes = Buffer.from(
        JSON.stringify({ id: realId, version: "1.0.0", permissions: {} }),
        "utf8",
      );
      const entryText = "export default {};";
      writeFileSync(join(realDir, "nimbus.extension.json"), mfBytes);
      writeFileSync(join(realDir, "dist", "index.js"), entryText);
      const now = Date.now();
      insertExtensionRow(db, {
        id: realId,
        version: "1.0.0",
        install_path: realDir,
        manifest_hash: createHash("sha256").update(mfBytes).digest("hex"),
        entry_hash: createHash("sha256").update(entryText).digest("hex"),
        enabled: 1,
        installed_at: now,
        last_verified_at: now,
      });

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, extensionsDir);

      expect(existsSync(orphanDir)).toBe(false);
      expect(existsSync(realDir)).toBe(true);
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      db.close();
    }
  });

  test("keeps acme/ when acme/foo is installed and removes an unowned dir", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const strayDir = join(extensionsDir, "stray");
      mkdirSync(strayDir, { recursive: true });

      const realId = "acme/foo";
      const realDir = join(extensionsDir, "acme", "foo");
      mkdirSync(join(realDir, "dist"), { recursive: true });
      const mfBytes = Buffer.from(
        JSON.stringify({ id: realId, version: "1.0.0", permissions: {} }),
        "utf8",
      );
      const entryText = "export default {};";
      writeFileSync(join(realDir, "nimbus.extension.json"), mfBytes);
      writeFileSync(join(realDir, "dist", "index.js"), entryText);
      const now = Date.now();
      insertExtensionRow(db, {
        id: realId,
        version: "1.0.0",
        install_path: realDir,
        manifest_hash: createHash("sha256").update(mfBytes).digest("hex"),
        entry_hash: createHash("sha256").update(entryText).digest("hex"),
        enabled: 1,
        installed_at: now,
        last_verified_at: now,
      });

      await verifyExtensionsBestEffort(db, logger, undefined, undefined, extensionsDir);

      expect(existsSync(strayDir)).toBe(false);
      expect(existsSync(join(extensionsDir, "acme"))).toBe(true);
      expect(existsSync(realDir)).toBe(true);
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      db.close();
    }
  });
});

describe("verify-extensions — completeness guard (Task 13)", () => {
  test("hard-disables dependent when its dep is missing from the installed set", async () => {
    _resetMissingDependencyRegistry();
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idB = "com.example.B";
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, "com.shared.A", "^1.0.0", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      expect(missingDependencyRegistry.reasonFor(idB)?.reason).toBe("dependency_missing");
      expect(missingDependencyRegistry.reasonFor(idB)?.missingDepId).toBe("com.shared.A");
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
      db.close();
    }
  });

  test("hard-disables when installed dep version does not satisfy the declared range", async () => {
    _resetMissingDependencyRegistry();
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idA = "com.shared.A";
      const idB = "com.example.B";
      stageMinimalExtension(db, extensionsDir, idA, "0.9.0");
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, idA, "^1.0.0", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      const entry = missingDependencyRegistry.reasonFor(idB);
      expect(entry?.reason).toBe("dependency_unsatisfied");
      expect(entry?.observedVersion).toBe("0.9.0");
      expect(entry?.missingDepId).toBe(idA);
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
      db.close();
    }
  });

  test("cascade: A missing → B disabled → C (depends on B) also disabled", async () => {
    _resetMissingDependencyRegistry();
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idB = "com.example.B";
      const idC = "com.example.C";
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");
      stageMinimalExtension(db, extensionsDir, idC, "1.0.0");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, "com.shared.A", "^1.0.0", now],
      );
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idC, idB, "^1.0.0", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      expect(missingDependencyRegistry.reasonFor(idB)?.reason).toBe("dependency_missing");
      expect(missingDependencyRegistry.reasonFor(idB)?.missingDepId).toBe("com.shared.A");

      expect(missingDependencyRegistry.has(idC)).toBe(true);
      const cEntry = missingDependencyRegistry.reasonFor(idC);
      expect(cEntry?.reason).toBe("dependency_missing");
      expect(cEntry?.missingDepId).toBe(idB);
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
      db.close();
    }
  });

  test("malformed semver range is treated as unsatisfied and does not throw", async () => {
    _resetMissingDependencyRegistry();
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idA = "com.shared.A";
      const idB = "com.example.B";
      stageMinimalExtension(db, extensionsDir, idA, "1.0.0");
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, idA, "not-a-range", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      expect(missingDependencyRegistry.reasonFor(idB)?.reason).toBe("dependency_unsatisfied");
    } finally {
      dbRun(db, "DELETE FROM extension WHERE 1=1");
      dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// sweepOrphanActiveDirsBestEffort — extensionsRoot unreadable
// ---------------------------------------------------------------------------

describe("verifyExtensionsBestEffort — orphan sweep branch coverage", () => {
  test("extensionsRoot unreadable (is a file) → sweep returns empty, no crash", async () => {
    // Line 365 — catch in sweepOrphanActiveDirsBestEffort when readdirSync throws
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    // Create a valid extension so rows.length > 0 (to get past early-return)
    stageMinimalExtension(db, extensionsDir, "com.sweep.ok", "1.0.0");
    // Pass a FILE path as extensionsRoot so readdirSync throws ENOTDIR
    const fakeRoot = join(extensionsDir, "not-a-dir-file");
    writeFileSync(fakeRoot, "blocking", "utf8");
    try {
      // No crash — the readdirSync ENOTDIR is swallowed by the best-effort sweep's catch.
      await expect(
        verifyExtensionsBestEffort(db, logger, undefined, undefined, fakeRoot),
      ).resolves.toBeUndefined();
    } finally {
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });

  test("extensionsRoot contains a file entry (not a directory) — skipped by isDirectory() guard", async () => {
    // Line 368 — !entry.isDirectory() continue branch
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    stageMinimalExtension(db, extensionsDir, "com.sweep.real2", "1.0.0");
    // Add a plain file inside extensionsDir — should be skipped, not treated as orphan dir
    writeFileSync(join(extensionsDir, "plain-file.txt"), "data", "utf8");
    try {
      await verifyExtensionsBestEffort(db, logger, undefined, undefined, extensionsDir);
      // plain-file.txt must still exist (not removed)
      expect(existsSync(join(extensionsDir, "plain-file.txt"))).toBe(true);
    } finally {
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// completenessGuard — signatureDisabledRegistry / preT2DisabledRegistry isUsable checks
// ---------------------------------------------------------------------------

describe("verify-extensions — completenessGuard isUsable registry checks", () => {
  beforeEach(() => {
    _resetMissingDependencyRegistry();
    signatureDisabledRegistry.reset();
  });

  test("dep in signatureDisabledRegistry → dependent marked dependency_missing (lines 324)", async () => {
    // isUsable returns false when dep is in signatureDisabledRegistry
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idA = "com.sig-disabled.A";
      const idB = "com.sig-disabled.B";
      stageMinimalExtension(db, extensionsDir, idA, "1.0.0");
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");

      // Mark idA as signature-disabled (as if the sig pass already ran and failed for it)
      signatureDisabledRegistry.mark(idA, "signature_failed");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, idA, "^1.0.0", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      expect(missingDependencyRegistry.reasonFor(idB)?.reason).toBe("dependency_missing");
      expect(missingDependencyRegistry.reasonFor(idB)?.missingDepId).toBe(idA);
    } finally {
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// evaluateDependencyRow — observedVersion spread when dep version is defined
// ---------------------------------------------------------------------------

describe("verify-extensions — evaluateDependencyRow observedVersion branch", () => {
  test("dep is installed but version out-of-range → dependency_unsatisfied WITH observedVersion", async () => {
    // Line 311 — depVersion is defined → observedVersion included in the returned object
    // This is the same as the existing "does not satisfy range" test, but we verify observedVersion present
    _resetMissingDependencyRegistry();
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    try {
      const idA = "com.obs.A";
      const idB = "com.obs.B";
      stageMinimalExtension(db, extensionsDir, idA, "2.0.0");
      stageMinimalExtension(db, extensionsDir, idB, "1.0.0");

      const now = Date.now();
      dbRun(
        db,
        `INSERT INTO extension_dependency (extension_id, depends_on_id, range, created_at)
         VALUES (?, ?, ?, ?)`,
        [idB, idA, "^1.0.0", now],
      );

      await verifyExtensionsBestEffort(db, logger);

      expect(missingDependencyRegistry.has(idB)).toBe(true);
      const entry = missingDependencyRegistry.reasonFor(idB);
      expect(entry?.reason).toBe("dependency_unsatisfied");
      expect(entry?.observedVersion).toBe("2.0.0");
      expect(entry?.missingDepId).toBe(idA);
    } finally {
      try {
        dbRun(db, "DELETE FROM extension WHERE 1=1");
        dbRun(db, "DELETE FROM extension_dependency WHERE 1=1");
        db.close();
      } catch {
        /* best-effort */
      }
    }
  });
});
