// CloudHealth and Flexera One (connectors 0.36.0): when their connectors start, with what, and the
// hosts each may reach; and that the model door can list the tools of all three new write services.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import {
  buildPhase3Servers,
  phase3AddCloudhealthMcp,
  phase3AddFlexeraMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";

let SANDBOX_CWD: string;
beforeAll(() => {
  SANDBOX_CWD = mkdtempSync(join(tmpdir(), "nimbus-phase3-cost-0-36-test-"));
});
afterAll(() => {
  rmSync(SANDBOX_CWD, { recursive: true, force: true });
});

type Adder = typeof phase3AddFlexeraMcp;

async function spawned(add: Adder, service: string, secrets: Record<string, string>) {
  const vault = createMockVault();
  for (const [key, value] of Object.entries(secrets)) await vault.set(`${service}.${key}`, value);
  const servers: Record<string, ServerSpec> = {};
  await add(vault, servers, SANDBOX_CWD);
  const env = servers[service]?.env;
  if (env === undefined) return undefined;
  const policy = JSON.parse(env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as {
    permissions: { network: string[]; filesystem: { read: string[]; write: string[] } };
    ownerConfiguredNetwork?: string[];
  };
  return { env, policy };
}

describe("CloudHealth", () => {
  test("starts only with a key, limited to its two hosts", async () => {
    expect(await spawned(phase3AddCloudhealthMcp, "cloudhealth", {})).toBeUndefined();
    expect(await spawned(phase3AddCloudhealthMcp, "cloudhealth", { api_key: " " })).toBeUndefined();
    const s = await spawned(phase3AddCloudhealthMcp, "cloudhealth", { api_key: " ch-secret " });
    expect(s?.env["CLOUDHEALTH_API_KEY"]).toBe("ch-secret");
    expect(s?.env["NIMBUS_SANDBOX_POLICY_JSON"]).not.toContain("ch-secret");
    expect(s?.policy.permissions.network).toEqual([
      "chapi.cloudhealthtech.com",
      "apps.cloudhealthtech.com",
    ]);
    expect(s?.policy.permissions.filesystem).toEqual({ read: [], write: [] });
    expect(s?.policy.ownerConfiguredNetwork ?? []).toEqual([]);
  });
});

describe("Flexera One", () => {
  const KEYS = { refresh_token: "fx-secret", org_id: "12345" };

  test("starts only with a token, a well-formed organization and a known region", async () => {
    for (const secrets of [
      {},
      { refresh_token: "fx-secret" },
      { org_id: "12345" },
      { ...KEYS, org_id: "1/../2" },
      { ...KEYS, region: "eu.evil.example" },
    ]) {
      expect(await spawned(phase3AddFlexeraMcp, "flexera", secrets)).toBeUndefined();
    }
  });

  test("reaches the stored region's three hosts, and no other region's", async () => {
    const hosts = {
      us: ["login.flexera.com", "api.optima.flexeraeng.com", "api.flexera.com"],
      eu: ["login.flexera.eu", "api.optima-eu.flexeraeng.com", "api.flexera.eu"],
      au: ["login.flexera.au", "api.optima-apac.flexeraeng.com", "api.flexera.au"],
    };
    for (const [region, network] of Object.entries(hosts)) {
      const s = await spawned(phase3AddFlexeraMcp, "flexera", { ...KEYS, region });
      expect(s?.policy.permissions.network, region).toEqual(network);
      expect(s?.policy.ownerConfiguredNetwork ?? [], region).toEqual([]);
      expect(s?.env["FLEXERA_REGION"], region).toBe(region);
      expect(s?.env["FLEXERA_ORG_ID"], region).toBe("12345");
      expect(s?.env["FLEXERA_REFRESH_TOKEN"], region).toBe("fx-secret");
      expect(s?.env["NIMBUS_SANDBOX_POLICY_JSON"], region).not.toContain("fx-secret");
    }
    const s = await spawned(phase3AddFlexeraMcp, "flexera", KEYS);
    expect(s?.policy.permissions.network).toEqual(hosts.us);
  });
});

test("the gateway starts all three from their stored credentials", async () => {
  const vault = createMockVault();
  for (const key of ["cloudhealth.api_key", "flexera.refresh_token", "flexera.org_id"]) {
    await vault.set(key, "k");
  }
  await vault.set("datadog.api_key", "k");
  await vault.set("datadog.app_key", "k");
  const servers = await buildPhase3Servers(vault, SANDBOX_CWD);
  expect(Object.keys(servers).sort()).toEqual(
    expect.arrayContaining(["cloudhealth", "datadog", "flexera"]),
  );
});
