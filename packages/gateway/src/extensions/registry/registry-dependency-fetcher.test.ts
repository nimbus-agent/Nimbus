import { describe, expect, test } from "bun:test";
import {
  publisherKeyFingerprint,
  RegistryError,
  signTrustStatement,
} from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { encodeBase64 } from "../../util/base64.ts";
import { DependencyConflictError, OfflineDependencyResolutionError } from "../dependency-errors.ts";
import { sourceKey } from "../dependency-types.ts";
import { writePublisherKey } from "../publisher-keys.ts";
import { recordTrustStatements } from "../trust/trust-store.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import { createRegistryDependencyResolver } from "./registry-dependency-fetcher.ts";
import { getRegistry } from "./registry-store.ts";
import {
  ONE,
  ROOT_ID,
  rejectionOf,
  rootNeeding,
  setupRegistryDependencyFetcherTests,
  solve,
} from "./testing/registry-dependency-fetcher.test-helpers.ts";

const fixture = setupRegistryDependencyFetcherTests();
const { addRegistry, deps, ledger, resolverFor } = fixture;

describe("createRegistryDependencyResolver (phase 1: verified manifests)", () => {
  test("nothing is read for a package with no dependencies", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    const plan = await solve(r, rootNeeding(undefined));
    expect(plan.nodes.map((n) => n.id)).toEqual([ROOT_ID]);
    expect(ledger()).toBe(0);
  });

  test("an installed same-source dependency is read from disk", async () => {
    await addRegistry("main", { "com.dep": ONE });
    await installFromRegistry(deps(), { id: "com.dep" });
    const before = { manifest: ledger("registry.manifest"), all: ledger() };
    const r = resolverFor("main");
    const source = sourceKey("main", publisherKeyFingerprint(fixture.rootKey));
    const plan = await solve(
      r,
      rootNeeding({ "com.dep": { range: "^1.0.0" } }),
      new Map([["com.dep", { version: "1.0.0", source }]]),
    );
    expect(plan.nodes.find((n) => n.id === "com.dep")).toMatchObject({
      version: "1.0.0",
      newlyInstalled: false,
      source,
    });
    expect(ledger("registry.manifest")).toBe(before.manifest);
    expect(ledger()).toBe(before.all);
    expect(r.verified("com.dep", "1.0.0")).toBeUndefined();
  });

  test("readRootIndex shares the read a plan made for a dependency: no second fetch", async () => {
    await addRegistry("main", { "com.a": ONE });
    const r = resolverFor("main");
    await solve(r, rootNeeding({ "com.a": { range: "^1.0.0" } }));
    const afterPlan = { calls: fixture.fetchCalls, rows: ledger("registry.index") };
    expect(afterPlan.rows).toBe(1);
    const index = await r.readRootIndex();
    expect(Object.keys(index.extensions)).toEqual(["com.a"]);
    await r.readRootIndex();
    expect(fixture.fetchCalls).toBe(afterPlan.calls);
    expect(ledger("registry.index")).toBe(1);
  });

  test("readRootIndex read first is the read the plan then uses", async () => {
    await addRegistry("main", { "com.a": ONE });
    const r = resolverFor("main");
    await r.readRootIndex();
    const afterRead = fixture.fetchCalls;
    await solve(r, rootNeeding({ "com.a": { range: "^1.0.0" } }));
    expect(ledger("registry.index")).toBe(1);
    // the plan's own manifest fetch is the only request added
    expect(fixture.fetchCalls).toBeGreaterThan(afterRead);
  });

  test("each registry's index is read once per resolve", async () => {
    await addRegistry("main", { "com.a": ONE, "com.b": ONE });
    const r = resolverFor("main");
    const plan = await solve(
      r,
      rootNeeding({ "com.a": { range: "^1.0.0" }, "com.b": { range: "^1.0.0" } }),
    );
    expect(plan.nodes.map((n) => n.id).sort()).toEqual([ROOT_ID, "com.a", "com.b"].sort());
    expect(ledger("registry.index")).toBe(1);
    expect(ledger("registry.manifest")).toBe(2);
    expect(r.verified("com.a", "1.0.0")?.reg.name).toBe("main");
    expect(r.verified("com.b", "1.0.0")?.publisherKey).toBeString();
  });

  test("the root's already-verified index is reused, not read again", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const reg = getRegistry(fixture.db, "main");
    if (reg === undefined) throw new Error("no registry");
    const { fetchVerifiedIndex } = await import("./registry-fetch.ts");
    const index = await fetchVerifiedIndex({ ...deps().fetch, db: fixture.db }, reg);
    const after = ledger("registry.index");
    const r = createRegistryDependencyResolver(deps(), { reg, channel: "stable", index });
    await solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } }));
    expect(ledger("registry.index")).toBe(after);
  });

  test("a dependency naming another added registry is fetched from it", async () => {
    await addRegistry("main", { "com.unrelated": ONE });
    await addRegistry("other", { "com.dep": ONE });
    const r = resolverFor("main");
    const plan = await solve(
      r,
      rootNeeding({ "com.dep": { range: "^1.0.0", registry: "https://other.test/" } }),
    );
    const dep = plan.nodes.find((n) => n.id === "com.dep");
    expect(dep?.source).toBe(sourceKey("other", publisherKeyFingerprint(fixture.rootKey)));
    expect(r.verified("com.dep", "1.0.0")?.reg.name).toBe("other");
  });

  test("a beta-only dependency of a stable install is unsatisfiable", async () => {
    await addRegistry("main", { "com.dep": [{ version: "2.0.0", channel: "beta" }] });
    const stable = resolverFor("main");
    expect(await stable.fetcher.listVersions("com.dep", stable.rootSource)).toEqual([]);
    const e = await rejectionOf(solve(stable, rootNeeding({ "com.dep": { range: "^2.0.0" } })));
    expect(e).toBeInstanceOf(DependencyConflictError);
    const beta = resolverFor("main", "beta");
    expect(await beta.fetcher.listVersions("com.dep", beta.rootSource)).toEqual(["2.0.0"]);
  });

  test("an id the registry does not carry lists no versions", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    expect(await r.fetcher.listVersions("com.absent", r.rootSource)).toEqual([]);
  });

  test("a taken-down dependency version falls back to the clean one below it", async () => {
    await addRegistry("main", { "com.dep": [{ version: "1.0.9" }, { version: "1.1.0" }] });
    const NIMBUS_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 70);
    const NIMBUS_KEY = encodeBase64(nacl.sign.keyPair.fromSeed(NIMBUS_SEED).publicKey);
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: NIMBUS_KEY,
        extensionId: "com.dep",
        publisherId: "acme",
        versions: ["1.1.0"],
        reason: "malware",
      },
      NIMBUS_SEED,
    );
    recordTrustStatements(fixture.db, [s], { kind: "feed", nimbusRootKey: NIMBUS_KEY }, 1);
    const r = resolverFor("main");
    expect(await r.fetcher.listVersions("com.dep", r.rootSource)).toEqual(["1.0.9"]);
    const plan = await solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } }));
    expect(plan.nodes.find((n) => n.id === "com.dep")?.version).toBe("1.0.9");
    expect(ledger("registry.manifest")).toBe(1);
  });

  test("a dependency manifest that fails its signature is refused before staging", async () => {
    await addRegistry("main", { "com.dep": ONE }, { badManifestSignature: true });
    const r = resolverFor("main");
    const e = await rejectionOf(solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } })));
    // A security refusal, never reported as "you are offline".
    expect(e).not.toBeInstanceOf(OfflineDependencyResolutionError);
    expect(e).toBeInstanceOf(RegistryError);
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_SIGNATURE_INVALID");
    expect(r.verified("com.dep", "1.0.0")).toBeUndefined();
    expect(ledger("registry.package")).toBe(0);
  });

  test("a dependency whose publisher key conflicts with the Vault is refused", async () => {
    await addRegistry("main", { "com.dep": ONE });
    await writePublisherKey(
      fixture.vault,
      "acme",
      nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9)).publicKey,
    );
    const r = resolverFor("main");
    const e = await rejectionOf(solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } })));
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT");
    expect(r.verified("com.dep", "1.0.0")).toBeUndefined();
  });

  test("a pack can be a dependency", async () => {
    await addRegistry("main", {
      "com.dep": [{ version: "1.0.0", starterPack: true, dependsOn: { "com.leaf": "^1.0.0" } }],
      "com.leaf": ONE,
    });
    const r = resolverFor("main");
    const plan = await solve(r, rootNeeding({ "com.dep": { range: "^1.0.0" } }));
    // Topological: the pack's member, then the pack, then the root that needs it.
    expect(plan.nodes.map((n) => n.id)).toEqual(["com.leaf", "com.dep", ROOT_ID]);
    expect(r.verified("com.dep", "1.0.0")?.manifest.kind).toBe("starter-pack");
    expect(r.verified("com.leaf", "1.0.0")).toBeDefined();
  });
});

describe("createRegistryDependencyResolver (sources it did not meet itself)", () => {
  test("a local-folder node names no registry and lists no versions", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    expect(r.fetcher.targetSource(null, "com.dep", { range: "^1.0.0" })).toBeNull();
    expect(await r.fetcher.listVersions("com.dep", null)).toEqual([]);
    const e = await rejectionOf(r.fetcher.fetchManifest("com.dep", "1.0.0", null));
    expect((e as RegistryError).code).toBe("ERR_DEPENDENCY_SOURCE_MISMATCH");
    expect(ledger()).toBe(0);
  });

  test("an installed node's recorded registry is looked up by name and fingerprint", async () => {
    await addRegistry("main", { "com.unrelated": ONE });
    await addRegistry("other", { "com.dep": ONE });
    const otherSource = sourceKey("other", publisherKeyFingerprint(fixture.rootKey));
    const r = resolverFor("main");
    expect(r.registryUrl(otherSource)).toBeNull();
    expect(await r.fetcher.listVersions("com.dep", otherSource)).toEqual(["1.0.0"]);
    expect(r.registryUrl(otherSource)).toBe("https://other.test/");
  });

  test("a recorded registry that was removed or re-pinned is refused", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    for (const source of [sourceKey("gone", "ab".repeat(32)), sourceKey("main", "cd".repeat(32))]) {
      const e = await rejectionOf(r.fetcher.listVersions("com.dep", source));
      expect((e as RegistryError).code).toBe("ERR_DEPENDENCY_SOURCE_MISMATCH");
    }
  });

  test("a version the index does not list is not found", async () => {
    await addRegistry("main", { "com.dep": ONE });
    const r = resolverFor("main");
    const e = await rejectionOf(r.fetcher.fetchManifest("com.dep", "9.9.9", r.rootSource));
    expect((e as RegistryError).code).toBe("ERR_REGISTRY_VERSION_NOT_FOUND");
  });
});
