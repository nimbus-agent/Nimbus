import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { isInstalledAsDependency } from "../automation/extension-store.ts";
import {
  buildMultiExtensionRegistry,
  buildTestRegistry,
} from "../extensions/registry/__fixtures__/build-test-registry.ts";
import { recordTrustStatements } from "../extensions/trust/trust-store.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { encodeBase64 } from "../util/base64.ts";
import { MockVault } from "../vault/mock.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import { dispatchRegistryRpc, type RegistryOwnerGate } from "./registry-rpc.ts";
import {
  FINGERPRINT,
  fetchBag,
  gateRecorder,
  ROOT_KEY,
  setupRegistryRpcTests,
} from "./testing/registry-rpc.test-helpers.ts";

const scene = setupRegistryRpcTests();
const { call, pin } = scene;

describe("registry.install", () => {
  const events: Array<{ method: string; params: Record<string, unknown> }> = [];
  let extensionsDir: string;

  beforeEach(() => {
    events.length = 0;
    setGatewayEventBroadcast((method, params) => events.push({ method, params }));
    extensionsDir = join(scene.tmp, "installed");
  });

  afterEach(() => {
    setGatewayEventBroadcast(undefined);
  });

  const install = (params: unknown, gate: RegistryOwnerGate | undefined) =>
    dispatchRegistryRpc({
      method: "registry.install",
      params,
      db: scene.db,
      fetch: fetchBag(),
      extensionsDir,
      vault: new MockVault(),
      ...(gate === undefined ? {} : { ownerGate: gate }),
    });

  test("registry.install emits extension.stateChanged on success and on failure", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const g = gateRecorder(true);
    const out = await install({ id: "acme.tool" }, g.gate);
    expect(out).toMatchObject({
      kind: "hit",
      value: { id: "acme.tool", version: "1.0.0", sourceRegistry: "main" },
    });
    expect(g.asked).toHaveLength(1);
    expect(g.asked[0]).toMatchObject({
      type: "extension.install",
      payload: { sourceRegistry: "main", rootFingerprint: FINGERPRINT },
    });
    expect(events.at(-1)).toMatchObject({
      method: "gateway.event",
      params: {
        kind: "extension.stateChanged",
        payload: { extensionId: "acme.tool", action: "install", ok: true },
      },
    });

    await expect(install({ id: "acme.tool" }, g.gate)).rejects.toThrow(
      "ERR_REGISTRY_ALREADY_INSTALLED",
    );
    expect(events.at(-1)).toMatchObject({
      params: {
        kind: "extension.stateChanged",
        payload: { extensionId: "acme.tool", action: "install", ok: false },
      },
    });
  });

  test("a registry install approval states reach and the file outcome from the evidence", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const g = gateRecorder(true);
    await dispatchRegistryRpc({
      method: "registry.install",
      params: { id: "acme.tool" },
      db: scene.db,
      fetch: fetchBag(),
      extensionsDir,
      vault: new MockVault(),
      ownerGate: g.gate,
      evidence: { homeDir: scene.tmp },
    });
    const payload = (g.asked[0] as { payload: Record<string, unknown> }).payload;
    expect(payload["networkReach"]).toBe("not known here (the sandbox is not available to ask)");
    expect(String(payload["fileAccess"])).toContain("reads none");
    expect("canRunHere" in payload).toBe(false);
  });

  test("registry.install returns the installed dependencies", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const out = await install({ id: "acme.tool" }, gateRecorder(true).gate);
    expect(out).toMatchObject({ kind: "hit", value: { id: "acme.tool", dependencies: [] } });
  });

  test("registry.install labels the root and each added dependency with its kind", async () => {
    runIndexedSchemaMigrations(scene.db, 79);
    const dir = join(scene.tmp, "reg");
    await buildMultiExtensionRegistry(dir, {
      "acme.pack": [{ version: "1.0.0", starterPack: true, dependsOn: { "acme.dep": "^1.0.0" } }],
      "acme.dep": [{ version: "1.0.0" }],
    });
    pin("main", dir);
    const out = (await install({ id: "acme.pack" }, gateRecorder(true).gate)) as {
      value: { kind: string; dependencies: Array<{ id: string; kind: string }> };
    };
    expect(out.value.kind).toBe("starter-pack");
    expect(out.value.dependencies).toMatchObject([{ id: "acme.dep", kind: "extension" }]);
  });

  test("registry.install names a rollback that left packages behind, and warns it", async () => {
    runIndexedSchemaMigrations(scene.db, 78);
    const dir = join(scene.tmp, "reg");
    await buildMultiExtensionRegistry(dir, {
      "acme.tool": [{ version: "1.0.0", dependsOn: { "acme.dep": "^1.0.0" } }],
      "acme.dep": [{ version: "1.0.0" }],
    });
    pin("main", dir);
    // The plan's edge write fails after both rows commit, and so does each rollback edge clear.
    scene.db.run("DROP TABLE extension_dependency");
    const warned: unknown[] = [];
    let err: unknown;
    try {
      await dispatchRegistryRpc({
        method: "registry.install",
        params: { id: "acme.tool" },
        db: scene.db,
        fetch: fetchBag(),
        extensionsDir,
        vault: new MockVault(),
        ownerGate: gateRecorder(true).gate,
        logger: { warn: (...args: unknown[]) => void warned.push(args) },
      });
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toEndWith(" (rollback incomplete: acme.tool, acme.dep)");
    expect(warned).toHaveLength(1);
    expect(events.at(-1)?.params).toMatchObject({
      payload: { ok: false, error: (err as Error).message },
    });
  });

  test("registry.install reports the plan's connector requirements", async () => {
    runIndexedSchemaMigrations(scene.db, 78);
    const dir = join(scene.tmp, "reg");
    await buildMultiExtensionRegistry(dir, {
      "acme.tool": [
        {
          version: "1.0.0",
          dependsOn: { "acme.dep": "^1.0.0" },
          requires: { connectors: ["github"] },
        },
      ],
      "acme.dep": [{ version: "1.0.0", requires: { connectors: ["slack"] } }],
    });
    pin("main", dir);
    const g = gateRecorder(true);
    const out = (await install({ id: "acme.tool" }, g.gate)) as {
      value: {
        dependencies: Array<{ id: string }>;
        connectorRequirements: Array<{ connector: string; state: string; requiredBy: string[] }>;
      };
    };
    expect(out.value.dependencies.map((d) => d.id)).toEqual(["acme.dep"]);
    expect(
      out.value.connectorRequirements.map((r) => [r.connector, r.state, r.requiredBy]),
    ).toEqual([
      ["github", "not_connected", ["acme.tool"]],
      ["slack", "not_connected", ["acme.dep"]],
    ]);
    // The approval named them too, before anything was installed.
    const payload = (g.asked[0] as { payload: Record<string, unknown> }).payload;
    expect(payload["planText"]).toContain(
      [
        "Needs:",
        "  github: not connected — run: nimbus connector auth github --token <token>",
        "  slack: not connected — run: nimbus connector auth slack",
      ].join("\n"),
    );
  });

  test("registry.install of an installed dependency promotes it without asking", async () => {
    runIndexedSchemaMigrations(scene.db, 79);
    const dir = join(scene.tmp, "reg");
    await buildMultiExtensionRegistry(dir, {
      "acme.tool": [{ version: "1.0.0", dependsOn: { "acme.dep": "^1.0.0" } }],
      "acme.dep": [{ version: "1.0.0" }],
    });
    pin("main", dir);
    const g = gateRecorder(true);
    await install({ id: "acme.tool" }, g.gate);
    expect(isInstalledAsDependency(scene.db, "acme.dep")).toBe(true);
    events.length = 0;
    const out = await install({ id: "acme.dep" }, g.gate);
    expect(out).toEqual({
      kind: "hit",
      value: {
        id: "acme.dep",
        version: "1.0.0",
        promoted: true,
        sourceRegistry: "main",
        channel: "stable",
      },
    });
    expect(g.asked).toHaveLength(1);
    expect(isInstalledAsDependency(scene.db, "acme.dep")).toBe(false);
    // Nothing was installed, so no install event is reported.
    expect(events.filter((e) => e.params["kind"] === "extension.stateChanged")).toEqual([]);
  });

  test("a failing requirement computation never fails a registry install", async () => {
    runIndexedSchemaMigrations(scene.db, 78);
    const dir = join(scene.tmp, "reg");
    await buildMultiExtensionRegistry(dir, {
      "acme.tool": [
        {
          version: "1.0.0",
          dependsOn: { "acme.dep": "^1.0.0" },
          requires: { connectors: ["github"] },
        },
      ],
      "acme.dep": [{ version: "1.0.0", requires: { connectors: ["slack"] } }],
    });
    pin("main", dir);
    const g = gateRecorder(true);
    const out = (await dispatchRegistryRpc({
      method: "registry.install",
      params: { id: "acme.tool" },
      db: scene.db,
      fetch: fetchBag(),
      extensionsDir,
      vault: new MockVault(),
      ownerGate: g.gate,
      requirementStatuses: () => Promise.reject(new Error("requirements unavailable")),
    })) as { value: Record<string, unknown> };
    expect(out.value["id"]).toBe("acme.tool");
    expect("connectorRequirements" in out.value).toBe(false);
    // The approval was asked without requirements and without a Needs block.
    const payload = (g.asked[0] as { payload: Record<string, unknown> }).payload;
    expect("connectorRequirements" in payload).toBe(false);
    expect(payload["planText"]).not.toContain("Needs:");
    // Reported as the success it is, never as a failed install.
    const installEvents = events.filter((e) => e.params["kind"] === "extension.stateChanged");
    expect(installEvents.map((e) => (e.params["payload"] as { ok: boolean }).ok)).toEqual([true]);
  });

  test("a trust feed that cannot be refreshed first is disclosed in the install prompt", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const g = gateRecorder(true);
    let refreshed = 0;
    await dispatchRegistryRpc({
      method: "registry.install",
      params: { id: "acme.tool" },
      db: scene.db,
      fetch: fetchBag(),
      extensionsDir,
      vault: new MockVault(),
      ownerGate: g.gate,
      trustFeed: {
        config: { url: "https://trust.example/", rootKey: ROOT_KEY },
        refreshNow: () => {
          refreshed++;
          return Promise.resolve({
            status: "refused",
            code: "ERR_REGISTRY_UNREACHABLE",
            detail: "x",
          });
        },
      },
    });
    expect(refreshed).toBe(1);
    const payload = (g.asked[0] as { payload: Record<string, unknown> }).payload;
    expect(payload["trustFeedNote"]).toContain("the trust feed could not be refreshed");
  });

  test("a blocked install is a registry-class refusal (-32000) carrying its code", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 61);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: "acme.tool",
        publisherId: "acme",
        versions: "*",
        reason: "malware",
      },
      seed,
    );
    recordTrustStatements(scene.db, [s], { kind: "feed", nimbusRootKey: nimbusKey }, 1);
    const err = await install({ id: "acme.tool" }, gateRecorder(true).gate).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ rpcCode: -32000 });
    expect((err as Error).message).toMatch(/^ERR_EXTENSION_TAKEN_DOWN:/);
  });

  test("acceptPublisherKey must be a fingerprint, checked before anything runs", async () => {
    for (const bad of ["nope", 7, "A".repeat(32)]) {
      await expect(
        install({ id: "acme.tool", acceptPublisherKey: bad }, gateRecorder(true).gate),
      ).rejects.toThrow("ERR_INVALID_PARAMS");
    }
  });

  test("with no trust feed configured the prompt carries no note", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const g = gateRecorder(true);
    await install({ id: "acme.tool" }, g.gate);
    expect((g.asked[0] as { payload: Record<string, unknown> }).payload).not.toHaveProperty(
      "trustFeedNote",
    );
  });

  test("a denied approval is an internal-class error and installs nothing", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    await expect(install({ id: "acme.tool" }, gateRecorder(false).gate)).rejects.toMatchObject({
      rpcCode: -32603,
    });
  });

  test("it refuses without the owner gate, and rejects a bad channel before anything runs", async () => {
    await expect(install({ id: "acme.tool" }, undefined)).rejects.toThrow("HITL gate");
    await expect(
      install({ id: "acme.tool", channel: "nightly" }, gateRecorder(true).gate),
    ).rejects.toThrow("ERR_INVALID_PARAMS");
  });
});

describe("registry.cloneSource", () => {
  test("routes, returns the verified package's reply and stages the archive under cloneStagingDir", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const cloneStagingDir = join(scene.tmp, "data", "registry-clone-staging");
    const out = (await dispatchRegistryRpc({
      method: "registry.cloneSource",
      params: { id: "acme.tool" },
      db: scene.db,
      fetch: fetchBag(),
      cloneStagingDir,
    })) as { kind: string; value: { archivePath: string; packageSha256: string } };
    expect(out).toMatchObject({
      kind: "hit",
      value: { id: "acme.tool", version: "1.0.0", channel: "stable", registry: "main" },
    });
    expect(out.value.archivePath.startsWith(cloneStagingDir)).toBe(true);
    const digest = createHash("sha256").update(readFileSync(out.value.archivePath)).digest("hex");
    expect(digest).toBe(out.value.packageSha256);
  });

  test("refreshes the trust feed first: a takedown only the feed carries refuses the clone", async () => {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, { id: "acme.tool", versions: [{ version: "1.0.0" }] });
    pin("main", dir);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 61);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const takedown = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: "acme.tool",
        publisherId: "acme",
        versions: "*",
        reason: "malware",
      },
      seed,
    );
    const cloneStagingDir = join(scene.tmp, "staging");
    let refreshed = 0;
    const err = await dispatchRegistryRpc({
      method: "registry.cloneSource",
      params: { id: "acme.tool" },
      db: scene.db,
      fetch: fetchBag(),
      cloneStagingDir,
      trustFeed: {
        config: { url: "https://trust.example/", rootKey: nimbusKey },
        // The feed's refresh is the only thing that stores the takedown.
        refreshNow: () => {
          refreshed++;
          recordTrustStatements(
            scene.db,
            [takedown],
            { kind: "feed", nimbusRootKey: nimbusKey },
            1,
          );
          return Promise.resolve({ status: "unchanged", sequence: 1 });
        },
      },
    }).catch((e: unknown) => e);
    expect(refreshed).toBe(1);
    expect(err).toMatchObject({ rpcCode: -32000 });
    expect((err as Error).message).toMatch(/^ERR_EXTENSION_TAKEN_DOWN:/);
    expect(readdirSync(cloneStagingDir)).toEqual([]);
  });

  test("refuses without a clone staging directory", async () => {
    await expect(call("registry.cloneSource", { id: "acme.tool" })).rejects.toThrow(
      "Gateway has no data directory for clone staging",
    );
  });

  test("refuses a missing id as invalid params", async () => {
    await expect(
      dispatchRegistryRpc({
        method: "registry.cloneSource",
        params: {},
        db: scene.db,
        fetch: fetchBag(),
        cloneStagingDir: join(scene.tmp, "staging"),
      }),
    ).rejects.toThrow("ERR_INVALID_PARAMS");
  });
});
