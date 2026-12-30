import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import {
  phase3AddAzureMcp,
  phase3AddBigqueryMcp,
  phase3AddCloudLoggingMcp,
  phase3AddGcpMcp,
  phase3AddIacMcp,
  phase3AddVertexAiMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { addAwsServer } from "./testing/aws-tools.test-helpers.ts";
import { readSandboxPolicy, setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();
const { expectSandboxed } = fixture;

describe("the aws connector", () => {
  test("no-op when no creds present", async () => {
    const vault: NimbusVault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["aws"]).toBeUndefined();
  });

  test("no-op when only access_key_id is set (no secret + no region/profile)", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA000");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["aws"]).toBeUndefined();
  });

  test("spawns with full creds + region", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0001");
    await vault.set("aws.secret_access_key", "SK0001");
    await vault.set("aws.default_region", "us-east-1");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["aws"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["AWS_ACCESS_KEY_ID"]).toBe("AKIA0001");
    expect(spec.env?.["AWS_SECRET_ACCESS_KEY"]).toBe("SK0001");
    expect(spec.env?.["AWS_DEFAULT_REGION"]).toBe("us-east-1");
    // On Windows the program would print names in the system's own encoding.
    expect(spec.env?.["AWS_CLI_OUTPUT_ENCODING"]).toBe("UTF-8");
  });

  test("spawns with profile-only creds (no access keys)", async () => {
    const vault = createMockVault();
    await vault.set("aws.profile", "dev");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["aws"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    // The child cannot read `~/.aws`: it gets the credential, not the name.
    expect(spec.env?.["AWS_PROFILE"]).toBeUndefined();
    expect(spec.env?.["AWS_ACCESS_KEY_ID"]).toBe("ASIAEXPORTED");
  });

  test("spawns with full creds + profile + region: the keys, not the profile", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0001");
    await vault.set("aws.secret_access_key", "SK0001");
    await vault.set("aws.default_region", "us-west-2");
    await vault.set("aws.profile", "dev");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["aws"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["AWS_PROFILE"]).toBeUndefined();
    expect(spec.env?.["AWS_ACCESS_KEY_ID"]).toBe("AKIA0001");
  });
});

describe("phase3AddAzureMcp", () => {
  test("no-op when any of tenant/client/secret missing", async () => {
    const vault = createMockVault();
    await vault.set("azure.tenant_id", "T");
    await vault.set("azure.client_id", "C");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAzureMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["azure"]).toBeUndefined();
  });

  test("spawns when all three creds present", async () => {
    const vault = createMockVault();
    await vault.set("azure.tenant_id", "T");
    await vault.set("azure.client_id", "C");
    await vault.set("azure.client_secret", "S");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddAzureMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["azure"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["AZURE_TENANT_ID"]).toBe("T");
    expect(spec.env?.["AZURE_CLIENT_ID"]).toBe("C");
    expect(spec.env?.["AZURE_CLIENT_SECRET"]).toBe("S");
  });
});

describe("phase3AddGcpMcp", () => {
  test("no-op without credentials_json_path", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGcpMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["gcp"]).toBeUndefined();
  });

  test("spawns with GOOGLE_APPLICATION_CREDENTIALS set", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddGcpMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["gcp"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
    expect(spec.env?.["GOOGLE_APPLICATION_CREDENTIALS"]).toBe("/etc/gcp.json");
  });
});

describe("phase3AddIacMcp", () => {
  test("no-op when iac.enabled is unset", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIacMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["iac"]).toBeUndefined();
  });

  test("no-op when iac.enabled is not exactly '1'", async () => {
    const vault = createMockVault();
    await vault.set("iac.enabled", "0");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIacMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["iac"]).toBeUndefined();
  });

  test("spawns when iac.enabled='1'", async () => {
    const vault = createMockVault();
    await vault.set("iac.enabled", "1");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddIacMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["iac"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec);
  });
});

describe("phase3AddBigqueryMcp", () => {
  test("no-op without gcp.credentials_json_path", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigqueryMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["bigquery"]).toBeUndefined();
  });

  test("spawns without BIGQUERY_PROJECT when project_id unset", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigqueryMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["bigquery"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["BIGQUERY_PROJECT"]).toBeUndefined();
  });

  test("propagates BIGQUERY_PROJECT when project_id is set", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.project_id", "my-project");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigqueryMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["bigquery"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["BIGQUERY_PROJECT"]).toBe("my-project");
  });
});

describe("phase3AddCloudLoggingMcp", () => {
  test("no-op without gcp.credentials_json_path", async () => {
    const vault = createMockVault();
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCloudLoggingMcp(vault, servers, fixture.SANDBOX_CWD);
    expect(servers["cloud_logging"]).toBeUndefined();
  });

  test("propagates GOOGLE_CLOUD_PROJECT when project_id is set", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.project_id", "my-project");
    const servers: Record<string, ServerSpec> = {};
    await phase3AddCloudLoggingMcp(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["cloud_logging"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expect(spec.env?.["GOOGLE_CLOUD_PROJECT"]).toBe("my-project");
  });
});

describe("AWS-family regional connectors (athena / cloudwatch / sagemaker)", () => {
  // Profile-only creds have an empty region → the per-region host arm is `[]`.
  test("athena: no regional host added when region is empty (profile-only creds)", async () => {
    const vault = createMockVault();
    await vault.set("aws.profile", "dev");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("athena")(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["athena"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    const manifest = readSandboxPolicy(spec);
    expect(manifest.permissions.network.some((h) => h.startsWith("athena."))).toBe(false);
  });

  test("athena: regional host added when region is configured", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA1");
    await vault.set("aws.secret_access_key", "SK1");
    await vault.set("aws.default_region", "eu-west-1");
    const servers: Record<string, ServerSpec> = {};
    await addAwsServer("athena")(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers["athena"];
    expect(spec).toBeDefined();
    if (spec === undefined) return;
    expectSandboxed(spec, "athena.eu-west-1.amazonaws.com");
  });

  test("cloudwatch: no regional host when region empty; added when configured", async () => {
    const vaultNoRegion = createMockVault();
    await vaultNoRegion.set("aws.profile", "dev");
    const s1: Record<string, ServerSpec> = {};
    await addAwsServer("cloudwatch")(vaultNoRegion, s1, fixture.SANDBOX_CWD);
    const spec1 = s1["cloudwatch"];
    expect(spec1).toBeDefined();
    if (spec1 !== undefined) {
      const m1 = readSandboxPolicy(spec1);
      expect(m1.permissions.network.some((h) => h.startsWith("logs."))).toBe(false);
    }

    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA1");
    await vault.set("aws.secret_access_key", "SK1");
    await vault.set("aws.default_region", "us-east-2");
    const s2: Record<string, ServerSpec> = {};
    await addAwsServer("cloudwatch")(vault, s2, fixture.SANDBOX_CWD);
    const spec2 = s2["cloudwatch"];
    expect(spec2).toBeDefined();
    if (spec2 === undefined) return;
    expectSandboxed(spec2, "logs.us-east-2.amazonaws.com");
  });

  test("sagemaker: no regional host when region empty; added when configured", async () => {
    const vaultNoRegion = createMockVault();
    await vaultNoRegion.set("aws.profile", "dev");
    const s1: Record<string, ServerSpec> = {};
    await addAwsServer("sagemaker")(vaultNoRegion, s1, fixture.SANDBOX_CWD);
    const spec1 = s1["sagemaker"];
    expect(spec1).toBeDefined();
    if (spec1 !== undefined) {
      const m1 = readSandboxPolicy(spec1);
      expect(m1.permissions.network.some((h) => h.startsWith("api.sagemaker."))).toBe(false);
    }

    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA1");
    await vault.set("aws.secret_access_key", "SK1");
    await vault.set("aws.default_region", "ap-south-1");
    const s2: Record<string, ServerSpec> = {};
    await addAwsServer("sagemaker")(vault, s2, fixture.SANDBOX_CWD);
    const spec2 = s2["sagemaker"];
    expect(spec2).toBeDefined();
    if (spec2 === undefined) return;
    expectSandboxed(spec2, "api.sagemaker.ap-south-1.amazonaws.com");
  });
});

describe("GCP MCP spawns authenticate as the configured key (gcloud reads CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE)", () => {
  const cases = [
    ["gcp", phase3AddGcpMcp],
    ["bigquery", phase3AddBigqueryMcp],
    ["cloud_logging", phase3AddCloudLoggingMcp],
    ["vertex_ai", phase3AddVertexAiMcp],
  ] as const;

  for (const [serverId, add] of cases) {
    test(`${serverId}: both credential variables carry the key path`, async () => {
      const vault = createMockVault();
      await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
      await vault.set("gcp.project_id", "acme-prod");
      const servers: Record<string, ServerSpec> = {};
      await add(vault, servers, fixture.SANDBOX_CWD);
      const spec = servers[serverId];
      expect(spec).toBeDefined();
      expect(spec?.env?.["CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"]).toBe("/etc/gcp.json");
      expect(spec?.env?.["GOOGLE_APPLICATION_CREDENTIALS"]).toBe("/etc/gcp.json");
    });
  }
});

describe("GCP MCP spawns support gcloud login mode (no key file configured)", () => {
  const cases = [
    ["gcp", phase3AddGcpMcp],
    ["bigquery", phase3AddBigqueryMcp],
    ["cloud_logging", phase3AddCloudLoggingMcp],
    ["vertex_ai", phase3AddVertexAiMcp],
  ] as const;

  for (const [serverId, add] of cases) {
    test(`${serverId}: starts in gcloud login mode with no credential override`, async () => {
      const vault = createMockVault();
      await vault.set("gcp.auth_source", "gcloud");
      await vault.set("gcp.project_id", "acme-prod");
      const servers: Record<string, ServerSpec> = {};
      await add(vault, servers, fixture.SANDBOX_CWD);
      const spec = servers[serverId];
      expect(spec).toBeDefined();
      expect(spec?.env?.["CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"]).toBeUndefined();
      expect(spec?.env?.["GOOGLE_APPLICATION_CREDENTIALS"]).toBeUndefined();
    });
  }
});
