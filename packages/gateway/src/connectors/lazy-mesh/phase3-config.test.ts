import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  buildPhase3Servers,
  phase3AddCodemagicMcp,
  phase3AddDataprofileMcp,
  phase3AddElasticsearchMcp,
  phase3AddFirebaseMcp,
  phase3AddGreatExpectationsMcp,
  phase3AddLocaldbMcp,
  phase3AddStorybookMcp,
  phase3AddTestflightMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddElasticsearchMcp", () => {
  test("no-op without elasticsearch.url + elasticsearch.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["elasticsearch"]).toBeUndefined();
  });

  test("no-op when only elasticsearch.url is set (api_key missing)", async () => {
    const vault = createMockVault();
    await vault.set("elasticsearch.url", "https://es.example.com:9243");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["elasticsearch"]).toBeUndefined();
  });

  test("no-op when only elasticsearch.api_key is set (url missing)", async () => {
    const vault = createMockVault();
    await vault.set("elasticsearch.api_key", "es-key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["elasticsearch"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("elasticsearch.url", "   ");
    await vault.set("elasticsearch.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["elasticsearch"]).toBeUndefined();
  });

  test("spawns with ELASTICSEARCH_URL/ELASTICSEARCH_API_KEY env + parsed host in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("elasticsearch.url", "https://my-cluster.es.example.com:9243");
    await vault.set("elasticsearch.api_key", "es-key-test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["elasticsearch"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "my-cluster.es.example.com:9243");
    expect(spec.env?.["ELASTICSEARCH_URL"]).toBe("https://my-cluster.es.example.com:9243");
    expect(spec.env?.["ELASTICSEARCH_API_KEY"]).toBe("es-key-test");
  });

  test("spawns even when elasticsearch.url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("elasticsearch.url", "not a url");
    await vault.set("elasticsearch.api_key", "k");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddElasticsearchMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["elasticsearch"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["ELASTICSEARCH_URL"]).toBe("not a url");
  });
});

describe("buildPhase3Servers", () => {
  test("returns an empty map when the vault has no Phase-3 creds", async () => {
    const vault = createMockVault();
    const servers = await buildPhase3Servers(vault, fixture.SANDBOX_CWD);
    expect(servers).toEqual({});
  });

  test("aggregates every Phase-3 service whose creds are present", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0");
    await vault.set("aws.secret_access_key", "S0");
    await vault.set("aws.default_region", "us-east-1");
    await vault.set("azure.tenant_id", "T");
    await vault.set("azure.client_id", "C");
    await vault.set("azure.client_secret", "S");
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("iac.enabled", "1");
    await vault.set("grafana.url", "https://g.example.com");
    await vault.set("grafana.api_token", "g");
    await vault.set("sentry.auth_token", "st");
    await vault.set("sentry.org_slug", "acme");
    await vault.set("newrelic.api_key", "nrk");
    await vault.set("datadog.api_key", "ak");
    await vault.set("datadog.app_key", "appk");
    await vault.set("snyk.token", "snyk-tok");
    const servers = await buildPhase3Servers(vault, fixture.SANDBOX_CWD);
    expect(Object.keys(servers).sort((a, b) => a.localeCompare(b))).toEqual(
      // bigquery + cloud_logging + vertex_ai reuse gcp creds; athena + cloudwatch +
      // sagemaker reuse aws creds — all appear whenever their underlying credentials
      // are seeded.
      [
        "athena",
        "aws",
        "azure",
        "bigquery",
        "cloud_logging",
        "cloudwatch",
        "datadog",
        "gcp",
        "grafana",
        "iac",
        "newrelic",
        "sagemaker",
        "sentry",
        "snyk",
        "vertex_ai",
      ].sort((a, b) => a.localeCompare(b)),
    );
    for (const id of Object.keys(servers)) {
      expectSandboxed(servers[id] as ServerSpec);
    }
  });

  test("skips services whose preconditions fail (partial seed)", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0");
    await vault.set("aws.secret_access_key", "S0");
    await vault.set("aws.default_region", "us-east-1");
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    const servers = await buildPhase3Servers(vault, fixture.SANDBOX_CWD);
    // bigquery + cloud_logging + vertex_ai reuse gcp creds; athena + cloudwatch +
    // sagemaker reuse aws creds — all appear whenever their underlying credentials
    // are seeded.
    expect(Object.keys(servers).sort((a, b) => a.localeCompare(b))).toEqual([
      "athena",
      "aws",
      "bigquery",
      "cloud_logging",
      "cloudwatch",
      "gcp",
      "sagemaker",
      "vertex_ai",
    ]);
  });
});

describe("dir-manifest connectors (addDirManifestServer)", () => {
  test("phase3AddLocaldbMcp noops when scripts_dir is unset", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLocaldbMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["localdb"]).toBeUndefined();
  });

  test("phase3AddLocaldbMcp spawns sandboxed with the dir added to filesystem.read", async () => {
    const vault = createMockVault();
    await vault.set("localdb.scripts_dir", "/data/sql");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddLocaldbMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["localdb"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["LOCALDB_SCRIPTS_DIR"]).toBe("/data/sql");
    expect(readSandboxPolicy(spec).permissions.filesystem.read).toContain("/data/sql");
  });

  test("phase3AddDataprofileMcp spawns with the configured dir", async () => {
    const vault = createMockVault();
    await vault.set("dataprofile.dir", "/data/profiles");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDataprofileMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dataprofile"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["DATAPROFILE_DIR"]).toBe("/data/profiles");
    expect(readSandboxPolicy(spec).permissions.filesystem.read).toContain("/data/profiles");
  });

  test("phase3AddStorybookMcp spawns with the configured dir", async () => {
    const vault = createMockVault();
    await vault.set("storybook.dir", "/app/storybook-static");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddStorybookMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["storybook"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["STORYBOOK_DIR"]).toBe("/app/storybook-static");
  });

  test("phase3AddGreatExpectationsMcp uses the hyphenated script + results_dir", async () => {
    const vault = createMockVault();
    await vault.set("great_expectations.results_dir", "/gx/uncommitted");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGreatExpectationsMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["great_expectations"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["GREAT_EXPECTATIONS_RESULTS_DIR"]).toBe("/gx/uncommitted");
  });
});

describe("phase3AddCodemagicMcp", () => {
  test("no-op without codemagic.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCodemagicMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["codemagic"]).toBeUndefined();
  });

  test("no-op when codemagic.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("codemagic.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCodemagicMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["codemagic"]).toBeUndefined();
  });

  test("spawns with CODEMAGIC_TOKEN set", async () => {
    const vault = createMockVault();
    await vault.set("codemagic.token", "cm-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCodemagicMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["codemagic"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["CODEMAGIC_TOKEN"]).toBe("cm-test-token");
  });
});

describe("phase3AddTestflightMcp", () => {
  test("no-op without any credentials", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTestflightMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["testflight"]).toBeUndefined();
  });

  test("no-op when issuer_id + key_id present but private_key missing", async () => {
    const vault = createMockVault();
    await vault.set("testflight.issuer_id", "issuer");
    await vault.set("testflight.key_id", "key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTestflightMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["testflight"]).toBeUndefined();
  });

  test("no-op when private_key is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("testflight.issuer_id", "issuer");
    await vault.set("testflight.key_id", "key");
    await vault.set("testflight.private_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTestflightMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["testflight"]).toBeUndefined();
  });

  test("spawns with all three credentials set", async () => {
    const vault = createMockVault();
    await vault.set("testflight.issuer_id", "issuer-1");
    await vault.set("testflight.key_id", "key-1");
    await vault.set("testflight.private_key", "NOT-A-REAL-KEY\nabc\n");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddTestflightMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["testflight"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["TESTFLIGHT_ISSUER_ID"]).toBe("issuer-1");
    expect(spec.env?.["TESTFLIGHT_KEY_ID"]).toBe("key-1");
    // The private key is passed through verbatim (not trimmed).
    expect(spec.env?.["TESTFLIGHT_PRIVATE_KEY"]).toBe("NOT-A-REAL-KEY\nabc\n");
  });
});

describe("phase3AddFirebaseMcp", () => {
  test("no-op without any credentials", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFirebaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["firebase"]).toBeUndefined();
  });

  test("no-op when service_account_json is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("firebase.service_account_json", "   ");
    await vault.set("firebase.app_ids", "app-1");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFirebaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["firebase"]).toBeUndefined();
  });

  test("no-op when app_ids missing (service_account_json only)", async () => {
    const vault = createMockVault();
    await vault.set("firebase.service_account_json", '{"type":"service_account"}');
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFirebaseMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["firebase"]).toBeUndefined();
  });

  test("spawns with both credentials set", async () => {
    const vault = createMockVault();
    await vault.set("firebase.service_account_json", '{"type":"service_account"}');
    await vault.set("firebase.app_ids", "app-1,app-2");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddFirebaseMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["firebase"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["FIREBASE_SERVICE_ACCOUNT_JSON"]).toBe('{"type":"service_account"}');
    expect(spec.env?.["FIREBASE_APP_IDS"]).toBe("app-1,app-2");
  });
});
