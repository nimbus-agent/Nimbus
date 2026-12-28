import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { listExtensions } from "../automation/extension-store.ts";
import { MockVault } from "../vault/mock.ts";
import { installExtensionFromLocalDirectory } from "./install-from-local.ts";
import { PublisherKeyRequired, readPublisherKey, writePublisherKey } from "./publisher-keys.ts";
import {
  createExtensionInstallFixture,
  getAuditRows,
  writeSignedSource,
} from "./testing/install-from-local.test-helpers.ts";
import {
  encodeBase64,
  generateEd25519Keypair,
  PublisherKeyMismatch,
  SignatureInvalid,
} from "./verify-signature.ts";

describe("installExtensionFromLocalDirectory — signed extensions (I16)", () => {
  test("rejects when publisher.key in manifest disagrees with --publisher-key file", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-sig-mismatch-",
      "src",
    );
    const vault = new MockVault();
    const signer = generateEd25519Keypair();
    const otherKey = generateEd25519Keypair().pubkey;
    await writeSignedSource({
      sourceDir: src,
      id: "test-ext-mismatch",
      privkey: signer.privkey,
      pubkey: signer.pubkey,
    });
    const keyDir = mkdtempSync(join(tmpdir(), "nimbus-pub-"));
    const keyFile = join(keyDir, "pub.key");
    writeFileSync(keyFile, `${encodeBase64(otherKey)}\n`);
    try {
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: src,
          vault,
          publisherKeyPath: keyFile,
        }),
      ).rejects.toThrow(PublisherKeyMismatch);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  });

  test("installs successfully when --publisher-key matches manifest publisher.key", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-sig-ok-",
      "src",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "test-ext-ok", privkey, pubkey });
    const keyDir = mkdtempSync(join(tmpdir(), "nimbus-pub-"));
    const keyFile = join(keyDir, "pub.key");
    writeFileSync(keyFile, `${encodeBase64(pubkey)}\n`);
    try {
      const result = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault,
        publisherKeyPath: keyFile,
      });
      expect(result.id).toBe("test-ext-ok");
      expect(await readPublisherKey(vault, "test-pub")).toEqual(pubkey);
      // The row records which key verified it (V76), for the trust layer's revocation checks.
      expect(
        listExtensions(db).find((r) => r.id === "test-ext-ok")?.publisher_key_fingerprint,
      ).toBe(publisherKeyFingerprint(encodeBase64(pubkey)));
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  });

  test("a missing publisher key is reported before the owner is asked", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-sig-ask-",
      "src",
    );
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "test-ext-ask", privkey, pubkey });
    let asked = 0;
    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault: new MockVault(),
        approve: async () => {
          asked += 1;
          return true;
        },
      }),
    ).rejects.toThrow(PublisherKeyRequired);
    expect(asked).toBe(0);
  });

  test("a folder is installed without its own node_modules and .git", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture("nimbus-install-trim-", "src");
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "test-ext-trim", privkey, pubkey });
    for (const dir of ["node_modules/dep", ".git", "dist/node_modules"]) {
      mkdirSync(join(src, dir), { recursive: true });
      writeFileSync(join(src, dir, "file.js"), "x");
    }
    const vault = new MockVault();
    await writePublisherKey(vault, "test-pub", pubkey);
    const result = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault,
    });
    if (!("installPath" in result)) throw new Error("expected a fresh install");
    expect(existsSync(join(result.installPath, "node_modules"))).toBe(false);
    expect(existsSync(join(result.installPath, ".git"))).toBe(false);
    expect(existsSync(join(result.installPath, "dist", "node_modules", "file.js"))).toBe(true);
  });

  test("refuses install when manifest tampered after signing", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-sig-tampered-",
      "src",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({
      sourceDir: src,
      id: "test-ext-tampered",
      privkey,
      pubkey,
    });
    const mfPath = join(src, "nimbus.extension.json");
    const parsed = JSON.parse(readFileSync(mfPath, "utf8")) as Record<string, unknown>;
    parsed["version"] = "9.9.9";
    writeFileSync(mfPath, JSON.stringify(parsed));
    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault,
        publisherKey: pubkey,
      }),
    ).rejects.toThrow(SignatureInvalid);
  });

  test("unsigned manifest installs without writing publisher_key vault entry", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-unsigned-",
      "src",
    );
    const vault = new MockVault();
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({ id: "test-ext-unsigned", version: "1.0.0", permissions: {} }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export default {};");
    const result = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault,
    });
    expect(result.id).toBe("test-ext-unsigned");
    expect(await readPublisherKey(vault, "test-pub")).toBeUndefined();
    expect(
      listExtensions(db).find((r) => r.id === "test-ext-unsigned")?.publisher_key_fingerprint,
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// I16: explicit audit assertions — signature_verified and signature_failed
// ---------------------------------------------------------------------------
describe("verifyAndRecordSignature — I16 audit assertions (Tier C-3)", () => {
  test("valid signature records extension.signature_verified audit row and inserts extension row", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-audit-verified-",
      "src-v",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "audit.verified.ext", privkey, pubkey });
    const keyDir = mkdtempSync(join(tmpdir(), "nimbus-audit-key-"));
    const keyFile = join(keyDir, "pub.key");
    writeFileSync(keyFile, `${encodeBase64(pubkey)}\n`);
    try {
      const result = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault,
        publisherKeyPath: keyFile,
      });
      // I16: row must be inserted
      expect(result.id).toBe("audit.verified.ext");
      const rows = listExtensions(db);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).toBe("audit.verified.ext");

      // I16: extension.signature_verified audit must be present
      const verifiedRows = getAuditRows(db, "extension.signature_verified");
      expect(verifiedRows).toHaveLength(1);
      const parsed = JSON.parse(verifiedRows[0]?.action_json ?? "{}") as Record<string, unknown>;
      expect(parsed["id"]).toBe("audit.verified.ext");
      expect(parsed["publisher_id"]).toBe("test-pub");

      // I16: extension.signature_failed must NOT be present
      const failedRows = getAuditRows(db, "extension.signature_failed");
      expect(failedRows).toHaveLength(0);
    } finally {
      try {
        rmSync(keyDir, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });

  test("invalid signature records extension.signature_failed audit row and does NOT insert extension row", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-audit-failed-",
      "src-f",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "audit.failed.ext", privkey, pubkey });

    // tamper the manifest after signing so signature is invalid
    const mfPath = join(src, "nimbus.extension.json");
    const parsed = JSON.parse(readFileSync(mfPath, "utf8")) as Record<string, unknown>;
    parsed["version"] = "9.9.9";
    writeFileSync(mfPath, JSON.stringify(parsed));

    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault,
        publisherKey: pubkey,
      }),
    ).rejects.toThrow();

    // I16: NO extension row inserted
    expect(listExtensions(db)).toHaveLength(0);

    // I16: extension.signature_failed must be present with error info
    const failedRows = getAuditRows(db, "extension.signature_failed");
    expect(failedRows).toHaveLength(1);
    const failedParsed = JSON.parse(failedRows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(failedParsed["id"]).toBe("audit.failed.ext");
    expect(failedParsed["publisher_id"]).toBe("test-pub");
    expect(typeof failedParsed["error"]).toBe("string");
    expect(typeof failedParsed["message"]).toBe("string");

    // I16: extension.signature_verified must NOT be present
    expect(getAuditRows(db, "extension.signature_verified")).toHaveLength(0);
  });

  test("publisher present but no vault throws 'signed-extension install requires the vault'", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture("nimbus-no-vault-", "src-nv");
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "no.vault.ext", privkey, pubkey });

    // No vault passed — should throw
    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
      }),
    ).rejects.toThrow(/signed-extension install requires the vault/i);

    // No row inserted
    expect(listExtensions(db)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// verifyAndRecordSignature — a signed local install never fetches a key (spec § 8.9)
// ---------------------------------------------------------------------------
describe("verifyAndRecordSignature — signed local install key resolution (spec § 8.9)", () => {
  test("signed manifest with NO vault fails closed", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-signed-nowiring-",
      "src-nw",
    );
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "signed.nowiring.ext", privkey, pubkey });

    await expect(
      installExtensionFromLocalDirectory({ db, extensionsDir, sourcePath: src }),
    ).rejects.toThrow(/requires the vault/i);
    expect(listExtensions(db)).toHaveLength(0);
  });

  test("a signed local install with no --publisher-key and no Vault key names --publisher-key", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-signed-vaultonly-",
      "src-vo",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "signed.vaultonly.ext", privkey, pubkey });

    const err = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublisherKeyRequired);
    expect((err as Error).message).toContain("--publisher-key");
    expect((err as Error).message).not.toMatch(/fetcher/i);
    expect(listExtensions(db)).toHaveLength(0);
  });

  test("a signed local install uses the key the Vault already caches for that publisher", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-signed-cached-",
      "src-cached",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "signed.cached.ext", privkey, pubkey });
    await writePublisherKey(vault, "test-pub", pubkey);

    const result = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault,
    });
    expect(result.id).toBe("signed.cached.ext");
  });
});

// ---------------------------------------------------------------------------
// A signed local install with --publisher-key makes no request at all, so it works under
// `[llm] enforce_air_gap` exactly as without it (the air-gap switch gates registry fetches only).
// ---------------------------------------------------------------------------
describe("verifyAndRecordSignature — --publisher-key needs no network (Tier C-23)", () => {
  test("a signed local install with --publisher-key succeeds with nothing fetched", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-airgap-default-",
      "src-agd",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "airgap.default.ext", privkey, pubkey });

    const keyDir = mkdtempSync(join(tmpdir(), "nimbus-airgap-default-key-"));
    const keyFile = join(keyDir, "pub.key");
    writeFileSync(keyFile, `${encodeBase64(pubkey)}\n`);
    try {
      const result = await installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault,
        publisherKeyPath: keyFile,
      });
      expect(result.id).toBe("airgap.default.ext");
      const verifiedRows = getAuditRows(db, "extension.signature_verified");
      expect(verifiedRows).toHaveLength(1);
    } finally {
      try {
        rmSync(keyDir, { recursive: true, force: true });
      } catch {
        /* Windows EBUSY */
      }
    }
  });
});
