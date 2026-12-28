import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { publisherKeyFingerprint, signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { MockVault } from "../vault/mock.ts";
import {
  type ExtensionInstallApprovalRequest,
  installExtensionFromLocalDirectory,
} from "./install-from-local.ts";
import { resolveSystemTarCommand } from "./package-extract.ts";
import { readPublisherKey } from "./publisher-keys.ts";
import {
  createExtensionInstallFixture,
  getAuditRows,
  writeSignedSource,
} from "./testing/install-from-local.test-helpers.ts";
import { recordTrustStatements } from "./trust/trust-store.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

describe("installExtensionFromLocalDirectory — explicit publisherKey (registry installs)", () => {
  test("install-from-local with publisherKey and no fetcher verifies and installs", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-explicit-key-",
      "src",
    );
    const vault = new MockVault();
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "test-ext-explicit", privkey, pubkey });
    const result = await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault,
      publisherKey: pubkey,
    });
    expect(result.id).toBe("test-ext-explicit");
    expect(getAuditRows(db, "extension.signature_verified")).toHaveLength(1);
    expect(await readPublisherKey(vault, "test-pub")).toBeDefined();
  });

  test("an explicit key that is not the manifest's declared key is refused", async () => {
    const { extensionsDir, src, db } = createExtensionInstallFixture(
      "nimbus-install-explicit-key-bad-",
      "src",
    );
    const signer = generateEd25519Keypair();
    await writeSignedSource({
      sourceDir: src,
      id: "test-ext-explicit-bad",
      privkey: signer.privkey,
      pubkey: signer.pubkey,
    });
    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault: new MockVault(),
        publisherKey: generateEd25519Keypair().pubkey,
      }),
    ).rejects.toThrow("differs from the key supplied");
    expect(listExtensions(db)).toHaveLength(0);
  });
});

describe("installExtensionFromLocalDirectory — revoked or taken-down code (I48)", () => {
  async function revokedSource(prefix: string) {
    const fx = createExtensionInstallFixture(prefix, "src");
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: fx.src, id: "revoked.ext", privkey, pubkey });
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 50);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const s = await signTrustStatement(
      {
        kind: "key.revoke",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        publisherId: "test-pub",
        keyFingerprint: publisherKeyFingerprint(encodeBase64(pubkey)),
        reason: "leaked",
      },
      seed,
    );
    recordTrustStatements(fx.db, [s], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    return { ...fx, pubkey };
  }

  test("a directory signed by a revoked key is refused before the owner is asked", async () => {
    const { extensionsDir, src, db, pubkey } = await revokedSource("nimbus-install-revoked-");
    let asked = 0;
    await expect(
      installExtensionFromLocalDirectory({
        db,
        extensionsDir,
        sourcePath: src,
        vault: new MockVault(),
        publisherKey: pubkey,
        approve: async () => {
          asked++;
          return true;
        },
      }),
    ).rejects.toThrow("ERR_EXTENSION_KEY_REVOKED");
    expect(asked).toBe(0);
    expect(listExtensions(db)).toEqual([]);
  });

  test("an archive of it is refused the same way (the archive path re-enters the directory install)", async () => {
    const { extensionsDir, src, db, pubkey } = await revokedSource("nimbus-install-revoked-tgz-");
    const archive = join(tmpdir(), `nimbus-revoked-${process.pid}-${Date.now()}.tgz`);
    try {
      const pack = spawnSync(
        resolveSystemTarCommand(),
        ["-czf", archive, "-C", dirname(src), basename(src)],
        { windowsHide: true },
      );
      expect(pack.status).toBe(0);
      await expect(
        installExtensionFromLocalDirectory({
          db,
          extensionsDir,
          sourcePath: archive,
          vault: new MockVault(),
          publisherKey: pubkey,
        }),
      ).rejects.toThrow("ERR_EXTENSION_KEY_REVOKED");
      expect(listExtensions(db)).toEqual([]);
    } finally {
      rmSync(archive, { force: true });
    }
  });
});

describe("the install prompt states whether the publisher is verified (R6, trust layer PR 3c)", () => {
  async function vouchFor(db: Database, publisherKey: Uint8Array): Promise<void> {
    const { signTrustStatement } = await import("@nimbus-dev/registry-format");
    const nacl = (await import("tweetnacl")).default;
    const { replaceCurrentVerifications } = await import("./trust/trust-store.ts");
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 70);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const vouch = await signTrustStatement(
      {
        kind: "publisher.verified",
        issuedAt: "2026-10-27T12:00:00Z",
        signerKey: nimbusKey,
        publisherId: "test-pub",
        keys: [encodeBase64(publisherKey)],
        github: "test-dev",
        verifiedAt: "2026-10-20T00:00:00Z",
      },
      seed,
    );
    replaceCurrentVerifications(db, [vouch], nimbusKey, 1);
  }

  // `registry: false` is a local-path install: never a badge (R6 as amended 2026-10-27).
  async function askedFor(
    prefix: string,
    opts: { vouch: boolean; forge?: boolean; registry?: boolean },
  ) {
    const { extensionsDir, src, db } = createExtensionInstallFixture(prefix, "src");
    const { privkey, pubkey } = generateEd25519Keypair();
    await writeSignedSource({ sourceDir: src, id: "test-ext-badge", privkey, pubkey });
    if (opts.forge === true) {
      const path = join(src, "nimbus.extension.json");
      const m = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      m["signature"] = `${"A".repeat(86)}==`;
      writeFileSync(path, JSON.stringify(m));
    }
    if (opts.vouch) await vouchFor(db, pubkey);
    const asked: ExtensionInstallApprovalRequest[] = [];
    await installExtensionFromLocalDirectory({
      db,
      extensionsDir,
      sourcePath: src,
      vault: new MockVault(),
      publisherKey: pubkey,
      ...(opts.registry !== false && { sourceRegistry: "main", rootFingerprint: "c".repeat(32) }),
      approve: async (r) => {
        asked.push(r);
        return false;
      },
    }).catch(() => {});
    return asked[0];
  }

  test("a LOCAL-path install never carries the badge, even for a vouched key whose signature verifies", async () => {
    const r = await askedFor("nimbus-install-local-nobadge-", { vouch: true, registry: false });
    expect(r?.verifiedPublisher).toBeNull();
    expect(r?.publisherBadge).toBe("Unverified publisher");
  });

  test("a signature that verifies with a vouched key gets the badge in the prompt", async () => {
    const r = await askedFor("nimbus-install-badge-", { vouch: true });
    expect(r?.verifiedPublisher).toEqual({
      github: "test-dev",
      verifiedAt: "2026-10-20T00:00:00Z",
    });
    expect(r?.publisherBadge).toBe("Verified publisher: @test-dev (verified 2026-10-20)");
  });

  test("an unvouched key is an unverified publisher", async () => {
    const r = await askedFor("nimbus-install-nobadge-", { vouch: false });
    expect(r?.verifiedPublisher).toBeNull();
    expect(r?.publisherBadge).toBe("Unverified publisher");
  });

  test("a manifest CLAIMING a vouched key with a forged signature gets no badge", async () => {
    const r = await askedFor("nimbus-install-forged-", { vouch: true, forge: true });
    expect(r?.verifiedPublisher ?? null).toBeNull();
    expect(r?.publisherBadge ?? "Unverified publisher").toBe("Unverified publisher");
  });

  test("the CLI's consent text (formatConsentPrompt Details) carries the badge, unredacted", async () => {
    const { formatConsentPrompt } = await import("../engine/executor.ts");
    const r = await askedFor("nimbus-install-badge-text-", { vouch: true });
    const text = formatConsentPrompt({ type: "extension.install", payload: { ...r } });
    expect(text).toContain("Verified publisher: @test-dev (verified 2026-10-20)");
    expect(text).toContain("  verifiedPublisher:\n    github: test-dev");
  });
});

describe("installExtensionFromLocalDirectory — connector requirements in the approval", () => {
  function requiringSource(prefix: string): { extensionsDir: string; src: string; db: Database } {
    const f = createExtensionInstallFixture(prefix, "src");
    writeFileSync(
      join(f.src, "nimbus.extension.json"),
      JSON.stringify({
        id: "test.ext.needs",
        version: "1.0.0",
        entry: "dist/index.js",
        requires: { connectors: ["github", "not-a-connector"] },
      }),
      "utf8",
    );
    writeFileSync(join(f.src, "dist", "index.js"), "export {};\n", "utf8");
    return f;
  }

  test("a single-package install is asked over its Needs block alone, before anything is copied", async () => {
    const f = requiringSource("nimbus-install-needs-");
    try {
      const asked: ExtensionInstallApprovalRequest[] = [];
      let installedAtApproval: number | undefined;
      await installExtensionFromLocalDirectory({
        db: f.db,
        extensionsDir: f.extensionsDir,
        sourcePath: f.src,
        vault: new MockVault(),
        approve: async (r) => {
          asked.push(r);
          installedAtApproval = listExtensions(f.db).length;
          return true;
        },
      });
      expect(installedAtApproval).toBe(0);
      expect(asked[0]?.plan).toBeUndefined();
      expect(asked[0]?.planText).toBe(
        [
          "Needs:",
          "  github: not connected — run: nimbus connector auth github --token <token>",
          "  not-a-connector: not a connector this Nimbus knows",
        ].join("\n"),
      );
      expect(asked[0]?.connectorRequirements?.map((r) => [r.connector, r.state])).toEqual([
        ["github", "not_connected"],
        ["not-a-connector", "unknown_connector"],
      ]);
    } finally {
      f.db.close();
      rmDirWithRetry(dirname(f.src));
    }
  });

  test("without a Vault nothing is computed and the request is as before", async () => {
    const f = requiringSource("nimbus-install-needs-novault-");
    try {
      const asked: ExtensionInstallApprovalRequest[] = [];
      await installExtensionFromLocalDirectory({
        db: f.db,
        extensionsDir: f.extensionsDir,
        sourcePath: f.src,
        approve: async (r) => {
          asked.push(r);
          return true;
        },
      });
      expect(asked[0]?.planText).toBeUndefined();
      expect(asked[0]?.connectorRequirements).toBeUndefined();
    } finally {
      f.db.close();
      rmDirWithRetry(dirname(f.src));
    }
  });

  test("an install requiring nothing carries an empty list and no prompt body", async () => {
    const f = createExtensionInstallFixture("nimbus-install-needs-none-", "src");
    writeFileSync(
      join(f.src, "nimbus.extension.json"),
      JSON.stringify({ id: "test.ext.plain", version: "1.0.0", entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(f.src, "dist", "index.js"), "export {};\n", "utf8");
    try {
      const asked: ExtensionInstallApprovalRequest[] = [];
      await installExtensionFromLocalDirectory({
        db: f.db,
        extensionsDir: f.extensionsDir,
        sourcePath: f.src,
        vault: new MockVault(),
        approve: async (r) => {
          asked.push(r);
          return true;
        },
      });
      expect(asked[0]?.planText).toBeUndefined();
      expect(asked[0]?.connectorRequirements).toEqual([]);
    } finally {
      f.db.close();
      rmDirWithRetry(dirname(f.src));
    }
  });
});
