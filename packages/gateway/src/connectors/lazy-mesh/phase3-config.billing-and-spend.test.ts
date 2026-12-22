import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  buildPhase3Servers,
  phase3AddMercuryMcp,
  phase3AddRampMcp,
  phase3AddStripeMcp,
  phase3AddVantageMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddStripeMcp", () => {
  test("no-op without stripe.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStripeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stripe"]).toBeUndefined();
  });

  test("no-op when stripe.api_key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("stripe.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStripeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stripe"]).toBeUndefined();
  });

  test("spawns with STRIPE_API_KEY set + api.stripe.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("stripe.api_key", "sk_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStripeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["stripe"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.stripe.com");
    expect(spec.env?.["STRIPE_API_KEY"]).toBe("sk_test_token");
  });
});

describe("phase3AddMercuryMcp", () => {
  test("no-op without mercury.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMercuryMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mercury"]).toBeUndefined();
  });

  test("no-op when mercury.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("mercury.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMercuryMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mercury"]).toBeUndefined();
  });

  test("spawns with MERCURY_TOKEN set + api.mercury.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("mercury.token", "mercury_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMercuryMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["mercury"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.mercury.com");
    expect(spec.env?.["MERCURY_TOKEN"]).toBe("mercury_test_token");
  });
});

describe("phase3AddRampMcp", () => {
  test("no-op without either ramp key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRampMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["ramp"]).toBeUndefined();
  });

  test("no-op when only ramp.client_id is set (secret required)", async () => {
    const vault = createMockVault();
    await vault.set("ramp.client_id", "cid_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRampMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["ramp"]).toBeUndefined();
  });

  test("no-op when only ramp.client_secret is set (client id required)", async () => {
    const vault = createMockVault();
    await vault.set("ramp.client_secret", "csecret_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRampMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["ramp"]).toBeUndefined();
  });

  test("no-op when either key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("ramp.client_id", "cid_test");
    await vault.set("ramp.client_secret", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRampMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["ramp"]).toBeUndefined();
  });

  test("spawns with both env vars set + api.ramp.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("ramp.client_id", "cid_test");
    await vault.set("ramp.client_secret", "csecret_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRampMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["ramp"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.ramp.com");
    expect(spec.env?.["RAMP_CLIENT_ID"]).toBe("cid_test");
    expect(spec.env?.["RAMP_CLIENT_SECRET"]).toBe("csecret_test");
  });
});

describe("phase3AddVantageMcp", () => {
  test("no-op without vantage.api_token", async () => {
    const vault = createMockVault();
    await vault.set("vantage.group_by", "service");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVantageMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vantage"]).toBeUndefined();
  });

  test("no-op when vantage.api_token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("vantage.api_token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVantageMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vantage"]).toBeUndefined();
  });

  test("spawns sandboxed with VANTAGE_API_TOKEN and api.vantage.sh, and no option env when none is stored", async () => {
    const vault = createMockVault();
    await vault.set("vantage.api_token", "vantage-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVantageMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vantage"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.vantage.sh");
    expect(spec.env?.["VANTAGE_API_TOKEN"]).toBe("vantage-test-token");
    expect(spec.env?.["VANTAGE_COST_REPORT_TOKEN"]).toBeUndefined();
    expect(spec.env?.["VANTAGE_WORKSPACE_TOKEN"]).toBeUndefined();
    expect(spec.env?.["VANTAGE_GROUP_BY"]).toBeUndefined();
    expect(readSandboxPolicy(spec).permissions.network).toEqual(["api.vantage.sh"]);
  });

  test("the optional env vars appear only when stored", async () => {
    const vault = createMockVault();
    await vault.set("vantage.api_token", "vantage-test-token");
    await vault.set("vantage.cost_report_token", "rprt_abc");
    await vault.set("vantage.workspace_token", "  ");
    await vault.set("vantage.group_by", "provider,service");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVantageMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vantage"];
    expect(spec?.env?.["VANTAGE_COST_REPORT_TOKEN"]).toBe("rprt_abc");
    expect(spec?.env?.["VANTAGE_WORKSPACE_TOKEN"]).toBeUndefined();
    expect(spec?.env?.["VANTAGE_GROUP_BY"]).toBe("provider,service");
  });

  test("the token never appears in the sandbox policy that rides in the spec", async () => {
    const vault = createMockVault();
    await vault.set("vantage.api_token", "vantage-secret-in-policy");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVantageMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vantage"]?.env?.["NIMBUS_SANDBOX_POLICY_JSON"]).not.toContain(
      "vantage-secret-in-policy",
    );
  });

  test("buildPhase3Servers registers it", async () => {
    const vault = createMockVault();
    await vault.set("vantage.api_token", "t");
    const servers = await buildPhase3Servers(vault, fixture.SANDBOX_CWD);
    expect(servers["vantage"]).toBeDefined();
  });
});
