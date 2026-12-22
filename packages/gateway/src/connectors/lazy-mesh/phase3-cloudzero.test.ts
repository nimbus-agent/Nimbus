// CloudZero (connectors 0.33.0, tools only): its sandbox manifest, its spawn and when it counts as
// configured. No syncable reads it (owner ruling 2026-12-22).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConnectorConfigured } from "../../sync/connector-configured.ts";
import { createMockVault } from "../../vault/mock.ts";
import { manifestForFirstParty } from "./first-party-manifests.ts";
import { buildPhase3Servers, phase3AddCloudzeroMcp } from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";

let SANDBOX_CWD: string;
beforeAll(() => {
  SANDBOX_CWD = mkdtempSync(join(tmpdir(), "nimbus-phase3-cloudzero-test-"));
});
afterAll(() => {
  rmSync(SANDBOX_CWD, { recursive: true, force: true });
});

function policyOf(spec: ServerSpec): {
  permissions: { network: string[]; filesystem: { read: string[]; write: string[] } };
  ownerConfiguredNetwork?: string[];
} {
  return JSON.parse(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}");
}

describe("cloudzero manifest", () => {
  test("the one vendor host, no wildcard, no filesystem, nothing owner-configured", () => {
    const m = manifestForFirstParty("cloudzero");
    expect(m.id).toBe("com.nimbus.cloudzero");
    expect(m.permissions.network).toEqual(["api.cloudzero.com"]);
    expect(m.permissions.filesystem).toEqual({ read: [], write: [] });
    expect(m.firstPartyWildcardHosts ?? []).toEqual([]);
    expect(m.ownerConfiguredNetwork ?? []).toEqual([]);
  });
});

describe("phase3AddCloudzeroMcp", () => {
  test("no-op without an API key, even with a test key; and for a whitespace key", async () => {
    for (const [key, value] of [
      ["cloudzero.test_key", "t"],
      ["cloudzero.api_key", "   "],
    ] as const) {
      const vault = createMockVault();
      await vault.set(key, value);
      const servers: Record<string, ServerSpec> = {};
      await phase3AddCloudzeroMcp(vault, servers, SANDBOX_CWD);
      expect(servers["cloudzero"], key).toBeUndefined();
    }
  });

  test("spawns sandboxed to api.cloudzero.com, with no test key env when none is stored", async () => {
    const vault = createMockVault();
    await vault.set("cloudzero.api_key", "cz-key-secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCloudzeroMcp(vault, servers, SANDBOX_CWD);
    const spec = servers["cloudzero"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.command).toBe(process.execPath);
    expect(spec.env?.["CLOUDZERO_API_KEY"]).toBe("cz-key-secret");
    expect(spec.env?.["CLOUDZERO_TEST_KEY"]).toBeUndefined();
    expect(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"]).not.toContain("cz-key-secret");
    const policy = policyOf(spec);
    expect(policy.permissions.network).toEqual(["api.cloudzero.com"]);
    expect(policy.permissions.filesystem).toEqual({ read: [], write: [] });
    expect(policy.ownerConfiguredNetwork ?? []).toEqual([]);
  });

  test("the test key reaches the child only when stored", async () => {
    const vault = createMockVault();
    await vault.set("cloudzero.api_key", "k");
    await vault.set("cloudzero.test_key", " sandbox-run ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCloudzeroMcp(vault, servers, SANDBOX_CWD);
    expect(servers["cloudzero"]?.env?.["CLOUDZERO_TEST_KEY"]).toBe("sandbox-run");
  });

  test("buildPhase3Servers registers it", async () => {
    const vault = createMockVault();
    await vault.set("cloudzero.api_key", "k");
    const servers = await buildPhase3Servers(vault, SANDBOX_CWD);
    expect(servers["cloudzero"]).toBeDefined();
  });
});

describe("cloudzero is configured by its API key alone", () => {
  test("a lone test key is NOT configured; the API key is", async () => {
    const lone = createMockVault();
    await lone.set("cloudzero.test_key", "x");
    expect(await isConnectorConfigured(lone, "cloudzero")).toBe(false);
    const keyed = createMockVault();
    await keyed.set("cloudzero.api_key", "k");
    expect(await isConnectorConfigured(keyed, "cloudzero")).toBe(true);
  });
});
