import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddArgocdMcp,
  phase3AddFlagsmithMcp,
  phase3AddFluxMcp,
  phase3AddLaunchdarklyMcp,
  phase3AddNetlifyMcp,
  phase3AddVercelMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddLaunchdarklyMcp", () => {
  test("no-op without launchdarkly.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLaunchdarklyMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["launchdarkly"]).toBeUndefined();
  });

  test("no-op when launchdarkly.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("launchdarkly.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLaunchdarklyMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["launchdarkly"]).toBeUndefined();
  });

  test("spawns with LAUNCHDARKLY_TOKEN set + app.launchdarkly.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("launchdarkly.token", "api-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLaunchdarklyMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["launchdarkly"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "app.launchdarkly.com");
    expect(spec.env?.["LAUNCHDARKLY_TOKEN"]).toBe("api-test-token");
    expect(spec.env?.["LAUNCHDARKLY_BASE_URL"]).toBeUndefined();
  });

  test("base_url override propagates as LAUNCHDARKLY_BASE_URL env when present", async () => {
    const vault = createMockVault();
    await vault.set("launchdarkly.token", "tok");
    await vault.set("launchdarkly.base_url", "https://app.launchdarkly.us");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLaunchdarklyMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["launchdarkly"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["LAUNCHDARKLY_BASE_URL"]).toBe("https://app.launchdarkly.us");
  });
});

describe("phase3AddFlagsmithMcp", () => {
  test("no-op without flagsmith.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFlagsmithMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flagsmith"]).toBeUndefined();
  });

  test("no-op when flagsmith.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("flagsmith.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFlagsmithMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flagsmith"]).toBeUndefined();
  });

  test("spawns with FLAGSMITH_TOKEN set + api.flagsmith.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("flagsmith.token", "fs-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFlagsmithMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["flagsmith"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.flagsmith.com");
    expect(spec.env?.["FLAGSMITH_TOKEN"]).toBe("fs-test-token");
    expect(spec.env?.["FLAGSMITH_API_BASE"]).toBeUndefined();
  });

  test("api_base override propagates as FLAGSMITH_API_BASE env when present", async () => {
    const vault = createMockVault();
    await vault.set("flagsmith.token", "tok");
    await vault.set("flagsmith.api_base", "https://flagsmith.internal.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFlagsmithMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["flagsmith"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["FLAGSMITH_API_BASE"]).toBe("https://flagsmith.internal.example.com");
  });
});

describe("phase3AddArgocdMcp", () => {
  test("no-op without argocd.url + argocd.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["argocd"]).toBeUndefined();
  });

  test("no-op when only argocd.url is set (token missing)", async () => {
    const vault = createMockVault();
    await vault.set("argocd.url", "https://argocd.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["argocd"]).toBeUndefined();
  });

  test("no-op when only argocd.token is set (url missing)", async () => {
    const vault = createMockVault();
    await vault.set("argocd.token", "jwt-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["argocd"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("argocd.url", "   ");
    await vault.set("argocd.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["argocd"]).toBeUndefined();
  });

  test("spawns with ARGOCD_URL/ARGOCD_TOKEN env + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("argocd.url", "https://argocd.example.com");
    await vault.set("argocd.token", "jwt-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["argocd"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "argocd.example.com");
    expect(spec.env?.["ARGOCD_URL"]).toBe("https://argocd.example.com");
    expect(spec.env?.["ARGOCD_TOKEN"]).toBe("jwt-test-token");
  });

  test("spawns even when argocd.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("argocd.url", "not a url");
    await vault.set("argocd.token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddArgocdMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["argocd"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["ARGOCD_URL"]).toBe("not a url");
  });
});

describe("phase3AddFluxMcp", () => {
  test("no-op without flux.api_url + flux.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flux"]).toBeUndefined();
  });

  test("no-op when only flux.api_url is set (token missing)", async () => {
    const vault = createMockVault();
    await vault.set("flux.api_url", "https://k8s.example.com:6443");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flux"]).toBeUndefined();
  });

  test("no-op when only flux.token is set (api_url missing)", async () => {
    const vault = createMockVault();
    await vault.set("flux.token", "sa-jwt");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flux"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("flux.api_url", "   ");
    await vault.set("flux.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["flux"]).toBeUndefined();
  });

  test("spawns with FLUX_API_URL/FLUX_TOKEN env + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("flux.api_url", "https://k8s.example.com:6443");
    await vault.set("flux.token", "sa-jwt-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["flux"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "k8s.example.com:6443");
    expect(spec.env?.["FLUX_API_URL"]).toBe("https://k8s.example.com:6443");
    expect(spec.env?.["FLUX_TOKEN"]).toBe("sa-jwt-token");
  });

  test("spawns even when flux.api_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("flux.api_url", "not a url");
    await vault.set("flux.token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFluxMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["flux"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["FLUX_API_URL"]).toBe("not a url");
  });
});

describe("phase3AddVercelMcp", () => {
  test("no-op without vercel.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVercelMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vercel"]).toBeUndefined();
  });

  test("no-op when vercel.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("vercel.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVercelMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vercel"]).toBeUndefined();
  });

  test("spawns with VERCEL_TOKEN set + api.vercel.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("vercel.token", "vc-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVercelMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vercel"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.vercel.com");
    expect(spec.env?.["VERCEL_TOKEN"]).toBe("vc-test-token");
    expect(spec.env?.["VERCEL_TEAM_ID"]).toBeUndefined();
  });

  test("team_id propagates as VERCEL_TEAM_ID env when present", async () => {
    const vault = createMockVault();
    await vault.set("vercel.token", "tok");
    await vault.set("vercel.team_id", "team_xyz");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVercelMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vercel"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["VERCEL_TEAM_ID"]).toBe("team_xyz");
  });
});

describe("phase3AddNetlifyMcp", () => {
  test("no-op without netlify.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddNetlifyMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["netlify"]).toBeUndefined();
  });

  test("no-op when netlify.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("netlify.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddNetlifyMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["netlify"]).toBeUndefined();
  });

  test("spawns with NETLIFY_TOKEN set + api.netlify.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("netlify.token", "nf-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddNetlifyMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["netlify"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.netlify.com");
    expect(spec.env?.["NETLIFY_TOKEN"]).toBe("nf-test-token");
  });
});
