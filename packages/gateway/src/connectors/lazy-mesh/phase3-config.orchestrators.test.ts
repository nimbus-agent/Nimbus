import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import {
  phase3AddAirflowMcp,
  phase3AddDagsterMcp,
  phase3AddDbtMcp,
  phase3AddPrefectMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("phase3AddDbtMcp", () => {
  test("no-op without dbt.token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDbtMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dbt"]).toBeUndefined();
  });

  test("no-op when dbt.token is whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("dbt.token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDbtMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dbt"]).toBeUndefined();
  });

  test("spawns with DBT_TOKEN set + cloud.getdbt.com in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("dbt.token", "dbt-test-token");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDbtMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dbt"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "cloud.getdbt.com");
    expect(spec.env?.["DBT_TOKEN"]).toBe("dbt-test-token");
    expect(spec.env?.["DBT_API_BASE"]).toBeUndefined();
  });

  test("api_base override propagates as DBT_API_BASE env when present", async () => {
    const vault = createMockVault();
    await vault.set("dbt.token", "tok");
    await vault.set("dbt.api_base", "https://emea.dbt.com");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDbtMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dbt"];
    if (spec === undefined) throw new Error("expected spec");
    expect(spec.env?.["DBT_API_BASE"]).toBe("https://emea.dbt.com");
    // The host DBT_API_BASE points at must be reachable, not only the default (#1533).
    const network = readSandboxPolicy(spec).permissions.network;
    expect(network).toContain("emea.dbt.com");
    expect(network).toContain("cloud.getdbt.com");
  });
});

describe("phase3AddAirflowMcp", () => {
  test("no-op without airflow.base_url + airflow.username + airflow.password", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["airflow"]).toBeUndefined();
  });

  test("no-op when password is missing", async () => {
    const vault = createMockVault();
    await vault.set("airflow.base_url", "https://airflow.example.com");
    await vault.set("airflow.username", "admin");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["airflow"]).toBeUndefined();
  });

  test("no-op when username is missing", async () => {
    const vault = createMockVault();
    await vault.set("airflow.base_url", "https://airflow.example.com");
    await vault.set("airflow.password", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["airflow"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("airflow.base_url", "   ");
    await vault.set("airflow.username", "   ");
    await vault.set("airflow.password", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["airflow"]).toBeUndefined();
  });

  test("spawns with AIRFLOW_URL/USERNAME/PASSWORD env + parsed host in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("airflow.base_url", "https://airflow.example.com");
    await vault.set("airflow.username", "admin");
    await vault.set("airflow.password", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["airflow"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "airflow.example.com");
    expect(spec.env?.["AIRFLOW_URL"]).toBe("https://airflow.example.com");
    expect(spec.env?.["AIRFLOW_USERNAME"]).toBe("admin");
    expect(spec.env?.["AIRFLOW_PASSWORD"]).toBe("secret");
  });

  test("spawns even when airflow.base_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("airflow.base_url", "not a url");
    await vault.set("airflow.username", "admin");
    await vault.set("airflow.password", "secret");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAirflowMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["airflow"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["AIRFLOW_URL"]).toBe("not a url");
  });
});

describe("phase3AddPrefectMcp", () => {
  test("no-op without prefect.api_url + prefect.api_key", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["prefect"]).toBeUndefined();
  });

  test("no-op when api_key is missing", async () => {
    const vault = createMockVault();
    await vault.set("prefect.api_url", "https://api.prefect.cloud/api/accounts/a/workspaces/w");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["prefect"]).toBeUndefined();
  });

  test("no-op when api_url is missing", async () => {
    const vault = createMockVault();
    await vault.set("prefect.api_key", "pnu_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["prefect"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("prefect.api_url", "   ");
    await vault.set("prefect.api_key", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["prefect"]).toBeUndefined();
  });

  test("spawns with PREFECT_API_URL/API_KEY env + parsed host in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("prefect.api_url", "https://api.prefect.cloud/api/accounts/a/workspaces/w");
    await vault.set("prefect.api_key", "pnu_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["prefect"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "api.prefect.cloud");
    expect(spec.env?.["PREFECT_API_URL"]).toBe(
      "https://api.prefect.cloud/api/accounts/a/workspaces/w",
    );
    expect(spec.env?.["PREFECT_API_KEY"]).toBe("pnu_test");
  });

  test("spawns even when prefect.api_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("prefect.api_url", "not a url");
    await vault.set("prefect.api_key", "pnu_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddPrefectMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["prefect"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["PREFECT_API_URL"]).toBe("not a url");
  });
});

describe("phase3AddDagsterMcp", () => {
  test("no-op without dagster.base_url + dagster.api_token", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dagster"]).toBeUndefined();
  });

  test("no-op when api_token is missing", async () => {
    const vault = createMockVault();
    await vault.set("dagster.base_url", "https://my-org.dagster.cloud/prod");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dagster"]).toBeUndefined();
  });

  test("no-op when base_url is missing", async () => {
    const vault = createMockVault();
    await vault.set("dagster.api_token", "tok_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dagster"]).toBeUndefined();
  });

  test("no-op when credentials are whitespace-only", async () => {
    const vault = createMockVault();
    await vault.set("dagster.base_url", "   ");
    await vault.set("dagster.api_token", "   ");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["dagster"]).toBeUndefined();
  });

  test("spawns with DAGSTER_BASE_URL/API_TOKEN env + parsed host in manifest network list", async () => {
    const vault = createMockVault();
    await vault.set("dagster.base_url", "https://my-org.dagster.cloud/prod");
    await vault.set("dagster.api_token", "tok_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dagster"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "my-org.dagster.cloud");
    expect(spec.env?.["DAGSTER_BASE_URL"]).toBe("https://my-org.dagster.cloud/prod");
    expect(spec.env?.["DAGSTER_API_TOKEN"]).toBe("tok_test");
  });

  test("spawns even when dagster.base_url is not a parseable URL (hostname=null branch)", async () => {
    const vault = createMockVault();
    await vault.set("dagster.base_url", "not a url");
    await vault.set("dagster.api_token", "tok_test");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddDagsterMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["dagster"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["DAGSTER_BASE_URL"]).toBe("not a url");
  });
});
