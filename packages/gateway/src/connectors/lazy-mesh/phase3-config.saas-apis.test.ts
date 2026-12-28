import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddGreenhouseMcp,
  phase3AddIntercomMcp,
  phase3AddLeverMcp,
  phase3AddPipedriveMcp,
  phase3AddRaindropMcp,
  phase3AddStackoverflowMcp,
  phase3AddZendeskMcp,
  phase3AddZoteroMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddRaindropMcp", () => {
  test("no-op without raindrop.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRaindropMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["raindrop"]).toBeUndefined();
  });

  test("no-op when raindrop.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("raindrop.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRaindropMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["raindrop"]).toBeUndefined();
  });

  test("spawns with RAINDROP_TOKEN set + api.raindrop.io in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("raindrop.token", "raindrop_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddRaindropMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["raindrop"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.raindrop.io");
    expect(spec.env?.["RAINDROP_TOKEN"]).toBe("raindrop_test_token");
  });
});

describe("phase3AddIntercomMcp", () => {
  test("no-op without intercom.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIntercomMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["intercom"]).toBeUndefined();
  });

  test("no-op when intercom.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("intercom.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIntercomMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["intercom"]).toBeUndefined();
  });

  test("spawns with INTERCOM_TOKEN set + api.intercom.io in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("intercom.token", "intercom_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIntercomMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["intercom"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.intercom.io");
    expect(spec.env?.["INTERCOM_TOKEN"]).toBe("intercom_test_token");
  });
});

describe("phase3AddZendeskMcp", () => {
  test("no-op without any of url / email / api_token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zendesk"]).toBeUndefined();
  });

  test("no-op when api_token is missing (url + email only)", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.url", "https://acme.zendesk.com");
    await vault.set("zendesk.email", "agent@acme.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zendesk"]).toBeUndefined();
  });

  test("no-op when email is missing (url + api_token only)", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.url", "https://acme.zendesk.com");
    await vault.set("zendesk.api_token", "zd-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zendesk"]).toBeUndefined();
  });

  test("no-op when url is missing (email + api_token only)", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.email", "agent@acme.com");
    await vault.set("zendesk.api_token", "zd-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zendesk"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.url", "   ");
    await vault.set("zendesk.email", "   ");
    await vault.set("zendesk.api_token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zendesk"]).toBeUndefined();
  });

  test("spawns with the three env vars + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.url", "https://acme.zendesk.com");
    await vault.set("zendesk.email", "agent@acme.com");
    await vault.set("zendesk.api_token", "zd-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["zendesk"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "acme.zendesk.com");
    expect(spec.env?.["ZENDESK_URL"]).toBe("https://acme.zendesk.com");
    expect(spec.env?.["ZENDESK_EMAIL"]).toBe("agent@acme.com");
    expect(spec.env?.["ZENDESK_API_TOKEN"]).toBe("zd-test-token");
  });

  test("spawns even when zendesk.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("zendesk.url", "not a url");
    await vault.set("zendesk.email", "agent@acme.com");
    await vault.set("zendesk.api_token", "zd-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZendeskMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["zendesk"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["ZENDESK_URL"]).toBe("not a url");
  });
});

describe("phase3AddLeverMcp", () => {
  test("no-op without lever.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLeverMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["lever"]).toBeUndefined();
  });

  test("no-op when lever.api_key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("lever.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLeverMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["lever"]).toBeUndefined();
  });

  test("spawns with LEVER_API_KEY set + api.lever.co in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("lever.api_key", "lever_test_key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLeverMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["lever"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.lever.co");
    expect(spec.env?.["LEVER_API_KEY"]).toBe("lever_test_key");
  });
});

describe("phase3AddGreenhouseMcp", () => {
  test("no-op without greenhouse.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGreenhouseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["greenhouse"]).toBeUndefined();
  });

  test("no-op when greenhouse.api_key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("greenhouse.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGreenhouseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["greenhouse"]).toBeUndefined();
  });

  test("spawns with GREENHOUSE_API_KEY set + harvest.greenhouse.io in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("greenhouse.api_key", "greenhouse_test_key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGreenhouseMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["greenhouse"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "harvest.greenhouse.io");
    expect(spec.env?.["GREENHOUSE_API_KEY"]).toBe("greenhouse_test_key");
  });
});

describe("phase3AddPipedriveMcp", () => {
  test("no-op without pipedrive.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPipedriveMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["pipedrive"]).toBeUndefined();
  });

  test("no-op when pipedrive.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("pipedrive.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPipedriveMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["pipedrive"]).toBeUndefined();
  });

  test("spawns with PIPEDRIVE_TOKEN set + api.pipedrive.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("pipedrive.token", "pipedrive_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPipedriveMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["pipedrive"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.pipedrive.com");
    expect(spec.env?.["PIPEDRIVE_TOKEN"]).toBe("pipedrive_test_token");
  });
});

describe("phase3AddStackoverflowMcp", () => {
  test("no-op without either stackoverflow key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStackoverflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stackoverflow"]).toBeUndefined();
  });

  test("no-op when only stackoverflow.token is set (team required)", async () => {
    const vault = createMockVault();
    await vault.set("stackoverflow.token", "so_test_token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStackoverflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stackoverflow"]).toBeUndefined();
  });

  test("no-op when only stackoverflow.team is set (token required)", async () => {
    const vault = createMockVault();
    await vault.set("stackoverflow.team", "acme");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStackoverflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stackoverflow"]).toBeUndefined();
  });

  test("no-op when either key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("stackoverflow.token", "so_test_token");
    await vault.set("stackoverflow.team", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStackoverflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["stackoverflow"]).toBeUndefined();
  });

  test("spawns with both env vars set + api.stackoverflowteams.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("stackoverflow.token", "so_test_token");
    await vault.set("stackoverflow.team", "acme");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStackoverflowMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["stackoverflow"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.stackoverflowteams.com");
    expect(spec.env?.["STACKOVERFLOW_TOKEN"]).toBe("so_test_token");
    expect(spec.env?.["STACKOVERFLOW_TEAM"]).toBe("acme");
  });
});

describe("phase3AddZoteroMcp", () => {
  test("no-op without either zotero key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZoteroMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zotero"]).toBeUndefined();
  });

  test("no-op when only zotero.api_key is set (library required)", async () => {
    const vault = createMockVault();
    await vault.set("zotero.api_key", "zk_test_key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZoteroMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zotero"]).toBeUndefined();
  });

  test("no-op when only zotero.library is set (api_key required)", async () => {
    const vault = createMockVault();
    await vault.set("zotero.library", "users/12345");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZoteroMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zotero"]).toBeUndefined();
  });

  test("no-op when either key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("zotero.api_key", "zk_test_key");
    await vault.set("zotero.library", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZoteroMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["zotero"]).toBeUndefined();
  });

  test("spawns with both env vars set + api.zotero.org in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("zotero.api_key", "zk_test_key");
    await vault.set("zotero.library", "users/12345");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddZoteroMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["zotero"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.zotero.org");
    expect(spec.env?.["ZOTERO_API_KEY"]).toBe("zk_test_key");
    expect(spec.env?.["ZOTERO_LIBRARY"]).toBe("users/12345");
  });
});
