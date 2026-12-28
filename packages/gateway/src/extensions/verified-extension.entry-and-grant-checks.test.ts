import { describe, expect, test } from "bun:test";
import { cpSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockVault } from "../vault/mock.ts";
import { serializeRunGrants } from "./extension-run-grants.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import {
  deps,
  expectCode,
  setupVerifiedExtensionTests,
} from "./testing/verified-extension.test-helpers.ts";
import { computeExtensionTreeDigest } from "./tree-digest.ts";
import { readVerifiedExtensionForSpawn } from "./verified-extension.ts";

const { setup, manualInstall } = setupVerifiedExtensionTests();

describe("readVerifiedExtensionForSpawn", () => {
  // Step 6 re-reads the manifest bytes rather than trusting step 4's read. The tree digest (step 5)
  // runs between the two, so it is where these tests change the manifest after step 4 passed.
  const digestThen = (change: () => void) => (root: string) => {
    const digest = computeExtensionTreeDigest(root);
    change();
    return digest;
  };

  test("6e: a manifest rewritten after step 4 refuses RUN_UNVERIFIED at the signature re-read", async () => {
    const f = await setup({ signed: true });
    const manifestPath = join(f.installPath, "nimbus.extension.json");
    const rewritten = readFileSync(manifestPath, "utf8").replace('"1.0.0"', '"1.0.0" ');
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, {
        ...deps(f),
        treeDigest: digestThen(() => writeFileSync(manifestPath, rewritten)),
      }),
      "ERR_EXTENSION_RUN_UNVERIFIED",
      /changed during verification/,
    );
  });

  test("7: an entry outside the install tree refuses ENTRY_OUTSIDE", async () => {
    const f = manualInstall(
      { id: "com.example.escape", version: "1.0.0", entry: "../outside.js" },
      { entryFile: (ip) => join(ip, "..", "outside.js") },
    );
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_ENTRY_OUTSIDE");
  });

  test("7b: a POSIX-absolute entry refuses ENTRY_OUTSIDE before any join", async () => {
    // `join` re-roots "/x.js" under the install path, so steps 1–6 pass over a real file there; the
    // refusal must come from the explicit absolute check, not from containment.
    const f = manualInstall(
      { id: "com.example.abs", version: "1.0.0", entry: "/x.js" },
      { entryFile: (ip) => join(ip, "x.js") },
    );
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_ENTRY_OUTSIDE");
  });

  // 7c/7d write the entry file where steps 3–6 look for it, so step 7 is the step that refuses.
  // The manifest parser rewrites every backslash in `entry` to `/` (`manifest.ts` `parseEntry`) and
  // step 3 joins THAT with the host's path rules. Writing the file under the raw backslash spelling
  // names a different file on POSIX, where a backslash is an ordinary filename character, so step 3
  // refused ERR_EXTENSION_RUN_UNVERIFIED there before step 7 ever ran. The message is asserted too,
  // pinning the refusal to step 7's absolute-path check rather than its later containment check.
  const asParsed = (entry: string): string => entry.replaceAll("\\", "/");

  test("7c: a UNC entry refuses ENTRY_OUTSIDE (win32 path rules, injected)", async () => {
    const entry = String.raw`\\server\share\x.js`;
    const f = manualInstall(
      { id: "com.example.unc", version: "1.0.0", entry },
      { entryFile: (ip) => join(ip, asParsed(entry)) },
    );
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, { ...deps(f), env: { ...f.env, platform: "win32" } }),
      "ERR_EXTENSION_ENTRY_OUTSIDE",
      /is an absolute path/,
    );
  });

  // `C:/x.js` joined under the install path needs a directory named `C:`, which a Windows host
  // cannot create, so this is a POSIX-host test of the win32 path rules.
  test.skipIf(process.platform === "win32")(
    "7d: a drive-letter entry refuses ENTRY_OUTSIDE (win32 path rules, injected)",
    async () => {
      const entry = String.raw`C:\x.js`;
      const f = manualInstall(
        { id: "com.example.drive", version: "1.0.0", entry },
        { entryFile: (ip) => join(ip, asParsed(entry)) },
      );
      await expectCode(
        readVerifiedExtensionForSpawn(f.id, { ...deps(f), env: { ...f.env, platform: "win32" } }),
        "ERR_EXTENSION_ENTRY_OUTSIDE",
        /is an absolute path/,
      );
    },
  );

  test("7e: an entry through a symlinked directory refuses RUN_TREE_CHANGED at step 5", async () => {
    const f = manualInstall(
      { id: "com.example.symdir", version: "1.0.0", entry: "dist/index.js" },
      { entryFile: (ip) => join(ip, "dist", "index.js") },
    );
    // Same bytes, so the manifest + entry hashes (step 3) still pass; only the tree walk sees the link.
    const elsewhere = join(f.root, "outside", "dist");
    cpSync(join(f.installPath, "dist"), elsewhere, { recursive: true });
    rmSync(join(f.installPath, "dist"), { recursive: true, force: true });
    symlinkSync(elsewhere, join(f.installPath, "dist"), "junction");
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_RUN_TREE_CHANGED",
    );
  });

  test("2b: a grant whose service id breaks the pattern refuses RUN_CHANGED", async () => {
    const f = await setup();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, { ...g, service_id: "ext_../evil" });
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
  });

  test("6d: a Vault read failure refuses RUN_UNVERIFIED with the cause in the message", async () => {
    const f = await setup({ signed: true });
    const vault = new MockVault();
    vault.get = async () => {
      throw new Error("keychain locked");
    };
    let caught: unknown;
    try {
      await readVerifiedExtensionForSpawn(f.id, { ...deps(f), vault });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExtensionRunGrantError);
    expect((caught as ExtensionRunGrantError).code).toBe("ERR_EXTENSION_RUN_UNVERIFIED");
    expect((caught as Error).message).toContain("keychain locked");
  });

  test("8a: a declared read path deleted after approval refuses GRANT_PATH_MISSING", async () => {
    const f = await setup({
      manifest: (root) => ({
        permissions: { network: [], filesystem: { read: [join(root, "outside")], write: [] } },
      }),
    });
    rmSync(join(f.root, "outside"), { recursive: true, force: true });
    await expectCode(
      readVerifiedExtensionForSpawn(f.id, deps(f)),
      "ERR_EXTENSION_GRANT_PATH_MISSING",
    );
  });

  test("8b: grants that no longer re-resolve to the stored grant refuse RUN_CHANGED", async () => {
    const f = await setup();
    const g = getRunGrant(f.db, f.id);
    if (g === null) throw new Error("no grant");
    upsertRunGrant(f.db, {
      ...g,
      permissions_json: serializeRunGrants({ network: ["x.example.com"], read: [], write: [] }),
    });
    await expectCode(readVerifiedExtensionForSpawn(f.id, deps(f)), "ERR_EXTENSION_RUN_CHANGED");
  });
});
