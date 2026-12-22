import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  publisherKeyFingerprint,
  signTrustStatement,
  trustStatementId,
} from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import {
  installStarterPackFixture,
  PACK_FIXTURE,
} from "../../test/helpers/starter-pack-fixture.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { MockVault } from "../vault/mock.ts";
import { serializeRunGrants } from "./extension-run-grants.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import {
  deps,
  expectCode,
  type Fixture,
  setupVerifiedExtensionTests,
} from "./testing/verified-extension.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";
import { recordTrustStatements, type StatementSource } from "./trust/trust-store.ts";
import {
  readVerifiedExtensionForEval,
  readVerifiedExtensionForSpawn,
} from "./verified-extension.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

const { cleanups, setup } = setupVerifiedExtensionTests();

describe("readVerifiedExtensionForSpawn — trust blocks (I48)", () => {
  const NIMBUS_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 11);
  const NIMBUS_KEY = encodeBase64(nacl.sign.keyPair.fromSeed(NIMBUS_SEED).publicKey);
  const FEED: StatementSource = { kind: "feed", nimbusRootKey: NIMBUS_KEY };

  function installedPublisherKey(f: Fixture): string {
    const m = JSON.parse(readFileSync(join(f.installPath, "nimbus.extension.json"), "utf8")) as {
      publisher: { key: string };
    };
    return m.publisher.key;
  }

  async function block(
    f: Fixture,
    kind: "key.revoke" | "extension.takedown",
    reason = "bad",
  ): Promise<string> {
    const s =
      kind === "key.revoke"
        ? await signTrustStatement(
            {
              kind,
              issuedAt: "2026-10-26T12:00:00Z",
              signerKey: NIMBUS_KEY,
              publisherId: "test-pub",
              keyFingerprint: publisherKeyFingerprint(installedPublisherKey(f)),
              reason,
            },
            NIMBUS_SEED,
          )
        : await signTrustStatement(
            {
              kind,
              issuedAt: "2026-10-26T12:00:00Z",
              signerKey: NIMBUS_KEY,
              extensionId: f.id,
              publisherId: "test-pub",
              versions: "*",
              reason,
            },
            NIMBUS_SEED,
          );
    expect(recordTrustStatements(f.db, [s], FEED, 1).inserted).toBe(1);
    return trustStatementId(s);
  }

  function acknowledge(f: Fixture, ids: string[]): void {
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, trust_ack_json: JSON.stringify(ids) });
  }

  test("a taken-down extension refuses TAKEN_DOWN before its tree is hashed", async () => {
    const f = await setup({ signed: true });
    await block(f, "extension.takedown", "malware found");
    let hashed = 0;
    const treeDigest = (root: string): string => {
      hashed++;
      return computeExtensionTreeDigest(root);
    };
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, { ...deps(f), treeDigest }),
      "ERR_EXTENSION_TAKEN_DOWN",
      /malware found.*nimbus extension approve/,
    );
    expect(hashed).toBe(0);
  });

  test("a revoked key refuses KEY_REVOKED although the signature is valid", async () => {
    const f = await setup({ signed: true });
    await block(f, "key.revoke", "key leaked");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_KEY_REVOKED",
      /publisher key revoked by Nimbus.*key leaked/,
    );
  });

  test("a revocation is reported before a takedown, and also before the tree is hashed", async () => {
    const f = await setup({ signed: true });
    await block(f, "extension.takedown");
    await block(f, "key.revoke", "key leaked");
    let hashed = 0;
    const treeDigest = (root: string): string => {
      hashed++;
      return computeExtensionTreeDigest(root);
    };
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, { ...deps(f), treeDigest }),
      "ERR_EXTENSION_KEY_REVOKED",
    );
    expect(hashed).toBe(0);
  });

  test("a revocation of the key the Vault holds NOW refuses at step 6 even if the row recorded another", async () => {
    const f = await setup({ signed: true });
    f.db.run("UPDATE extension SET publisher_key_fingerprint = ? WHERE id = ?", [
      "0".repeat(32),
      f.id,
    ]);
    await block(f, "key.revoke", "vault key leaked");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_KEY_REVOKED",
      /vault key leaked/,
    );
  });

  test("blocks the grant acknowledged let it run; a NEW block refuses again", async () => {
    const f = await setup({ signed: true });
    const ids = [await block(f, "key.revoke"), await block(f, "extension.takedown")];
    acknowledge(f, ids);
    expect((await readVerifiedExtensionForSpawn(f.id, deps(f))).extensionId).toBe(f.id);
    await block(f, "extension.takedown", "a second report");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_TAKEN_DOWN",
      /a second report/,
    );
  });

  test("an unsigned extension is never blocked", async () => {
    const f = await setup();
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: NIMBUS_KEY,
        extensionId: f.id,
        publisherId: "test-pub",
        versions: "*",
        reason: "x",
      },
      NIMBUS_SEED,
    );
    recordTrustStatements(f.db, [s], FEED, 1);
    expect((await readVerifiedExtensionForSpawn(f.id, deps(f))).extensionId).toBe(f.id);
  });

  test("eval: a takedown refuses although the run grant acknowledged it", async () => {
    const f = await setup({ signed: true });
    acknowledge(f, [await block(f, "extension.takedown", "malware found")]);
    // The acknowledgement is real: the spawn verifier honours it.
    expect((await readVerifiedExtensionForSpawn(f.id, deps(f))).extensionId).toBe(f.id);
    let hashed = 0;
    const treeDigest = (root: string): string => {
      hashed++;
      return computeExtensionTreeDigest(root);
    };
    await expectCode(
      readVerifiedExtensionForEval(f.id, { ...deps(f), treeDigest }),
      "ERR_EXTENSION_TAKEN_DOWN",
      /malware found/,
    );
    expect(hashed).toBe(0);
  });

  test("eval: a revoked installed key refuses although the run grant acknowledged it", async () => {
    const f = await setup({ signed: true });
    acknowledge(f, [await block(f, "key.revoke", "key leaked")]);
    expect((await readVerifiedExtensionForSpawn(f.id, deps(f))).extensionId).toBe(f.id);
    await expectCode(
      readVerifiedExtensionForEval(f.id, deps(f)),
      "ERR_EXTENSION_KEY_REVOKED",
      /key leaked/,
    );
  });

  test("eval: step 6a alone — a revocation of a Vault key that differs from the installed one refuses KEY_REVOKED", async () => {
    const f = await setup({ signed: true, approve: false });
    // Not backfilled: the Vault read falls back to the legacy key, which is now a fresh K2. The
    // installed manifest still names K1, so step 4a sees no block; only step 6a can see K2's.
    f.db.run("UPDATE extension SET publisher_key_fingerprint = NULL WHERE id = ?", [f.id]);
    const k2 = encodeBase64(generateEd25519Keypair().pubkey);
    expect(k2).not.toBe(installedPublisherKey(f));
    await f.vault.set("extension.publisher_key.test-pub", k2);
    const s = await signTrustStatement(
      {
        kind: "key.revoke",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: NIMBUS_KEY,
        publisherId: "test-pub",
        keyFingerprint: publisherKeyFingerprint(k2),
        reason: "k2 leaked",
      },
      NIMBUS_SEED,
    );
    expect(recordTrustStatements(f.db, [s], FEED, 1).inserted).toBe(1);
    // Without 6a the signature check against K2 would refuse RUN_UNVERIFIED instead.
    await expectCode(
      readVerifiedExtensionForEval(f.id, deps(f)),
      "ERR_EXTENSION_KEY_REVOKED",
      /k2 leaked/,
    );
  });

  test("eval: a revoked installed key that is also the Vault's legacy key (row with no recorded fingerprint) refuses at step 4a although the run grant acknowledged it", async () => {
    const f = await setup({ signed: true });
    // Not backfilled: the Vault read falls back to the legacy key, the one the revocation names.
    f.db.run("UPDATE extension SET publisher_key_fingerprint = NULL WHERE id = ?", [f.id]);
    acknowledge(f, [await block(f, "key.revoke", "vault key leaked")]);
    expect((await readVerifiedExtensionForSpawn(f.id, deps(f))).extensionId).toBe(f.id);
    await expectCode(
      readVerifiedExtensionForEval(f.id, deps(f)),
      "ERR_EXTENSION_KEY_REVOKED",
      /vault key leaked/,
    );
  });

  test("eval: a block on an extension with no run grant refuses as a typed run-grant error", async () => {
    const f = await setup({ signed: true, approve: false });
    await block(f, "extension.takedown", "malware found");
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_TAKEN_DOWN");
  });
});

describe("readVerifiedExtensionForSpawn — a starter pack", () => {
  test("a pack with a hand-inserted run grant refuses ERR_EXTENSION_STARTER_PACK before any hash check", async () => {
    const fx = await installStarterPackFixture("nimbus-spawn-pack-");
    cleanups.push(fx.cleanup);
    const row = listExtensions(fx.db).find((r) => r.id === PACK_FIXTURE.topPack);
    expect(row?.kind).toBe("starter-pack");
    // No production path writes this: it stands for a grant that got there some other way.
    upsertRunGrant(fx.db, {
      extension_id: PACK_FIXTURE.topPack,
      service_id: "ext_fx_pack_top",
      version: "1.0.0",
      tree_digest: row?.tree_digest ?? "",
      permissions_json: serializeRunGrants({ network: [], read: [], write: [] }),
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    await expectCode(
      readVerifiedExtensionForSpawn(PACK_FIXTURE.topPack, {
        db: fx.db,
        vault: new MockVault(),
        env: fx.env,
      }),
      "ERR_EXTENSION_STARTER_PACK",
      /^ERR_EXTENSION_STARTER_PACK: fx\.pack\.top is a starter pack: it has no code to run\./,
    );
  });
});
