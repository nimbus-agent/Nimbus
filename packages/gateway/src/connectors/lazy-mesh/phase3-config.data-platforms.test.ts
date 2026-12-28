import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddBigeyeMcp,
  phase3AddDatabricksMcp,
  phase3AddMlflowMcp,
  phase3AddMonteCarloMcp,
  phase3AddSnowflakeMcp,
  phase3AddVertexAiMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddSnowflakeMcp", () => {
  test("no-op without snowflake.account + token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snowflake"]).toBeUndefined();
  });

  test("no-op when account is present but token is missing", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.account", "acme-xy12345");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snowflake"]).toBeUndefined();
  });

  test("no-op when token is present but account is missing", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.oauth_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snowflake"]).toBeUndefined();
  });

  // Blank credentials and an account that would be unsafe to hand to a spawn (leading dash =
  // looks like a flag; control character) all leave the server unregistered.
  test.each([
    ["both are whitespace-only", "   ", "   "],
    ["account has a leading dash (unsafe)", "-bad-account", "tok"],
    ["account contains a control character (unsafe)", "acme\x01xy", "tok"],
  ])("no-op when %s", async (_label, account, token) => {
    const vault = createMockVault();
    await vault.set("snowflake.account", account);
    await vault.set("snowflake.oauth_token", token);
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snowflake"]).toBeUndefined();
  });

  test("spawns with SNOWFLAKE_ACCOUNT/SNOWFLAKE_TOKEN env + derived host in manifest", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.account", "acme-xy12345");
    await vault.set("snowflake.oauth_token", "tok-test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["snowflake"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "acme-xy12345.snowflakecomputing.com");
    expect(spec.env?.["SNOWFLAKE_ACCOUNT"]).toBe("acme-xy12345");
    expect(spec.env?.["SNOWFLAKE_TOKEN"]).toBe("tok-test");
  });

  test("prefers oauth_token over key_pair_jwt when both are set", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.account", "acme-xy12345");
    await vault.set("snowflake.oauth_token", "oauth-tok");
    await vault.set("snowflake.key_pair_jwt", "jwt-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["snowflake"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["SNOWFLAKE_TOKEN"]).toBe("oauth-tok");
  });

  test("falls back to key_pair_jwt when oauth_token is absent", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.account", "acme-xy12345");
    await vault.set("snowflake.key_pair_jwt", "jwt-only");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["snowflake"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["SNOWFLAKE_TOKEN"]).toBe("jwt-only");
  });

  test("no-op when account exceeds 253 characters (unsafe)", async () => {
    const vault = createMockVault();
    await vault.set("snowflake.account", "a".repeat(254));
    await vault.set("snowflake.oauth_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddSnowflakeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["snowflake"]).toBeUndefined();
  });
});

describe("phase3AddDatabricksMcp", () => {
  test("no-op without databricks.host + databricks.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["databricks"]).toBeUndefined();
  });

  test("no-op when only databricks.host is set (token missing)", async () => {
    const vault = createMockVault();
    await vault.set("databricks.host", "https://dbc-abc123.cloud.databricks.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["databricks"]).toBeUndefined();
  });

  test("no-op when only databricks.token is set (host missing)", async () => {
    const vault = createMockVault();
    await vault.set("databricks.token", "dapi-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["databricks"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("databricks.host", "   ");
    await vault.set("databricks.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["databricks"]).toBeUndefined();
  });

  test("spawns with DATABRICKS_HOST/DATABRICKS_TOKEN env + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("databricks.host", "https://dbc-abc123.cloud.databricks.com");
    await vault.set("databricks.token", "dapi-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["databricks"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "dbc-abc123.cloud.databricks.com");
    expect(spec.env?.["DATABRICKS_HOST"]).toBe("https://dbc-abc123.cloud.databricks.com");
    expect(spec.env?.["DATABRICKS_TOKEN"]).toBe("dapi-test-token");
  });

  test("spawns even when databricks.host is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("databricks.host", "not a url");
    await vault.set("databricks.token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDatabricksMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["databricks"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["DATABRICKS_HOST"]).toBe("not a url");
  });
});

describe("phase3AddMlflowMcp", () => {
  test("no-op without mlflow.host + mlflow.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mlflow"]).toBeUndefined();
  });

  test("no-op when only mlflow.host is set (token missing)", async () => {
    const vault = createMockVault();
    await vault.set("mlflow.host", "https://mlflow.acme.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mlflow"]).toBeUndefined();
  });

  test("no-op when only mlflow.token is set (host missing)", async () => {
    const vault = createMockVault();
    await vault.set("mlflow.token", "mlflow-tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mlflow"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("mlflow.host", "   ");
    await vault.set("mlflow.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["mlflow"]).toBeUndefined();
  });

  test("spawns with MLFLOW_HOST/MLFLOW_TOKEN env + the parsed host in the manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("mlflow.host", "https://mlflow.acme.com");
    await vault.set("mlflow.token", "mlflow-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["mlflow"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "mlflow.acme.com");
    expect(spec.env?.["MLFLOW_HOST"]).toBe("https://mlflow.acme.com");
    expect(spec.env?.["MLFLOW_TOKEN"]).toBe("mlflow-test-token");
  });

  test("spawns even when mlflow.host is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("mlflow.host", "not a url");
    await vault.set("mlflow.token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMlflowMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["mlflow"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["MLFLOW_HOST"]).toBe("not a url");
  });
});

describe("phase3AddMonteCarloMcp", () => {
  test("no-op when both credentials are absent", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMonteCarloMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["montecarlo"]).toBeUndefined();
  });

  test("no-op when api_id is missing", async () => {
    const vault = createMockVault();
    await vault.set("montecarlo.api_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMonteCarloMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["montecarlo"]).toBeUndefined();
  });

  test("no-op when api_token is missing", async () => {
    const vault = createMockVault();
    await vault.set("montecarlo.api_id", "id");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMonteCarloMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["montecarlo"]).toBeUndefined();
  });

  test("spawns sandboxed server with MONTECARLO_API_ID and MONTECARLO_API_TOKEN env", async () => {
    const vault = createMockVault();
    await vault.set("montecarlo.api_id", "my-api-id");
    await vault.set("montecarlo.api_token", "my-api-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMonteCarloMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["montecarlo"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.getmontecarlo.com");
    expect(spec.env?.["MONTECARLO_API_ID"]).toBe("my-api-id");
    expect(spec.env?.["MONTECARLO_API_TOKEN"]).toBe("my-api-token");
  });

  test("manifest declares api.getmontecarlo.com in network", async () => {
    const vault = createMockVault();
    await vault.set("montecarlo.api_id", "id");
    await vault.set("montecarlo.api_token", "tok");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddMonteCarloMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["montecarlo"];
    if (spec === undefined) return;
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network).toContain("api.getmontecarlo.com");
  });
});

describe("phase3AddBigeyeMcp", () => {
  test("no-op when both credentials are absent", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["bigeye"]).toBeUndefined();
  });

  test("no-op when base_url is missing", async () => {
    const vault = createMockVault();
    await vault.set("bigeye.api_key", "key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["bigeye"]).toBeUndefined();
  });

  test("no-op when api_key is missing", async () => {
    const vault = createMockVault();
    await vault.set("bigeye.base_url", "https://app.bigeye.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["bigeye"]).toBeUndefined();
  });

  test("spawns sandboxed server with BIGEYE_BASE_URL and BIGEYE_API_KEY env + parsed host in manifest", async () => {
    const vault = createMockVault();
    await vault.set("bigeye.base_url", "https://app.bigeye.com");
    await vault.set("bigeye.api_key", "my-api-key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["bigeye"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "app.bigeye.com");
    expect(spec.env?.["BIGEYE_BASE_URL"]).toBe("https://app.bigeye.com");
    expect(spec.env?.["BIGEYE_API_KEY"]).toBe("my-api-key");
  });

  test("manifest contains parsed host from base_url", async () => {
    const vault = createMockVault();
    await vault.set("bigeye.base_url", "https://app.bigeye.com");
    await vault.set("bigeye.api_key", "key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["bigeye"];
    if (spec === undefined) return;
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network).toContain("app.bigeye.com");
  });

  test("spawns even when base_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("bigeye.base_url", "not a url");
    await vault.set("bigeye.api_key", "key");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigeyeMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["bigeye"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["BIGEYE_BASE_URL"]).toBe("not a url");
  });
});

describe("phase3AddVertexAiMcp", () => {
  test("no-op without gcp.credentials_json_path", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["vertex_ai"]).toBeUndefined();
  });

  test("spawns with default region when gcp.region is unset", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vertex_ai"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "us-central1-aiplatform.googleapis.com");
    expect(spec.env?.["VERTEX_AI_REGION"]).toBe("us-central1");
    expect(spec.env?.["GOOGLE_APPLICATION_CREDENTIALS"]).toBe("/etc/gcp.json");
    expect(spec.env?.["GOOGLE_CLOUD_PROJECT"]).toBeUndefined();
  });

  test("uses a safe custom region + propagates GOOGLE_CLOUD_PROJECT when project_id is set", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.project_id", "my-project");
    await vault.set("gcp.region", "europe-west4");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vertex_ai"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "europe-west4-aiplatform.googleapis.com");
    expect(spec.env?.["VERTEX_AI_REGION"]).toBe("europe-west4");
    expect(spec.env?.["GOOGLE_CLOUD_PROJECT"]).toBe("my-project");
  });

  test("falls back to default region when configured region has a leading dash (unsafe)", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.region", "-bad-region");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vertex_ai"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["VERTEX_AI_REGION"]).toBe("us-central1");
  });

  test("falls back to default region when configured region carries a control char (unsafe)", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.region", "us\x01central1");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vertex_ai"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["VERTEX_AI_REGION"]).toBe("us-central1");
  });

  test("falls back to default region when configured region is over-long (unsafe)", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.region", "a".repeat(1025));
    const servers: Record<string, ServerSpec> = {};
    await phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["vertex_ai"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["VERTEX_AI_REGION"]).toBe("us-central1");
  });
});
