import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  installStarterPackFixture,
  PACK_FIXTURE,
} from "../../test/helpers/starter-pack-fixture.ts";
import { setExtensionEnabled, setExtensionTreeDigest } from "../automation/extension-store.ts";
import { MockVault } from "../vault/mock.ts";
import { approveExtensionRun } from "./approve-run.ts";
import type { ContinuityEntry } from "./continuity/continuity-table.ts";
import { serializeRunCredentials } from "./extension-credentials.ts";
import { signatureDisabledRegistry } from "./hard-disable.ts";
import { evictPublisherKey } from "./publisher-keys.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import {
  deps,
  expectCode,
  type Fixture,
  setupVerifiedExtensionTests,
  sha256Hex,
} from "./testing/verified-extension.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";
import {
  readVerifiedExtensionForEval,
  readVerifiedExtensionForSpawn,
} from "./verified-extension.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

const { cleanups, setup, manualInstall } = setupVerifiedExtensionTests();

describe("readVerifiedExtensionForSpawn — credentials (step 9)", () => {
  const withToken = () => ({ credentials: { token: { env: "READWISE_TOKEN" } } });

  function publisherKeyOf(f: Fixture): string {
    const m = JSON.parse(readFileSync(join(f.installPath, "nimbus.extension.json"), "utf8")) as {
      publisher?: { key?: string };
    };
    return m.publisher?.key ?? "";
  }

  function entryFor(f: Fixture, fp: string): ContinuityEntry {
    return {
      legacyServiceId: "readwise",
      extensionId: f.id,
      publisherKey: publisherKeyOf(f),
      sourceRootFingerprint: fp,
      credentials: { token: "readwise.token" },
      expectedPermissions: { network: [], read: [], write: [] },
      itemTypes: [],
    };
  }

  test("happy path: the re-resolved credentials equal the stored grant and are exposed", async () => {
    const f = await setup({ manifest: withToken });
    const v = await readVerifiedExtensionForSpawn(f.id, deps(f));
    expect(v.credentials).toEqual({
      token: { env: "READWISE_TOKEN", vaultKey: "ext.ext_com_example_spawn.token" },
    });
    expect(serializeRunCredentials(v.credentials)).toBe(
      getRunGrant(f.db, f.id)?.credentials_json ?? "",
    );
  });

  test("no declared credentials resolve to {}", async () => {
    const f = await setup();
    const v = await readVerifiedExtensionForSpawn(f.id, deps(f));
    expect(v.credentials).toEqual({});
  });

  test("manifest adds a credential after approval -> ERR_EXTENSION_RUN_CHANGED", async () => {
    const f = await setup();
    // The manifest gains a credential, and every OTHER record is brought into line with it (row
    // hashes, row digest, approved digest), so the credential check is the only one that can fire.
    const manifestPath = join(f.installPath, "nimbus.extension.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...m, ...withToken() }));
    f.db.run("UPDATE extension SET manifest_hash = ? WHERE id = ?", [
      sha256Hex(readFileSync(manifestPath)),
      f.id,
    ]);
    const digest = computeExtensionTreeDigest(f.installPath);
    setExtensionTreeDigest(f.db, f.id, digest);
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, tree_digest: digest });
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_CHANGED",
      /credentials/,
    );
  });

  test("a stored credential mapping that differs from the re-resolved one refuses RUN_CHANGED", async () => {
    const f = await setup({ manifest: withToken });
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, {
      ...g,
      credentials_json: serializeRunCredentials({
        token: { env: "READWISE_TOKEN", vaultKey: "github.pat" },
      }),
    });
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
  });

  test("a continuity binding resolved at spawn must match the one approved", async () => {
    const f = await setup({ manifest: withToken, signed: true, approve: false });
    f.db.run("UPDATE extension SET source_root_fingerprint = 'root-fp' WHERE id = ?", [f.id]);
    const table = [entryFor(f, "root-fp")];
    await approveExtensionRun(f.id, {
      db: f.db,
      env: f.env,
      gate: async () => true,
      runtimeEnabled: true,
      now: () => 1,
      continuityTable: table,
    });
    // Bound at approval and at spawn: the legacy key is what the spawn reads.
    const v = await readVerifiedExtensionForSpawn(f.id, { ...deps(f), continuityTable: table });
    expect(v.credentials).toEqual({ token: { env: "READWISE_TOKEN", vaultKey: "readwise.token" } });
    // The same grant read against a table that no longer binds it (production's empty default)
    // re-resolves to the extension's own key, which is not what was approved.
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
    // And a source whose root fingerprint changed after approval no longer binds either.
    f.db.run("UPDATE extension SET source_root_fingerprint = 'other' WHERE id = ?", [f.id]);
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, { ...deps(f), continuityTable: table }),
      "ERR_EXTENSION_RUN_CHANGED",
    );
  });
});

describe("readVerifiedExtensionForEval", () => {
  test("an installed signed extension with NO run grant verifies, and none is created", async () => {
    const f = await setup({ signed: true, approve: false });
    const v = await readVerifiedExtensionForEval(f.id, deps(f));
    expect(v).toEqual({
      extensionId: f.id,
      version: "1.0.0",
      installPath: realpathSync.native(f.installPath),
      treeDigest: computeExtensionTreeDigest(f.installPath),
    });
    expect(getRunGrant(f.db, f.id)).toBeNull();
  });

  test("an approved extension verifies too, and its grant is left as it was", async () => {
    const f = await setup({ signed: true });
    const before = getRunGrant(f.db, f.id);
    expect((await readVerifiedExtensionForEval(f.id, deps(f))).extensionId).toBe(f.id);
    expect(getRunGrant(f.db, f.id)).toEqual(before);
  });

  test("an unknown id refuses NOT_FOUND", async () => {
    const f = await setup({ approve: false });
    await expectCode(
      readVerifiedExtensionForEval("com.example.nope", deps(f)),
      "ERR_EXTENSION_NOT_FOUND",
    );
  });

  test("a disabled extension refuses RUN_DISABLED", async () => {
    const f = await setup({ approve: false });
    setExtensionEnabled(f.db, f.id, false);
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_DISABLED");
  });

  test("a starter pack refuses STARTER_PACK", async () => {
    const fx = await installStarterPackFixture("nimbus-eval-pack-");
    cleanups.push(fx.cleanup);
    await expectCode(
      readVerifiedExtensionForEval(PACK_FIXTURE.topPack, {
        db: fx.db,
        vault: new MockVault(),
        env: fx.env,
      }),
      "ERR_EXTENSION_STARTER_PACK",
    );
  });

  test("a startup signature failure refuses RUN_UNVERIFIED", async () => {
    const f = await setup({ approve: false });
    signatureDisabledRegistry.mark(f.id, "signature_failed");
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("an entry edited after install refuses RUN_UNVERIFIED (strict hash)", async () => {
    const f = await setup({ approve: false });
    writeFileSync(join(f.installPath, "dist", "index.js"), "evil();\n");
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("a row with no tree digest refuses RUN_NO_DIGEST", async () => {
    const f = manualInstall(
      { id: "com.example.nodigest", version: "1.0.0", entry: "dist/index.js" },
      { entryFile: (ip) => join(ip, "dist", "index.js"), noDigest: true },
    );
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_NO_DIGEST");
  });

  test("a sibling file edited after install refuses RUN_TREE_CHANGED", async () => {
    const f = await setup({ approve: false });
    writeFileSync(join(f.installPath, "dist", "chunk.js"), "evil();\n");
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_TREE_CHANGED");
  });

  test("a row digest that no longer matches the live tree refuses RUN_TREE_CHANGED", async () => {
    const f = await setup({ approve: false });
    setExtensionTreeDigest(f.db, f.id, "0".repeat(64));
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_TREE_CHANGED");
  });

  test("a grant over another digest or version does not matter: only the row is compared", async () => {
    const f = await setup();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, tree_digest: "0".repeat(64), version: "0.9.0" });
    expect((await readVerifiedExtensionForEval(f.id, deps(f))).extensionId).toBe(f.id);
  });

  test("a manifest version that differs from the row refuses RUN_CHANGED", async () => {
    const f = await setup({ approve: false });
    f.db.run("UPDATE extension SET version = ? WHERE id = ?", ["0.9.0", f.id]);
    await expectCode(
      readVerifiedExtensionForEval(f.id, deps(f)),
      "ERR_EXTENSION_RUN_CHANGED",
      /1\.0\.0.*0\.9\.0/,
    );
  });

  test("a publisher key that left the Vault refuses RUN_UNVERIFIED", async () => {
    const f = await setup({ signed: true, approve: false });
    await evictPublisherKey(f.vault, "test-pub");
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("a signature that does not verify against the Vault key refuses RUN_UNVERIFIED", async () => {
    const f = await setup({ signed: true, approve: false });
    // Not backfilled, so the Vault read returns the legacy key, which is now another key.
    f.db.run("UPDATE extension SET publisher_key_fingerprint = NULL WHERE id = ?", [f.id]);
    await f.vault.set(
      "extension.publisher_key.test-pub",
      encodeBase64(generateEd25519Keypair().pubkey),
    );
    await expectCode(
      readVerifiedExtensionForEval(f.id, deps(f)),
      "ERR_EXTENSION_RUN_UNVERIFIED",
      /signature verification/,
    );
  });

  test("an entry outside the install tree refuses ENTRY_OUTSIDE", async () => {
    const f = manualInstall(
      { id: "com.example.escape", version: "1.0.0", entry: "../outside.js" },
      { entryFile: (ip) => join(ip, "..", "outside.js") },
    );
    await expectCode(readVerifiedExtensionForEval(f.id, deps(f)), "ERR_EXTENSION_ENTRY_OUTSIDE");
  });
});
