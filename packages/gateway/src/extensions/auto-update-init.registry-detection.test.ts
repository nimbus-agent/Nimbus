import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { _resetAutoUpdateMutexForTests, dispatchAutoUpdateRpc } from "./auto-update-rpc.ts";
import { evictPublisherKey, writePublisherKey } from "./publisher-keys.ts";
import { resignIndex } from "./registry/__fixtures__/build-test-registry.ts";
import { deleteRegistry } from "./registry/registry-store.ts";
import { ID, setupRegistrySourced } from "./testing/auto-update-init.test-helpers.ts";
import { recordTrustStatements } from "./trust/trust-store.ts";
import { encodeBase64, generateEd25519Keypair } from "./verify-signature.ts";

// ---------------------------------------------------------------------------
// Describe: detect and apply against a real (local-folder) signed registry
// ---------------------------------------------------------------------------

describe("auto-update-init: registry-sourced detect and apply", () => {
  const suite = setupRegistrySourced();
  const { installedFromRegistry, installedVersion } = suite;

  it("detect → remove the registry → next tick: the update is no longer offered", async () => {
    const { runtime } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.get(ID)?.toVersion).toBe("1.2.0");
    deleteRegistry(suite.db, "main");
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.list()).toEqual([]);
  });

  it("detect → the registry errors on the next tick: the update is still offered", async () => {
    const { runtime, regDir } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    rmSync(join(regDir, "index.json"));
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.get(ID)?.toVersion).toBe("1.2.0");
  });

  it("detect → the registry re-signs its index without that version: the update is dropped", async () => {
    const { runtime, regDir } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const indexPath = join(regDir, "index.json");
    const index = JSON.parse(readFileSync(indexPath, "utf8")) as {
      sequence: number;
      extensions: Record<string, { versions: Record<string, unknown> }>;
    };
    delete index.extensions[ID]?.versions["1.2.0"];
    resignIndex(indexPath, { ...index, sequence: index.sequence + 1 });
    await runtime.deps.forcePoll();
    expect(runtime.deps.cache.list()).toEqual([]);
  });

  it("apply of an update whose source registry was removed is refused as source_registry_changed", async () => {
    _resetAutoUpdateMutexForTests();
    const { runtime } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    deleteRegistry(suite.db, "main");
    let asked = false;
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: ID, toVersion: "1.2.0" },
      {
        ...runtime.deps,
        gate: async () => {
          asked = true;
          return "proceed" as const;
        },
      },
    )) as { applied: boolean; reason?: string; hint?: string };
    expect(res).toMatchObject({ applied: false, reason: "source_registry_changed" });
    expect(res.hint).toContain("source registry main was removed or re-pinned");
    expect(asked).toBe(false);
    expect(installedVersion()).toBe("1.0.0");
  });

  it("performUpgrade on a stale entry fails as source_registry_changed, not a signature failure", async () => {
    const { runtime } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    deleteRegistry(suite.db, "main");
    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(/^source_registry_changed: /);
  });

  it("apply refuses when the Vault has come to trust a different publisher key since detection", async () => {
    const { runtime, vault } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    // The Vault no longer trusts the index's key at all (an extra trusted key would not matter).
    await evictPublisherKey(vault, "acme");
    await writePublisherKey(vault, "acme", generateEd25519Keypair().pubkey);
    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(
      /^signature_failed: .*ERR_REGISTRY_PUBLISHER_KEY_CONFLICT/,
    );
    expect(installedVersion()).toBe("1.0.0");
  });

  it("apply refuses a version taken down after detection as trust_blocked (I48)", async () => {
    const { runtime } = await installedFromRegistry();
    await runtime.deps.forcePoll();
    const cached = runtime.deps.cache.get(ID);
    if (cached === undefined) throw new Error("no update detected");
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 40);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: ID,
        publisherId: "acme",
        versions: ["1.2.0"],
        // A reason quoting another phase must not be classified as that phase.
        reason: "signature_failed lookalike",
      },
      seed,
    );
    recordTrustStatements(suite.db, [s], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    await expect(runtime.deps.performUpgrade(cached)).rejects.toThrow(
      /^trust_blocked: ERR_EXTENSION_TAKEN_DOWN/,
    );
    expect(installedVersion()).toBe("1.0.0");
    _resetAutoUpdateMutexForTests();
    const res = (await dispatchAutoUpdateRpc(
      "extension.update",
      { id: ID, toVersion: "1.2.0" },
      { ...runtime.deps, gate: async () => "proceed" as const },
    )) as { applied: boolean; reason?: string };
    expect(res).toMatchObject({ applied: false, reason: "trust_blocked" });
  });
});
