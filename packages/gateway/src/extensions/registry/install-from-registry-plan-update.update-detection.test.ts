import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { createAutoUpdateRuntime } from "../auto-update-init.ts";
import {
  buildMultiExtensionRegistry,
  type TestVersion,
} from "./__fixtures__/build-test-registry.ts";
import { installFromRegistry } from "./install-from-registry.ts";
import { insertRegistry } from "./registry-store.ts";
import {
  DEP,
  ROOT,
  setupInstallFromRegistryPlanUpdateTests,
} from "./testing/install-from-registry-plan-update.test-helpers.ts";

const fixture = setupInstallFromRegistryPlanUpdateTests();
const { ledger, addRegistry, fetchBag, deps } = fixture;

describe("update detection plans the update through the registries", () => {
  function runtime() {
    return createAutoUpdateRuntime({
      db: fixture.db,
      vault: fixture.vault,
      extensionsDir: join(fixture.tmp, "extensions"),
      dataDir: join(fixture.tmp, "data"),
      fetch: fetchBag(),
      intervalHours: 24,
    });
  }

  test("an update adding a fetchable dependency lists it as an added package, not a conflict", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.toVersion).toBe("1.2.0");
    expect(cached?.conflicts).toBeUndefined();
    expect(cached?.addedPackages).toEqual([
      { id: DEP, version: "1.0.0", registry: "main", registryUrl: "https://main.test/" },
    ]);
  });

  test("an update whose dependency names an unadded registry is a conflict naming the registry add command", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://elsewhere.test/" } },
        },
      ],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.addedPackages).toBeUndefined();
    expect(cached?.conflicts).toHaveLength(1);
    expect(cached?.conflicts?.[0]).toMatchObject({
      kind: "registry",
      code: "ERR_DEPENDENCY_REGISTRY_NOT_ADDED",
    });
    expect(cached?.conflicts?.[0]?.reason).toContain("ERR_DEPENDENCY_REGISTRY_NOT_ADDED");
    expect(cached?.conflicts?.[0]?.reason).toContain("nimbus registry add");
  });

  test("a dependent's range that excludes the new version is still a conflict", async () => {
    const USER = "com.example.user";
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0" }],
      [USER]: [{ version: "1.0.0", dependsOn: { [ROOT]: "~1.0.0" } }],
    });
    await installFromRegistry(deps(), { id: USER });
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.conflicts?.[0]).toMatchObject({
      kind: "unsatisfiable",
      id: ROOT,
      constraints: [{ from: USER, range: "~1.0.0" }],
    });
    expect(cached?.conflicts?.[0]?.reason).toContain("~1.0.0");
  });

  test("a new connector requirement is listed in addedRequirements", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0", requires: { connectors: ["github"] } },
        { version: "1.2.0", requires: { connectors: ["github", "slack"] } },
      ],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.conflicts).toBeUndefined();
    expect(cached?.addedPackages).toEqual([]);
    expect(cached?.addedRequirements).toEqual(["slack"]);
  });

  test("the source index read this tick is reused: one index request per registry per poll", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    const rt = runtime();
    const before = ledger("registry.index");
    await rt.deps.forcePoll();
    expect(rt.deps.cache.get(ROOT)?.addedPackages).toHaveLength(1);
    expect(ledger("registry.index") - before).toBe(1);
  });

  test("a dependency registry's index is read once per poll across every update, and again on the next poll", async () => {
    const ROOT2 = "com.example.root2";
    const viaLibs = { [DEP]: { range: "^1.0.0", registry: "https://libs.test/" } };
    await addRegistry("libs", { [DEP]: [{ version: "1.0.0" }] });
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: viaLibs }],
      [ROOT2]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: viaLibs }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    await installFromRegistry(deps(), { id: ROOT2, version: "1.0.0" });
    const rt = runtime();
    const before = ledger("registry.index");
    await rt.deps.forcePoll();
    for (const id of [ROOT, ROOT2]) {
      expect(rt.deps.cache.get(id)?.addedPackages).toMatchObject([{ id: DEP, registry: "libs" }]);
    }
    // main once (the detection's read, reused by both plans) and libs once (shared by both plans).
    expect(ledger("registry.index") - before).toBe(2);
    // Never across polls: the next poll reads both again.
    const second = ledger("registry.index");
    await rt.deps.forcePoll();
    expect(ledger("registry.index") - second).toBe(2);
  });

  test("an update whose signature failed is not planned: its dependency is never fetched", async () => {
    await addRegistry("main", {
      [ROOT]: [{ version: "1.0.0" }],
      [DEP]: [{ version: "1.0.0" }],
    });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    // Re-published (same root key, next sequence) with a 1.2.0 whose manifests are mis-signed.
    await addRegistryAgain("main", {
      [ROOT]: [{ version: "1.0.0" }, { version: "1.2.0", dependsOn: { [DEP]: "^1.0.0" } }],
      [DEP]: [{ version: "1.0.0" }],
    });
    const rt = runtime();
    const before = ledger("registry.manifest");
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.verificationStatus).toBe("signature_failed");
    expect(cached?.addedPackages).toBeUndefined();
    expect(cached?.conflicts).toBeUndefined();
    // The root's own manifest only: nothing was asked for the dependency.
    expect(ledger("registry.manifest") - before).toBe(1);
  });

  test("a dependency whose registry is unreachable is an offline conflict", async () => {
    await addRegistry("main", {
      [ROOT]: [
        { version: "1.0.0" },
        {
          version: "1.2.0",
          dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://other.test/" } },
        },
      ],
    });
    // Added, but every request to it answers 503.
    addUnservedRegistry("other");
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0", registry: "main" });
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.addedPackages).toBeUndefined();
    expect(cached?.conflicts).toEqual([
      {
        kind: "offline",
        id: DEP,
        parent: ROOT,
        reason: `offline_dependency_resolution:${DEP} (required by ${ROOT})`,
      },
    ]);
  });

  test("under air gap, a dependency from a remote registry is an air-gap conflict, never clean or offline", async () => {
    // The source registry is a local folder (it still answers under air gap); the dependency's
    // registry is remote, so the fetch layer refuses it with ERR_REGISTRY_AIR_GAP before any
    // request. That is a refusal reported as itself, not an unreachable registry.
    await addRegistry(
      "main",
      {
        [ROOT]: [
          { version: "1.0.0" },
          {
            version: "1.2.0",
            dependsOn: { [DEP]: { range: "^1.0.0", registry: "https://other.test/" } },
          },
        ],
      },
      { local: true },
    );
    await addRegistry("other", { [DEP]: [{ version: "1.0.0" }] });
    await installFromRegistry(deps(), { id: ROOT, version: "1.0.0" });
    fixture.airGapped = true;
    const rt = runtime();
    await rt.deps.forcePoll();
    const cached = rt.deps.cache.get(ROOT);
    expect(cached?.toVersion).toBe("1.2.0");
    expect(cached?.addedPackages).toBeUndefined();
    expect(cached?.conflicts?.map((c) => c.kind)).toEqual(["registry"]);
    expect(cached?.conflicts?.[0]).toMatchObject({
      kind: "registry",
      code: "ERR_REGISTRY_AIR_GAP",
    });
  });
});

/** Re-publishes `name`'s folder with mis-signed manifests (same root key, next index sequence). */
async function addRegistryAgain(name: string, exts: Record<string, TestVersion[]>): Promise<void> {
  await buildMultiExtensionRegistry(join(fixture.tmp, name), exts, { badManifestSignature: true });
}

/** An owner registry row whose URL nothing serves (the fake network answers 503). */
function addUnservedRegistry(name: string): void {
  insertRegistry(fixture.db, {
    name,
    url: `https://${name}.test/`,
    rootKey: fixture.rootKey,
    rootFingerprint: publisherKeyFingerprint(fixture.rootKey),
    lastSequence: 0,
    lastGeneratedAt: "2026-10-01T00:00:00Z",
    addedAt: 1,
    lastIndexSha256: null,
  });
}
