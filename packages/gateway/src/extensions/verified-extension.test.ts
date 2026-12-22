import { describe, expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  listExtensions,
  setExtensionEnabled,
  setExtensionTreeDigest,
} from "../automation/extension-store.ts";
import { serializeRunGrants } from "./extension-run-grants.ts";
import { signatureDisabledRegistry } from "./hard-disable.ts";
import { evictPublisherKey } from "./publisher-keys.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import {
  deps,
  expectCode,
  setupVerifiedExtensionTests,
} from "./testing/verified-extension.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";
import { readVerifiedExtensionForSpawn } from "./verified-extension.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

const { setup, manualInstall } = setupVerifiedExtensionTests();

describe("readVerifiedExtensionForSpawn", () => {
  test("happy path: entry inside the realpath install, grants equal the stored grant", async () => {
    const f = await setup({
      manifest: (root) => ({
        permissions: {
          network: ["api.example.com"],
          filesystem: { read: [join(root, "outside")], write: [] },
        },
      }),
    });
    const v = await readVerifiedExtensionForSpawn(f.id, deps(f));
    const install = realpathSync.native(f.installPath);
    expect(v.extensionId).toBe(f.id);
    expect(v.serviceId).toBe("ext_com_example_spawn");
    expect(v.version).toBe("1.0.0");
    expect(v.installPath).toBe(install);
    expect(v.entryPath).toBe(join(install, "dist", "index.js"));
    const stored = getRunGrant(f.db, f.id);
    expect(stored).not.toBeNull();
    expect(v.grants).toEqual(JSON.parse(stored?.permissions_json ?? "null"));
    expect(v.grants.read).toEqual([join(f.root, "outside")]);
  });

  test("a publisher-signed extension whose key is still cached passes", async () => {
    const f = await setup({ signed: true });
    const v = await readVerifiedExtensionForSpawn(f.id, deps(f));
    expect(v.extensionId).toBe(f.id);
  });

  test("1a: an unknown id refuses NOT_FOUND", async () => {
    const f = await setup();
    await expectCode(
      readVerifiedExtensionForSpawn("com.example.nope", deps(f)),
      "ERR_EXTENSION_NOT_FOUND",
    );
  });

  test("1b: a disabled extension refuses RUN_DISABLED", async () => {
    const f = await setup();
    setExtensionEnabled(f.db, f.id, false);
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_DISABLED");
  });

  test("order: disabled is reported before a missing grant", async () => {
    const f = await setup({ approve: false });
    setExtensionEnabled(f.db, f.id, false);
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_DISABLED");
  });

  test("2: an unapproved extension refuses RUN_NOT_APPROVED", async () => {
    const f = await setup({ approve: false });
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_NOT_APPROVED",
    );
  });

  test("3a: a startup signature failure refuses RUN_UNVERIFIED", async () => {
    const f = await setup();
    signatureDisabledRegistry.mark(f.id, "signature_failed");
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("3b: an entry edited after install refuses RUN_UNVERIFIED (strict hash)", async () => {
    const f = await setup();
    writeFileSync(join(f.installPath, "dist", "index.js"), "evil();\n");
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("4: a row with no tree digest refuses RUN_NO_DIGEST", async () => {
    const f = manualInstall(
      { id: "com.example.nodigest", version: "1.0.0", entry: "dist/index.js" },
      { entryFile: (ip) => join(ip, "dist", "index.js"), noDigest: true },
    );
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_NO_DIGEST");
  });

  test("5a: a sibling file edited after approval refuses RUN_TREE_CHANGED", async () => {
    const f = await setup();
    writeFileSync(join(f.installPath, "dist", "chunk.js"), "evil();\n");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("5b: a file added after approval refuses RUN_TREE_CHANGED", async () => {
    const f = await setup();
    writeFileSync(join(f.installPath, "dist", "added.js"), "evil();\n");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("5c: a grant approved over a different digest refuses RUN_TREE_CHANGED", async () => {
    const f = await setup();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, tree_digest: "0".repeat(64) });
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("5c2: a row digest that no longer matches the live tree refuses RUN_TREE_CHANGED", async () => {
    const f = await setup();
    setExtensionTreeDigest(f.db, f.id, "0".repeat(64));
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("5d: a grant approved for a different version refuses RUN_CHANGED", async () => {
    const f = await setup();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, version: "0.9.0" });
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
  });

  test("6a: a signed extension whose publisher key left the Vault refuses RUN_UNVERIFIED", async () => {
    const f = await setup({ signed: true });
    await evictPublisherKey(f.vault, "test-pub");
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("6b: a cached key that no longer matches the manifest's refuses RUN_UNVERIFIED", async () => {
    const f = await setup({ signed: true });
    // Swap what the Vault holds under the fingerprint the row recorded, and the legacy key.
    const fp = listExtensions(f.db).find((r) => r.id === f.id)?.publisher_key_fingerprint ?? "";
    const other = encodeBase64(generateEd25519Keypair().pubkey);
    await f.vault.set(`extension.publisher_keyfp.${fp}.test-pub`, other);
    await f.vault.set("extension.publisher_key.test-pub", other);
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  test("6c: a publisher with no signature refuses RUN_UNVERIFIED (typed), never runs as unsigned", async () => {
    const kp = generateEd25519Keypair();
    const f = manualInstall(
      {
        id: "com.example.nosig",
        version: "1.0.0",
        entry: "dist/index.js",
        publisher: { id: "test-pub", key: encodeBase64(kp.pubkey) },
      },
      { entryFile: (ip) => join(ip, "dist", "index.js") },
    );
    await f.vault.set("extension.publisher_key.test-pub", encodeBase64(kp.pubkey));
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_UNVERIFIED");
  });

  // Step 6 re-reads the manifest bytes rather than trusting step 4's read. The tree digest (step 5)
  // runs between the two, so it is where these tests change the manifest after step 4 passed.
  const digestThen = (change: () => void) => (root: string) => {
    const digest = computeExtensionTreeDigest(root);
    change();
    return digest;
  };

  test("6d: a manifest deleted after step 4 refuses RUN_UNVERIFIED at the signature re-read", async () => {
    const f = await setup({ signed: true });
    const manifestPath = join(f.installPath, "nimbus.extension.json");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, {
        ...deps(f),
        treeDigest: digestThen(() => rmSync(manifestPath)),
      }),
      "ERR_EXTENSION_RUN_UNVERIFIED",
      /could not be read/,
    );
  });

  const twoHosts = (root: string) => ({
    permissions: {
      network: ["api.example.com", "imap.example.com:993"],
      filesystem: { read: [join(root, "outside")], write: [] },
    },
  });

  test("8c: a stored network narrower than the manifest (I52) passes with the STORED network and re-resolved files", async () => {
    const f = await setup({ manifest: twoHosts });
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    for (const network of [[], ["api.example.com"], ["imap.example.com:993"]]) {
      upsertRunGrant(f.db, {
        ...g,
        permissions_json: serializeRunGrants({
          network,
          read: [join(f.root, "outside")],
          write: [],
        }),
      });
      const v = await readVerifiedExtensionForSpawn(f.id, deps(f));
      expect(v.grants).toEqual({ network, read: [join(f.root, "outside")], write: [] });
    }
  });

  test("8d: a tampered stored grant (host added, reordered, duplicated, file changed, extra field, unparsable) refuses RUN_CHANGED", async () => {
    const f = await setup({ manifest: twoHosts });
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    const read = [join(f.root, "outside")];
    const tampered = [
      serializeRunGrants({ network: ["api.example.com", "x.example.com"], read, write: [] }),
      serializeRunGrants({ network: ["imap.example.com:993", "api.example.com"], read, write: [] }),
      serializeRunGrants({ network: ["api.example.com", "api.example.com"], read, write: [] }),
      serializeRunGrants({ network: ["API.example.com"], read, write: [] }),
      serializeRunGrants({ network: ["api.example.com"], read: [], write: [] }),
      serializeRunGrants({ network: ["api.example.com"], read, write: [join(f.root, "outside")] }),
      serializeRunGrants({ network: ["api.example.com"], read: [f.root], write: [] }),
      JSON.stringify({ network: ["api.example.com"], read, write: [], extra: 1 }),
      JSON.stringify({ read, write: [], network: ["api.example.com"] }),
      "not json",
    ];
    for (const permissions_json of tampered) {
      upsertRunGrant(f.db, { ...g, permissions_json });
      await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
    }
  });

  test("re-hashes the tree on every call, never a cache", async () => {
    const f = await setup();
    let calls = 0;
    const treeDigest = (root: string): string => {
      calls++;
      return computeExtensionTreeDigest(root);
    };
    await readVerifiedExtensionForSpawn(f.id, { ...deps(f), treeDigest });
    await readVerifiedExtensionForSpawn(f.id, { ...deps(f), treeDigest });
    expect(calls).toBe(2);
  });
});
