import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { getExtensionKind } from "../automation/extension-store.ts";
import { dispatchAutoUpdateRpc } from "./auto-update-rpc.ts";
import {
  buildTestRegistry,
  PUBLISHER_SEED,
  resignIndex,
} from "./registry/__fixtures__/build-test-registry.ts";
import { getRunGrant, upsertRunGrant } from "./run-grant-store.ts";
import { ID, setupRegistrySourced } from "./testing/auto-update-init.test-helpers.ts";
import { encodeBase64 } from "./verify-signature.ts";

// ---------------------------------------------------------------------------
// Describe: detect and apply against a real (local-folder) signed registry
// ---------------------------------------------------------------------------

describe("auto-update-init: registry-sourced detect and apply", () => {
  const suite = setupRegistrySourced();
  const { installedFromRegistry, installedVersion } = suite;

  function kindOf(): string | undefined {
    return getExtensionKind(suite.db, ID);
  }

  it("detects the newer version and applies a real signed upgrade end to end", async () => {
    const { runtime, extensionsDir } = await installedFromRegistry();
    const before = suite.db.query("SELECT tree_digest FROM extension WHERE id = ?").get(ID) as {
      tree_digest: string;
    };
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    expect(cached).toMatchObject({
      fromVersion: "1.0.0",
      toVersion: "1.2.0",
      sourceRegistry: "main",
      verificationStatus: "verified",
    });
    if (cached === undefined) throw new Error("no update detected");
    upsertRunGrant(suite.db, {
      extension_id: ID,
      service_id: "ext_update_code",
      version: "1.0.0",
      tree_digest: before.tree_digest,
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });

    await runtime.deps.performUpgrade(cached);

    const row = suite.db
      .query("SELECT version, tree_digest FROM extension WHERE id = ?")
      .get(ID) as {
      version: string;
      tree_digest: string;
    };
    expect(row.version).toBe("1.2.0");
    // A code-to-code update leaves an existing grant in place (stale, not deleted).
    expect(getRunGrant(suite.db, ID)?.version).toBe("1.0.0");
    // A new tree digest is what leaves any I43 run grant stale: the owner must re-approve.
    expect(row.tree_digest).not.toBe(before.tree_digest);
    expect(readFileSync(join(extensionsDir, ID, "dist", "index.js"), "utf8")).toContain("1.2.0");
    // The key the update verified with is recorded on the row and kept under its fingerprint.
    const fp = (
      suite.db
        .query("SELECT publisher_key_fingerprint AS fp FROM extension WHERE id = ?")
        .get(ID) as {
        fp: string | null;
      }
    ).fp;
    expect(fp).toBe(
      publisherKeyFingerprint(encodeBase64(nacl.sign.keyPair.fromSeed(PUBLISHER_SEED).publicKey)),
    );
  });

  it("the approval states the score change the index shows NOW, not the one detection cached", async () => {
    const q = (passed: number) => ({
      scorer: 1,
      score: passed,
      cases: 100,
      passed,
      rubrics: {
        exact: { cases: 100, passed },
        "json-match": { cases: 0, passed: 0 },
        "one-of": { cases: 0, passed: 0 },
      },
    });
    const { runtime, regDir } = await installedFromRegistry([
      { version: "1.0.0", quality: q(92) },
      { version: "1.2.0", quality: q(71) },
    ]);
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.get(ID)?.qualityChange).toMatchObject({ delta: -21 });
    const indexPath = join(regDir, "index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
      sequence: number;
      extensions: Record<string, { versions: Record<string, { quality: unknown }> }>;
    };
    const v = index.extensions[ID]?.versions["1.2.0"];
    if (v === undefined) throw new Error("no 1.2.0 in the index");
    v.quality = q(90);
    resignIndex(indexPath, { ...index, sequence: index.sequence + 1 });
    const payloads: Record<string, unknown>[] = [];
    await dispatchAutoUpdateRpc(
      "extension.update",
      { id: ID, toVersion: "1.2.0" },
      {
        ...runtime.deps,
        gate: async (a) => {
          payloads.push(a.payload);
          return { status: "rejected" as const };
        },
      },
    );
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.["qualityChange"]).toBe("quality 92 → 90 (-2)");
  });

  describe("the approval's score read, through the real resolver, when the index changed or is gone", () => {
    type SignedIndex = {
      sequence: number;
      extensions: Record<string, { versions: Record<string, unknown> } & Record<string, unknown>>;
    };

    async function approvalPayloadsAfter(
      change: (regDir: string, index: SignedIndex, indexPath: string) => void,
    ): Promise<Record<string, unknown>[]> {
      const { runtime, regDir } = await installedFromRegistry();
      await runtime.deps.forcePoll();
      const indexPath = join(regDir, "index.json");
      const index = JSON.parse(readFileSync(indexPath, "utf8")) as SignedIndex;
      change(regDir, index, indexPath);
      const payloads: Record<string, unknown>[] = [];
      await dispatchAutoUpdateRpc(
        "extension.update",
        { id: ID, toVersion: "1.2.0" },
        {
          ...runtime.deps,
          gate: async (a) => {
            payloads.push(a.payload);
            return { status: "rejected" as const };
          },
        },
      );
      return payloads;
    }

    it("an index re-signed without the offered version says the candidate is gone, and the prompt proceeds", async () => {
      const payloads = await approvalPayloadsAfter((_dir, index, path) => {
        const entry = index.extensions[ID];
        if (entry === undefined) throw new Error("no entry");
        const { "1.2.0": _gone, ...rest } = entry.versions;
        resignIndex(path, {
          ...index,
          sequence: index.sequence + 1,
          extensions: { ...index.extensions, [ID]: { ...entry, versions: rest } },
        });
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.["qualityChange"]).toBe(
        "quality not compared: 1.2.0 is no longer in the index",
      );
    });

    it("an index re-signed without the extension says the candidate is gone, and the prompt proceeds", async () => {
      const payloads = await approvalPayloadsAfter((_dir, index, path) => {
        resignIndex(path, { ...index, sequence: index.sequence + 1, extensions: {} });
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.["qualityChange"]).toBe(
        "quality not compared: 1.2.0 is no longer in the index",
      );
    });

    it("an unreachable registry says it could not be read or verified, and the prompt proceeds", async () => {
      const payloads = await approvalPayloadsAfter((_dir, _index, path) => {
        rmSync(path);
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.["qualityChange"]).toBe(
        "quality not compared: the registry could not be read or verified just now",
      );
    });
  });

  it("apply refuses a package whose sha differs from the one the index signed", async () => {
    const { runtime, regDir, extensionsDir } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    // The registry now serves different package bytes under the same signed index.
    writeFileSync(join(regDir, "extensions", ID, "1.2.0", "package.tgz"), "tampered");

    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(/sha256_mismatch/);
    expect(installedVersion()).toBe("1.0.0");
    expect(readFileSync(join(extensionsDir, ID, "dist", "index.js"), "utf8")).toContain("1.0.0");
  });

  it("a retry after a failed apply re-verifies the manifest instead of reusing the failed attempt's", async () => {
    const { runtime, regDir } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    // Attempt 1 re-verifies the manifest, then fails on the package bytes.
    writeFileSync(join(regDir, "extensions", ID, "1.2.0", "package.tgz"), "tampered");
    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(/sha256_mismatch/);
    // The registry re-publishes with manifests that no longer verify: only a fresh re-verification
    // finds out (it refuses the version the cached update names).
    await buildTestRegistry(regDir, {
      id: ID,
      versions: [{ version: "1.0.0" }, { version: "1.2.0" }],
      badManifestSignature: true,
    });
    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(/^signature_failed: /);
    expect(installedVersion()).toBe("1.0.0");
  });

  it("apply refuses when the re-fetched manifest signature fails, even for a cached 'verified' update", async () => {
    const { runtime, regDir } = await installedFromRegistry();
    // The registry re-publishes its versions with manifests that no longer verify.
    await buildTestRegistry(regDir, {
      id: ID,
      versions: [{ version: "1.0.0" }, { version: "1.2.0" }],
      badManifestSignature: true,
    });
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    expect(cached?.verificationStatus).toBe("signature_failed");
    if (cached === undefined) throw new Error("no update detected");
    // Apply does not trust the cache: a status forged to "verified" is re-checked and refused.
    await expect(
      runtime.deps.performUpgrade({ ...cached, verificationStatus: "verified" }),
    ).rejects.toThrow(/^signature_failed: .*ERR_REGISTRY_SIGNATURE_INVALID/);
    expect(installedVersion()).toBe("1.0.0");
  });

  it("applies an update whose re-fetched manifest is a starter pack, and the row's kind follows it", async () => {
    const { runtime, regDir } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    // The registry re-publishes 1.2.0 as a starter pack. The cached update is pointed at the new
    // signed artifacts, so only the manifest's kind can stop it at apply.
    await buildTestRegistry(regDir, {
      id: ID,
      versions: [{ version: "1.0.0" }, { version: "1.2.0", starterPack: true }],
      manifestExtra: { requires: { connectors: ["github"] } },
    });
    const index = JSON.parse(readFileSync(join(regDir, "index.json"), "utf8")) as {
      extensions: Record<
        string,
        {
          versions: Record<
            string,
            { manifestSha256: string; packageSha256: string; entryHash: string }
          >;
        }
      >;
    };
    const v = index.extensions[ID]?.versions["1.2.0"];
    if (v === undefined) throw new Error("no 1.2.0 in the re-published index");
    expect(kindOf()).toBe("extension");
    // The owner had approved the code version to run. A pack never holds a run grant (I43).
    upsertRunGrant(suite.db, {
      extension_id: ID,
      service_id: "ext_update_pack",
      version: "1.0.0",
      tree_digest: "c".repeat(64),
      permissions_json: "{}",
      model_access: 0,
      approved_at: 1,
      credentials_json: "{}",
    });
    await runtime.deps.performUpgrade({
      ...cached,
      manifestHash: v.manifestSha256,
      packageSha256: v.packageSha256,
      entryHash: v.entryHash,
    });
    expect(installedVersion()).toBe("1.2.0");
    expect(kindOf()).toBe("starter-pack");
    expect(getRunGrant(suite.db, ID)).toBeNull();
    // A pack's entry is its manifest (spec A3): the row stores the index's entry hash.
    expect(
      (
        suite.db.query("SELECT entry_hash FROM extension WHERE id = ?").get(ID) as {
          entry_hash: string;
        }
      ).entry_hash,
    ).toBe(v.entryHash);
  });

  it("applies an update from a starter pack to code, and the row's kind follows it", async () => {
    // A pack with no dependencies needs a connector requirement to be a valid pack.
    const { runtime, extensionsDir } = await installedFromRegistry([
      { version: "1.0.0", starterPack: true, requires: { connectors: ["github"] } },
      { version: "1.2.0" },
    ]);
    expect(kindOf()).toBe("starter-pack");
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    await runtime.deps.performUpgrade(cached);
    expect(installedVersion()).toBe("1.2.0");
    expect(kindOf()).toBe("extension");
    expect(readFileSync(join(extensionsDir, ID, "dist", "index.js"), "utf8")).toContain("1.2.0");
  });
});
