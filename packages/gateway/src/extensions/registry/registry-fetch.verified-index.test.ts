import { describe, expect, test } from "bun:test";
import {
  publisherKeyFingerprint,
  type RegistryIndex,
  registryIndexDigest,
  registryIndexSigningBytes,
  signTrustStatement,
  type TrustStatement,
  trustStatementId,
} from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { encodeBase64 } from "../../util/base64.ts";
import { trustStoreCounts } from "../trust/trust-store.ts";
import { fetchUnpinnedIndex, fetchVerifiedIndex } from "./registry-fetch.ts";
import { getRegistry, insertRegistry } from "./registry-store.ts";
import { setupRegistryFetchTests } from "./testing/registry-fetch.test-helpers.ts";

const KEYPAIR = nacl.sign.keyPair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const OTHER = nacl.sign.keyPair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 50));
const ROOT_KEY = encodeBase64(KEYPAIR.publicKey);

function signedIndex(
  sequence: number,
  kp = KEYPAIR,
  generatedAt = "2026-10-18T12:00:00Z",
): RegistryIndex {
  const base = {
    format: 1 as const,
    rootKey: encodeBase64(kp.publicKey),
    sequence,
    generatedAt,
    extensions: {},
  };
  const sig = nacl.sign.detached(registryIndexSigningBytes(base), kp.secretKey);
  return { ...base, signature: encodeBase64(sig) };
}

const bytesOf = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

const fixture = setupRegistryFetchTests();
const { ledgerCount, deps, serve } = fixture;

function pinned(url: string, lastSequence = 5) {
  insertRegistry(fixture.db, {
    name: "main",
    url,
    rootKey: ROOT_KEY,
    rootFingerprint: "FP",
    lastSequence,
    lastGeneratedAt: "2026-10-01T00:00:00Z",
    addedAt: 1,
    lastIndexSha256: null,
  });
  const row = getRegistry(fixture.db, "main");
  if (row === undefined) throw new Error("registry row missing");
  return row;
}

describe("fetchVerifiedIndex / fetchUnpinnedIndex", () => {
  test("rollback: lower sequence refuses and does not update the row", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(4))));
    const reg = pinned(url, 5);
    await expect(fetchVerifiedIndex(deps(), reg)).rejects.toThrow("ERR_REGISTRY_ROLLBACK");
    expect(getRegistry(fixture.db, "main")?.lastSequence).toBe(5);
    expect(getRegistry(fixture.db, "main")?.lastFetchedAt).toBeNull();
  });

  test("a stale fetch cannot lower a floor that advanced while it was in flight", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(6))));
    const reg = pinned(url, 5);
    const d = deps({
      fetchFn: async (u, init) => {
        const res = await fetch(u, init);
        fixture.db.run("UPDATE extension_registry SET last_sequence = 9 WHERE name = 'main'");
        return res;
      },
    });
    await expect(fetchVerifiedIndex(d, reg)).rejects.toThrow("ERR_REGISTRY_ROLLBACK");
    expect(getRegistry(fixture.db, "main")?.lastSequence).toBe(9);
  });

  test("equal sequence accepted and recorded", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(5))));
    const reg = pinned(url, 5);
    const idx = await fetchVerifiedIndex(deps(), reg);
    expect(idx.sequence).toBe(5);
    expect(getRegistry(fixture.db, "main")?.lastFetchedAt).toBe(1000);
  });

  test("higher sequence advances the stored sequence", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(9))));
    await fetchVerifiedIndex(deps(), pinned(url, 5));
    expect(getRegistry(fixture.db, "main")?.lastSequence).toBe(9);
  });

  test("changed root key refuses and never re-pins", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(9, OTHER))));
    const reg = pinned(url, 5);
    await expect(fetchVerifiedIndex(deps(), reg)).rejects.toThrow("ERR_REGISTRY_ROOT_KEY_CHANGED");
    const after = getRegistry(fixture.db, "main");
    expect(after?.rootKey).toBe(ROOT_KEY);
    expect(after?.lastSequence).toBe(5);
  });

  test("a tampered index fails the pinned signature check", async () => {
    const bad = { ...signedIndex(9), generatedAt: "2026-10-19T00:00:00Z" };
    const url = serve(() => new Response(JSON.stringify(bad)));
    await expect(fetchVerifiedIndex(deps(), pinned(url, 5))).rejects.toThrow(
      "ERR_REGISTRY_SIGNATURE_INVALID",
    );
  });

  test("unpinned fetch self-verifies, accepts any key, and records nothing in the store", async () => {
    const url = serve(() => new Response(bytesOf(signedIndex(3, OTHER))));
    const idx = await fetchUnpinnedIndex(deps(), { name: "new", url });
    expect(idx.rootKey).toBe(encodeBase64(OTHER.publicKey));
    expect(ledgerCount()).toBe(1);

    const bad = { ...signedIndex(3, OTHER), sequence: 4 };
    const url2 = serve(() => new Response(JSON.stringify(bad)));
    await expect(fetchUnpinnedIndex(deps(), { name: "new", url: url2 })).rejects.toThrow(
      "ERR_REGISTRY_SIGNATURE_INVALID",
    );
  });
});

describe("fetchVerifiedIndex: the row changes during the fetch", () => {
  test("a registry removed while its index was in flight refuses ROOT_KEY_CHANGED", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(7))));
    const reg = pinned(url, 5);
    const d = deps({
      fetchFn: async (u, init) => {
        const res = await fetch(u, init);
        fixture.db.run("DELETE FROM extension_registry WHERE name = 'main'");
        return res;
      },
    });
    await expect(fetchVerifiedIndex(d, reg)).rejects.toThrow(
      /ERR_REGISTRY_ROOT_KEY_CHANGED.*removed or re-pinned/,
    );
    expect(getRegistry(fixture.db, "main")).toBeUndefined();
  });

  test("a registry re-pinned to another key while in flight refuses ROOT_KEY_CHANGED", async () => {
    const url = serve(() => new Response(JSON.stringify(signedIndex(7))));
    const reg = pinned(url, 5);
    const otherKey = encodeBase64(OTHER.publicKey);
    const d = deps({
      fetchFn: async (u, init) => {
        const res = await fetch(u, init);
        fixture.db.run("UPDATE extension_registry SET root_key = ? WHERE name = 'main'", [
          otherKey,
        ]);
        return res;
      },
    });
    await expect(fetchVerifiedIndex(d, reg)).rejects.toThrow("ERR_REGISTRY_ROOT_KEY_CHANGED");
    expect(getRegistry(fixture.db, "main")?.rootKey).toBe(otherKey);
    expect(getRegistry(fixture.db, "main")?.lastSequence).toBe(5);
  });
});

describe("fetchVerifiedIndex: equivocation", () => {
  // A and B share sequence 3 and the root key but differ in content: a force-pushed gh-pages.
  const A = signedIndex(3);
  const B = signedIndex(3, KEYPAIR, "2026-10-30T00:00:00Z");

  function serving(initial: RegistryIndex): { url: string; set(i: RegistryIndex): void } {
    let current = initial;
    const url = serve(() => new Response(JSON.stringify(current)));
    return { url, set: (i) => (current = i) };
  }

  test("the same document again is accepted; different content at that sequence is refused", async () => {
    const s = serving(A);
    pinned(s.url, 2);
    await fetchVerifiedIndex(deps(), getRegistry(fixture.db, "main") ?? pinned(s.url));
    expect(getRegistry(fixture.db, "main")?.lastIndexSha256).toBe(registryIndexDigest(A));
    const again = await fetchVerifiedIndex(
      deps(),
      getRegistry(fixture.db, "main") ?? pinned(s.url),
    );
    expect(again.sequence).toBe(3);
    s.set(B);
    await expect(
      fetchVerifiedIndex(deps(), getRegistry(fixture.db, "main") ?? pinned(s.url)),
    ).rejects.toThrow("ERR_REGISTRY_EQUIVOCATION");
    expect(getRegistry(fixture.db, "main")?.lastIndexSha256).toBe(registryIndexDigest(A));
    s.set(signedIndex(4));
    expect(
      (await fetchVerifiedIndex(deps(), getRegistry(fixture.db, "main") ?? pinned(s.url))).sequence,
    ).toBe(4);
  });

  test("a row from before V76 (no hash) adopts the first document at its sequence", async () => {
    const s = serving(B);
    const reg = pinned(s.url, 3);
    expect(reg.lastIndexSha256).toBeNull();
    await fetchVerifiedIndex(deps(), reg);
    expect(getRegistry(fixture.db, "main")?.lastIndexSha256).toBe(registryIndexDigest(B));
  });

  test("a stale snapshot loses the race to a fetch that recorded other content", async () => {
    const s = serving(B);
    const stale = pinned(s.url, 3);
    const d = deps({
      fetchFn: async (u, init) => {
        const res = await fetch(u, init);
        fixture.db.run("UPDATE extension_registry SET last_index_sha256 = ? WHERE name = 'main'", [
          registryIndexDigest(A),
        ]);
        return res;
      },
    });
    await expect(fetchVerifiedIndex(d, stale)).rejects.toThrow("ERR_REGISTRY_EQUIVOCATION");
    expect(getRegistry(fixture.db, "main")?.lastIndexSha256).toBe(registryIndexDigest(A));
  });
});

describe("fetchVerifiedIndex: trust statements in the index", () => {
  const ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

  async function rootRevoke(): Promise<TrustStatement> {
    return signTrustStatement(
      {
        kind: "key.revoke",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: ROOT_KEY,
        publisherId: "acme",
        keyFingerprint: "0".repeat(32),
        reason: "leaked",
      },
      ROOT_SEED,
    );
  }

  function indexWith(
    sequence: number,
    statements: unknown,
    extensions: RegistryIndex["extensions"] = {},
  ): RegistryIndex {
    const base = {
      format: 1 as const,
      rootKey: ROOT_KEY,
      sequence,
      generatedAt: "2026-10-18T12:00:00Z",
      extensions,
      statements,
    };
    const sig = nacl.sign.detached(registryIndexSigningBytes(base), KEYPAIR.secretKey);
    return { ...base, signature: encodeBase64(sig) };
  }

  test("newly stored statements reach the enforcement hook once; a re-fetch reports nothing", async () => {
    const s = await rootRevoke();
    const idx = indexWith(6, [s]);
    const url = serve(() => new Response(JSON.stringify(idx)));
    const seen: string[][] = [];
    const withHook = {
      ...deps(),
      onTrustRecorded: (ids: readonly string[]) => void seen.push([...ids]),
    };
    await fetchVerifiedIndex(withHook, pinned(url, 5));
    expect(seen).toEqual([[trustStatementId(s)]]);
    await fetchVerifiedIndex(withHook, getRegistry(fixture.db, "main") ?? pinned(url, 5));
    expect(seen).toHaveLength(1);
  });

  test("a throwing hook never fails the fetch", async () => {
    const idx = indexWith(6, [await rootRevoke()]);
    const url = serve(() => new Response(JSON.stringify(idx)));
    const out = await fetchVerifiedIndex(
      {
        ...deps(),
        onTrustRecorded: () => {
          throw new Error("hook");
        },
      },
      pinned(url, 5),
    );
    expect(out.sequence).toBe(6);
  });

  test("a root-signed revocation in a pinned index is stored, scoped to that registry", async () => {
    const idx = indexWith(6, [await rootRevoke()]);
    const url = serve(() => new Response(JSON.stringify(idx)));
    await fetchVerifiedIndex(deps(), pinned(url, 5));
    expect(trustStoreCounts(fixture.db).revocations).toBe(1);
    expect(
      fixture.db.query("SELECT signer_role, scope_registry, source FROM trust_statement").get(),
    ).toEqual({ signer_role: "registry", scope_registry: "main", source: "registry:main" });
  });

  test("a hostile statements field does not fail the fetch", async () => {
    const url = serve(() => new Response(JSON.stringify(indexWith(6, "not a list"))));
    const idx = await fetchVerifiedIndex(deps(), pinned(url, 5));
    expect(idx.sequence).toBe(6);
    expect(trustStoreCounts(fixture.db).revocations).toBe(0);
  });

  test("after the entry moved to a rotated key, a revocation of the OLD key is still stored (R4 on clients)", async () => {
    const k1 = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(61));
    const k2 = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(62));
    const k1Key = encodeBase64(k1.publicKey);
    const k2Key = encodeBase64(k2.publicKey);
    const seed1 = new Uint8Array(32).fill(61);
    const rotation = await signTrustStatement(
      {
        kind: "key.rotate",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: k1Key,
        publisherId: "acme",
        fromKey: k1Key,
        toKey: k2Key,
      },
      seed1,
    );
    const revocation = await signTrustStatement(
      {
        kind: "key.revoke",
        issuedAt: "2026-10-26T13:00:00Z",
        signerKey: k1Key,
        publisherId: "acme",
        keyFingerprint: publisherKeyFingerprint(k1Key),
        reason: "leaked after the rotation",
      },
      seed1,
    );
    const hex = "a".repeat(64);
    const extensions = {
      "acme/tool": {
        publisher: { id: "acme", key: k2Key },
        versions: {
          "2.0.0": {
            channel: "stable" as const,
            name: "Tool",
            manifest: "extensions/acme/tool/2.0.0/manifest.json",
            manifestSha256: hex,
            package: "extensions/acme/tool/2.0.0/package.tgz",
            packageSha256: hex,
            packageSizeBytes: 1,
            entryHash: hex,
            publishedAt: "2026-10-26T12:00:00Z",
          },
        },
      },
    };
    const url = serve(
      () => new Response(JSON.stringify(indexWith(6, [rotation, revocation], extensions))),
    );
    await fetchVerifiedIndex(deps(), pinned(url, 5));
    expect(trustStoreCounts(fixture.db).revocations).toBe(1);
  });

  test("an unpinned fetch (registry add) stores no statement", async () => {
    const idx = indexWith(3, [await rootRevoke()]);
    const url = serve(() => new Response(JSON.stringify(idx)));
    await fetchUnpinnedIndex(deps(), { name: "new", url });
    expect(trustStoreCounts(fixture.db).revocations).toBe(0);
  });
});
