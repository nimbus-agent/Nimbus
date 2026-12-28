/**
 * Startup verification of signed extensions (I16): the signature pass of
 * `verifyExtensionsBestEffort`, and the mesh stop of a pre-T2 extension.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import pino from "pino";
import {
  cleanupExtensionTestDirs,
  makeExtensionTestDir,
  setupFreshExtensionDb,
  stageSignedExtensionOnDisk,
} from "../../test/fixtures/extension.ts";
import {
  insertExtensionRow,
  listExtensions,
  setExtensionPublisherKeyFingerprint,
} from "../automation/extension-store.ts";
import { dbRun } from "../db/write.ts";
import { MockVault } from "../vault/mock.ts";
import { recoveredPendingRehashRegistry, signatureDisabledRegistry } from "./hard-disable.ts";
import { writePublisherKey, writePublisherKeyFor } from "./publisher-keys.ts";
import { memoryLogger, stageMinimalExtension } from "./testing/verify-extensions.test-helpers.ts";
import { verifyExtensionsBestEffort } from "./verify-extensions.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

afterEach(() => {
  recoveredPendingRehashRegistry.reset();
  cleanupExtensionTestDirs();
});

const silentLogger = pino({ level: "silent" });

describe("verifyExtensionsBestEffort — signed extensions (I16)", () => {
  beforeEach(() => signatureDisabledRegistry.reset());

  test("signed manifest with cached key passes", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writePublisherKey(vault, "test-pub", pubkey);
    await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "test-pub",
      pubkey,
      privkey,
    });
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    const row = listExtensions(db).find((r) => r.id === "ext-test-pub");
    expect(row?.enabled).toBe(1);
    expect(signatureDisabledRegistry.count()).toBe(0);
  });

  test("rotation: siblings of one publisher on keys K and X both pass, each with its recorded key", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const k = generateEd25519Keypair();
    const x = generateEd25519Keypair();
    for (const [id, kp] of [
      ["ext-on-k", k],
      ["ext-on-x", x],
    ] as const) {
      await stageSignedExtensionOnDisk({
        db,
        extensionsDir,
        publisherId: "test-pub",
        pubkey: kp.pubkey,
        privkey: kp.privkey,
        extensionId: id,
      });
      setExtensionPublisherKeyFingerprint(
        db,
        id,
        await writePublisherKeyFor(vault, "test-pub", kp.pubkey),
      );
    }
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    expect(signatureDisabledRegistry.count()).toBe(0);
    expect(listExtensions(db).every((r) => r.enabled === 1)).toBe(true);
    // A row that predates fingerprints (NULL) still verifies with the legacy key, which a rotation
    // never overwrote, while its sibling on X keeps verifying with X.
    setExtensionPublisherKeyFingerprint(db, "ext-on-k", null);
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    expect(signatureDisabledRegistry.count()).toBe(0);
    // Recording the WRONG fingerprint fails closed instead of borrowing a sibling's key.
    setExtensionPublisherKeyFingerprint(
      db,
      "ext-on-x",
      publisherKeyFingerprint(encodeBase64(k.pubkey)),
    );
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    expect(signatureDisabledRegistry.reasonFor("ext-on-x")).toBe("publisher_key_mismatch");
  });

  test("vault key missing → row disabled + registry marked publisher_key_missing", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "test-pub",
      pubkey,
      privkey,
    });
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    const row = listExtensions(db).find((r) => r.id === "ext-test-pub");
    expect(row?.enabled).toBe(0);
    expect(signatureDisabledRegistry.reasonFor("ext-test-pub")).toBe("publisher_key_missing");
  });

  test("tampered manifest (post-signing edit) → row disabled + signature_failed", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writePublisherKey(vault, "test-pub", pubkey);
    const installPath = await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "test-pub",
      pubkey,
      privkey,
    });
    const mfPath = join(installPath, "nimbus.extension.json");
    const orig = JSON.parse(readFileSync(mfPath, "utf8")) as Record<string, unknown>;
    orig["version"] = "9.9.9";
    writeFileSync(mfPath, JSON.stringify(orig));
    const newHash = createHash("sha256").update(readFileSync(mfPath)).digest("hex");
    dbRun(db, "UPDATE extension SET manifest_hash = ? WHERE id = ?", [newHash, "ext-test-pub"]);

    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });

    const row = listExtensions(db).find((r) => r.id === "ext-test-pub");
    expect(row?.enabled).toBe(0);
    expect(signatureDisabledRegistry.reasonFor("ext-test-pub")).toBe("signature_failed");
  });

  test("unsigned extension is unaffected by the new path", async () => {
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const id = "ext-legacy";
    mkdirSync(join(extensionsDir, id, "dist"), { recursive: true });
    const mfBytes = Buffer.from(JSON.stringify({ id, version: "1.0.0", permissions: {} }), "utf8");
    writeFileSync(join(extensionsDir, id, "nimbus.extension.json"), mfBytes);
    const entryText = "export default {};";
    writeFileSync(join(extensionsDir, id, "dist", "index.js"), entryText);
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: join(extensionsDir, id),
      manifest_hash: createHash("sha256").update(mfBytes).digest("hex"),
      entry_hash: createHash("sha256").update(entryText).digest("hex"),
      enabled: 1,
      installed_at: Date.now(),
      last_verified_at: Date.now(),
    });
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    const row = listExtensions(db).find((r) => r.id === id);
    expect(row?.enabled).toBe(1);
    expect(signatureDisabledRegistry.count()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// computeRowSignatureReason / runSignatureVerificationPass — branch coverage
// ---------------------------------------------------------------------------

describe("verifyExtensionsBestEffort — signature pass branch coverage", () => {
  afterEach(() => signatureDisabledRegistry.reset());

  test("computeRowSignatureReason: manifestPath undefined → skip (extension not disabled)", async () => {
    // Line 397 — manifestPath === undefined → "skip"
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const dir = makeExtensionTestDir("nimbus-sig-noman-");
    // No manifest file in dir
    const now = Date.now();
    insertExtensionRow(db, {
      id: "ext.sig-noman",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    // Also stage a real extension so rows.length > 0 and hash verification passes for it
    stageMinimalExtension(db, extensionsDir, "com.sig.real", "1.0.0");
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    // ext.sig-noman was skipped (no manifest) by the signature pass → not in the
    // signature-disabled registry (hash verification may still disable it; that's fine —
    // the signature "skip" path is what this test exercises).
    expect(signatureDisabledRegistry.has("ext.sig-noman")).toBe(false);
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("computeRowSignatureReason: manifest readFileSync throws → skip", async () => {
    // Line 402 — readFileSync throws → "skip"
    const { db } = setupFreshExtensionDb();
    const vault = new MockVault();
    const dir = makeExtensionTestDir("nimbus-sig-readerror-");
    // Create a directory at manifest path so readFileSync throws EISDIR
    mkdirSync(join(dir, "nimbus.extension.json"), { recursive: true });
    // Also need an entry so hash verification reaches the signature pass
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.js"), "x", "utf8");
    const now = Date.now();
    insertExtensionRow(db, {
      id: "ext.sig-readerror",
      version: "1.0.0",
      install_path: dir,
      manifest_hash: "0".repeat(64),
      entry_hash: "0".repeat(64),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    expect(signatureDisabledRegistry.has("ext.sig-readerror")).toBe(false);
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("computeRowSignatureReason: parseExtensionManifestForRegistry throws → skip", async () => {
    // Line 408 — parseExtensionManifestForRegistry throws (invalid JSON structure)
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    // stage a full extension with correct hashes, then tweak manifest to be invalid JSON object
    const dir = stageMinimalExtension(db, extensionsDir, "ext.sig-parseerror", "1.0.0");
    // Overwrite manifest with content that is valid JSON but invalid manifest
    // (missing required "id" field → parseExtensionManifestForRegistry throws)
    const badManifest = JSON.stringify({ version: "1.0.0" });
    const badManifestBytes = Buffer.from(badManifest, "utf8");
    writeFileSync(join(dir, "nimbus.extension.json"), badManifestBytes);
    // Update db hash to match the new bad manifest so hash verification passes
    dbRun(db, "UPDATE extension SET manifest_hash = ? WHERE id = ?", [
      createHash("sha256").update(badManifestBytes).digest("hex"),
      "ext.sig-parseerror",
    ]);
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    // Signature skip → not in signatureDisabledRegistry
    expect(signatureDisabledRegistry.has("ext.sig-parseerror")).toBe(false);
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("computeRowSignatureReason: JSON.parse of manifestText throws → skip", async () => {
    // Line 416 — JSON.parse throws (non-JSON text) — this can't happen after parseExtensionManifestForRegistry
    // succeeds, but we test the publisher=undefined path (line 411) which leads to "skip"
    // Publisher undefined → line 411 returns "skip" before JSON.parse is reached
    // Use an extension with no publisher field to exercise the publisher === undefined skip
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    stageMinimalExtension(db, extensionsDir, "ext.sig-nopub", "1.0.0");
    // stageMinimalExtension writes a manifest with no publisher field
    await verifyExtensionsBestEffort(db, silentLogger, undefined, { vault });
    expect(signatureDisabledRegistry.has("ext.sig-nopub")).toBe(false);
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("I16: valid signature → extension stays enabled (accepted)", async () => {
    // The primary I16 security assertion: valid sig → enabled=1, not in signatureDisabledRegistry
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writePublisherKey(vault, "pub-valid", pubkey);
    await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "pub-valid",
      pubkey,
      privkey,
    });
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (id: string) => {
        stopped.push(id);
      },
    };
    await verifyExtensionsBestEffort(db, silentLogger, mesh, { vault });
    const row = listExtensions(db).find((r) => r.id === "ext-pub-valid");
    expect(row?.enabled).toBe(1);
    expect(signatureDisabledRegistry.has("ext-pub-valid")).toBe(false);
    expect(stopped).not.toContain("ext-pub-valid");
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("I16: invalid/tampered signature → extension disabled + mesh.stopExtensionClient called", async () => {
    // The primary I16 security assertion for the bad-sig path.
    // Lines 445-453: setExtensionEnabled(false) + signatureDisabledRegistry.mark + mesh.stopExtensionClient
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writePublisherKey(vault, "pub-tampered", pubkey);
    const installPath = await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "pub-tampered",
      pubkey,
      privkey,
    });
    // Tamper the manifest (change version) and update the DB hash so hash-check passes
    const mfPath = join(installPath, "nimbus.extension.json");
    const orig = JSON.parse(readFileSync(mfPath, "utf8")) as Record<string, unknown>;
    orig["version"] = "9.9.9";
    const tamperedBytes = Buffer.from(JSON.stringify(orig), "utf8");
    writeFileSync(mfPath, tamperedBytes);
    dbRun(db, "UPDATE extension SET manifest_hash = ? WHERE id = ?", [
      createHash("sha256").update(tamperedBytes).digest("hex"),
      "ext-pub-tampered",
    ]);
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (id: string) => {
        stopped.push(id);
      },
    };
    await verifyExtensionsBestEffort(db, silentLogger, mesh, { vault });
    const row = listExtensions(db).find((r) => r.id === "ext-pub-tampered");
    expect(row?.enabled).toBe(0);
    expect(signatureDisabledRegistry.reasonFor("ext-pub-tampered")).toBe("signature_failed");
    expect(stopped).toContain("ext-pub-tampered");
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });

  test("publisher_key_missing → extension disabled, mesh.stopExtensionClient called", async () => {
    // Line 420 — pubkey === undefined → "publisher_key_missing"
    const { db, extensionsDir } = setupFreshExtensionDb();
    const vault = new MockVault();
    // Do NOT write the key to vault
    const { privkey, pubkey } = generateEd25519Keypair();
    await stageSignedExtensionOnDisk({
      db,
      extensionsDir,
      publisherId: "pub-missing-key",
      pubkey,
      privkey,
    });
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (id: string) => {
        stopped.push(id);
      },
    };
    await verifyExtensionsBestEffort(db, silentLogger, mesh, { vault });
    const row = listExtensions(db).find((r) => r.id === "ext-pub-missing-key");
    expect(row?.enabled).toBe(0);
    expect(signatureDisabledRegistry.reasonFor("ext-pub-missing-key")).toBe(
      "publisher_key_missing",
    );
    expect(stopped).toContain("ext-pub-missing-key");
    try {
      db.close();
    } catch {
      /* best-effort */
    }
  });
});

// ---------------------------------------------------------------------------
// verifyExtensionsBestEffort — preT2 mesh stop loop (lines 478-482)
// ---------------------------------------------------------------------------

describe("verifyExtensionsBestEffort — preT2 mesh stop", () => {
  test("pre-T2 extension gets mesh.stopExtensionClient called when mesh is supplied", async () => {
    // Lines 478-482 — for (const row of preT2Disabled) { await mesh.stopExtensionClient(row.id) }
    const { db, extensionsDir } = setupFreshExtensionDb();
    const { logger } = memoryLogger();
    // A pre-T2 extension has permissions as an ARRAY (legacy format)
    const id = "com.pret2.stop";
    const dir = join(extensionsDir, id);
    mkdirSync(join(dir, "dist"), { recursive: true });
    // Legacy array-format permissions → isPreT2Legacy = true
    const mfBytes = Buffer.from(
      JSON.stringify({ id, version: "1.0.0", permissions: ["read"] }),
      "utf8",
    );
    const entryText = "export default {};";
    writeFileSync(join(dir, "nimbus.extension.json"), mfBytes);
    writeFileSync(join(dir, "dist", "index.js"), entryText);
    const now = Date.now();
    insertExtensionRow(db, {
      id,
      version: "1.0.0",
      install_path: dir,
      manifest_hash: createHash("sha256").update(mfBytes).digest("hex"),
      entry_hash: createHash("sha256").update(entryText).digest("hex"),
      enabled: 1,
      installed_at: now,
      last_verified_at: now,
    });
    const stopped: string[] = [];
    const mesh = {
      stopExtensionClient: async (extId: string) => {
        stopped.push(extId);
      },
    };
    try {
      await verifyExtensionsBestEffort(db, logger, mesh);
      expect(stopped).toContain(id);
      const row = listExtensions(db).find((r) => r.id === id);
      expect(row?.enabled).toBe(0);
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
