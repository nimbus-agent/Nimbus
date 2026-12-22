import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddLookerMcp,
  phase3AddMetabaseMcp,
  phase3AddPowerBiMcp,
  phase3AddSupersetMcp,
  phase3AddTableauMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddMetabaseMcp", () => {
  test("no-op without metabase.url + metabase.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["metabase"]).toBeUndefined();
  });

  test("no-op when only metabase.url is set (api_key missing)", async () => {
    const vault = createMockVault();
    await vault.set("metabase.url", "https://acme.metabaseapp.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["metabase"]).toBeUndefined();
  });

  test("no-op when only metabase.api_key is set (url missing)", async () => {
    const vault = createMockVault();
    await vault.set("metabase.api_key", "mb-key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["metabase"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("metabase.url", "   ");
    await vault.set("metabase.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["metabase"]).toBeUndefined();
  });

  test("spawns with METABASE_URL/METABASE_API_KEY env + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("metabase.url", "https://acme.metabaseapp.com");
    await vault.set("metabase.api_key", "mb-key-test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["metabase"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "acme.metabaseapp.com");
    expect(spec.env?.["METABASE_URL"]).toBe("https://acme.metabaseapp.com");
    expect(spec.env?.["METABASE_API_KEY"]).toBe("mb-key-test");
  });

  test("spawns even when metabase.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("metabase.url", "not a url");
    await vault.set("metabase.api_key", "k");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMetabaseMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["metabase"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["METABASE_URL"]).toBe("not a url");
  });
});

describe("phase3AddTableauMcp", () => {
  test("no-op without tableau.url + pat_name + pat_secret", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["tableau"]).toBeUndefined();
  });

  test("no-op when only tableau.url is set (pat_name + pat_secret missing)", async () => {
    const vault = createMockVault();
    await vault.set("tableau.url", "https://tableau.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["tableau"]).toBeUndefined();
  });

  test("no-op when pat_name is missing (url + pat_secret only)", async () => {
    const vault = createMockVault();
    await vault.set("tableau.url", "https://tableau.example.com");
    await vault.set("tableau.pat_secret", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["tableau"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("tableau.url", "   ");
    await vault.set("tableau.pat_name", "   ");
    await vault.set("tableau.pat_secret", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["tableau"]).toBeUndefined();
  });

  test("spawns with TABLEAU_URL/TABLEAU_PAT_NAME/TABLEAU_PAT_SECRET env + parsed host in manifest", async () => {
    const vault = createMockVault();
    await vault.set("tableau.url", "https://tableau.example.com");
    await vault.set("tableau.pat_name", "my-pat");
    await vault.set("tableau.pat_secret", "my-secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["tableau"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "tableau.example.com");
    expect(spec.env?.["TABLEAU_URL"]).toBe("https://tableau.example.com");
    expect(spec.env?.["TABLEAU_PAT_NAME"]).toBe("my-pat");
    expect(spec.env?.["TABLEAU_PAT_SECRET"]).toBe("my-secret");
  });

  test("spawns even when tableau.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("tableau.url", "not a url");
    await vault.set("tableau.pat_name", "pat");
    await vault.set("tableau.pat_secret", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTableauMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["tableau"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["TABLEAU_URL"]).toBe("not a url");
  });
});

describe("phase3AddLookerMcp", () => {
  test("no-op without looker.base_url + client_id + client_secret", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["looker"]).toBeUndefined();
  });

  test("no-op when only base_url is set (client_id + client_secret missing)", async () => {
    const vault = createMockVault();
    await vault.set("looker.base_url", "https://looker.example.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["looker"]).toBeUndefined();
  });

  test("no-op when client_id is missing (base_url + client_secret only)", async () => {
    const vault = createMockVault();
    await vault.set("looker.base_url", "https://looker.example.com");
    await vault.set("looker.client_secret", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["looker"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("looker.base_url", "   ");
    await vault.set("looker.client_id", "   ");
    await vault.set("looker.client_secret", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["looker"]).toBeUndefined();
  });

  test("spawns with LOOKER_BASE_URL/LOOKER_CLIENT_ID/LOOKER_CLIENT_SECRET env + parsed host in manifest", async () => {
    const vault = createMockVault();
    await vault.set("looker.base_url", "https://looker.example.com");
    await vault.set("looker.client_id", "my-client-id");
    await vault.set("looker.client_secret", "my-secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["looker"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "looker.example.com");
    expect(spec.env?.["LOOKER_BASE_URL"]).toBe("https://looker.example.com");
    expect(spec.env?.["LOOKER_CLIENT_ID"]).toBe("my-client-id");
    expect(spec.env?.["LOOKER_CLIENT_SECRET"]).toBe("my-secret");
  });

  test("spawns even when looker.base_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("looker.base_url", "not a url");
    await vault.set("looker.client_id", "id");
    await vault.set("looker.client_secret", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLookerMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["looker"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["LOOKER_BASE_URL"]).toBe("not a url");
  });
});

describe("phase3AddPowerBiMcp", () => {
  test("no-op without powerbi.tenant_id + client_id + client_secret", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPowerBiMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["powerbi"]).toBeUndefined();
  });

  test("no-op when only tenant_id is set (client_id + client_secret missing)", async () => {
    const vault = createMockVault();
    await vault.set("powerbi.tenant_id", "my-tenant");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPowerBiMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["powerbi"]).toBeUndefined();
  });

  test("no-op when client_secret is missing (tenant_id + client_id only)", async () => {
    const vault = createMockVault();
    await vault.set("powerbi.tenant_id", "my-tenant");
    await vault.set("powerbi.client_id", "my-client");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPowerBiMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["powerbi"]).toBeUndefined();
  });

  // Same shape as the Snowflake no-op table: blank credentials, or a tenant_id that would be
  // unsafe to hand to a spawn, both leave powerbi unregistered.
  test.each([
    ["credentials are whitespace-only", "   ", "   ", "   "],
    ["tenant_id has a leading dash (unsafe)", "-bad-tenant", "my-client-id", "my-client-secret"],
    [
      "tenant_id contains a control character (unsafe)",
      "acme\x01tenant",
      "my-client-id",
      "my-client-secret",
    ],
  ])("no-op when %s", async (_label, tenantId, clientId, clientSecret) => {
    const vault = createMockVault();
    await vault.set("powerbi.tenant_id", tenantId);
    await vault.set("powerbi.client_id", clientId);
    await vault.set("powerbi.client_secret", clientSecret);
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPowerBiMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["powerbi"]).toBeUndefined();
  });

  test("spawns with POWERBI_TENANT_ID/CLIENT_ID/CLIENT_SECRET env + static hosts in manifest", async () => {
    const vault = createMockVault();
    await vault.set("powerbi.tenant_id", "my-tenant-id");
    await vault.set("powerbi.client_id", "my-client-id");
    await vault.set("powerbi.client_secret", "my-client-secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPowerBiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["powerbi"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "login.microsoftonline.com");
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network).toContain("login.microsoftonline.com");
    expect(manifest.permissions.network).toContain("api.powerbi.com");
    expect(spec.env?.["POWERBI_TENANT_ID"]).toBe("my-tenant-id");
    expect(spec.env?.["POWERBI_CLIENT_ID"]).toBe("my-client-id");
    expect(spec.env?.["POWERBI_CLIENT_SECRET"]).toBe("my-client-secret");
  });
});

describe("phase3AddSupersetMcp", () => {
  test("no-op without any of url / username / password", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["superset"]).toBeUndefined();
  });

  test("no-op when password is missing (url + username only)", async () => {
    const vault = createMockVault();
    await vault.set("superset.url", "https://superset.acme.com");
    await vault.set("superset.username", "reader");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["superset"]).toBeUndefined();
  });

  test("no-op when username is missing (url + password only)", async () => {
    const vault = createMockVault();
    await vault.set("superset.url", "https://superset.acme.com");
    await vault.set("superset.password", "pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["superset"]).toBeUndefined();
  });

  test("no-op when url is missing (username + password only)", async () => {
    const vault = createMockVault();
    await vault.set("superset.username", "reader");
    await vault.set("superset.password", "pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["superset"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("superset.url", "   ");
    await vault.set("superset.username", "   ");
    await vault.set("superset.password", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["superset"]).toBeUndefined();
  });

  test("spawns with all three env vars + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("superset.url", "https://superset.acme.com");
    await vault.set("superset.username", "reader");
    await vault.set("superset.password", "pw-secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["superset"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "superset.acme.com");
    expect(spec.env?.["SUPERSET_URL"]).toBe("https://superset.acme.com");
    expect(spec.env?.["SUPERSET_USERNAME"]).toBe("reader");
    expect(spec.env?.["SUPERSET_PASSWORD"]).toBe("pw-secret");
  });

  test("spawns even when superset.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("superset.url", "not a url");
    await vault.set("superset.username", "reader");
    await vault.set("superset.password", "pw");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSupersetMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["superset"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["SUPERSET_URL"]).toBe("not a url");
  });
});
