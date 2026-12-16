import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConnectorConfigured } from "../../sync/connector-configured.ts";
import { createMockVault } from "../../vault/mock.ts";
import { requiredSecretKeysFor } from "../connector-secrets-manifest.ts";
import { manifestForFirstParty } from "./first-party-manifests.ts";
import { buildPhase3Servers, phase3AddGitguardianMcp } from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";

let SANDBOX_CWD: string;
beforeAll(() => {
  SANDBOX_CWD = mkdtempSync(join(tmpdir(), "nimbus-phase3-gitguardian-test-"));
});
afterAll(() => {
  rmSync(SANDBOX_CWD, { recursive: true, force: true });
});

function policyOf(spec: ServerSpec): {
  permissions: { network: string[] };
  ownerConfiguredNetwork?: string[];
} {
  return JSON.parse(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}");
}

async function spawnWith(secrets: Record<string, string>): Promise<ServerSpec | undefined> {
  const vault = createMockVault();
  for (const [k, v] of Object.entries(secrets)) {
    await vault.set(k, v);
  }
  const servers: Record<string, ServerSpec> = {};
  await phase3AddGitguardianMcp(vault, servers, SANDBOX_CWD);
  return servers["gitguardian"];
}

describe("gitguardian manifest and secrets", () => {
  test("the first-party manifest names the two SaaS API hosts only", () => {
    const m = manifestForFirstParty("gitguardian");
    expect(m.id).toBe("com.nimbus.gitguardian");
    expect(m.permissions.network).toEqual(["api.gitguardian.com", "api.eu1.gitguardian.com"]);
    expect(m.permissions.filesystem).toEqual({ read: [], write: [] });
  });

  test("only the API key is required; the URL is optional", () => {
    expect(requiredSecretKeysFor("gitguardian")).toEqual(["gitguardian.api_key"]);
  });

  test("the API key alone makes the connector configured", async () => {
    const vault = createMockVault();
    expect(await isConnectorConfigured(vault, "gitguardian")).toBe(false);
    await vault.set("gitguardian.api_key", "k");
    expect(await isConnectorConfigured(vault, "gitguardian")).toBe(true);
  });
});

describe("phase3AddGitguardianMcp", () => {
  test("no server without the key", async () => {
    expect(await spawnWith({})).toBeUndefined();
    expect(await spawnWith({ "gitguardian.api_key": "   " })).toBeUndefined();
  });

  test("no server with only a URL", async () => {
    expect(
      await spawnWith({ "gitguardian.api_url": "https://api.gitguardian.com/v1" }),
    ).toBeUndefined();
  });

  test("key only: sandboxed, key passed, no URL env, SaaS hosts", async () => {
    const spec = await spawnWith({ "gitguardian.api_key": "gg-key" });
    if (spec === undefined) throw new Error("expected a spec");
    expect(spec.command).toBe(process.execPath);
    expect(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expect(spec.env?.["GITGUARDIAN_API_KEY"]).toBe("gg-key");
    expect(spec.env?.["GITGUARDIAN_API_URL"]).toBeUndefined();
    const p = policyOf(spec);
    expect(p.permissions.network).toContain("api.gitguardian.com");
    expect(p.permissions.network).toContain("api.eu1.gitguardian.com");
  });

  test("a safe self-hosted URL is passed and its host reaches the sandbox", async () => {
    const spec = await spawnWith({
      "gitguardian.api_key": "gg-key",
      "gitguardian.api_url": " https://gg.acme.example/exposed/v1 ",
    });
    if (spec === undefined) throw new Error("expected a spec");
    expect(spec.env?.["GITGUARDIAN_API_URL"]).toBe("https://gg.acme.example/exposed/v1");
    const p = policyOf(spec);
    expect(p.permissions.network).toContain("gg.acme.example");
    expect(p.ownerConfiguredNetwork).toContain("gg.acme.example");
  });

  test("the base is passed normalized: trailing slashes stripped, host reaches the sandbox", async () => {
    const spec = await spawnWith({
      "gitguardian.api_key": "gg-key",
      "gitguardian.api_url": "https://gg.acme.example/exposed/v1///",
    });
    expect(spec?.env?.["GITGUARDIAN_API_URL"]).toBe("https://gg.acme.example/exposed/v1");
    expect(spec === undefined ? [] : policyOf(spec).permissions.network).toContain(
      "gg.acme.example",
    );
  });

  test("a loopback http base is accepted: server registered, env set, host added", async () => {
    const spec = await spawnWith({
      "gitguardian.api_key": "gg-key",
      "gitguardian.api_url": "http://localhost:8080/exposed/v1",
    });
    if (spec === undefined) throw new Error("expected a spec");
    expect(spec.env?.["GITGUARDIAN_API_URL"]).toBe("http://localhost:8080/exposed/v1");
    expect(policyOf(spec).permissions.network.some((h) => h.startsWith("localhost"))).toBe(true);
  });

  test("the EU URL is passed", async () => {
    const spec = await spawnWith({
      "gitguardian.api_key": "gg-key",
      "gitguardian.api_url": "https://api.eu1.gitguardian.com/v1",
    });
    expect(spec?.env?.["GITGUARDIAN_API_URL"]).toBe("https://api.eu1.gitguardian.com/v1");
  });

  test.each([
    ["http to a remote host", "http://gg.acme.example/exposed/v1"],
    ["userinfo", "https://user:pw@gg.acme.example/exposed/v1"],
    ["a query", "https://gg.acme.example/exposed/v1?x=1"],
    ["a fragment", "https://gg.acme.example/exposed/v1#x"],
    ["not a URL", "gg.acme.example"],
  ])("a set URL with %s fails closed: no server at all", async (_name, url) => {
    expect(
      await spawnWith({ "gitguardian.api_key": "gg-key", "gitguardian.api_url": url }),
    ).toBeUndefined();
  });

  test("buildPhase3Servers registers it from the vault", async () => {
    const vault = createMockVault();
    await vault.set("gitguardian.api_key", "gg-key");
    const servers = await buildPhase3Servers(vault, SANDBOX_CWD);
    expect(servers["gitguardian"]).toBeDefined();
    await vault.set("gitguardian.api_url", "http://gg.acme.example/v1");
    expect((await buildPhase3Servers(vault, SANDBOX_CWD))["gitguardian"]).toBeUndefined();
  });
});
