import { describe, expect, spyOn, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { manifestRefusals } from "./first-party-manifests.ts";
import {
  phase3AddDatadogMcp,
  phase3AddGcpMcp,
  phase3AddImapMcp,
  phase3AddProtonmailMcp,
  phase3AddSentryMcp,
  phase3AddSnowflakeMcp,
  phase3AddVertexAiMcp,
} from "./phase3-config.ts";
import { awsRegionalHosts, isSafeRegion } from "./phase3-shared.ts";
import type { ServerSpec } from "./slot.ts";
import { addAwsServer } from "./testing/aws-tools.test-helpers.ts";
import { setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();

describe("a region is validated before any host is built from it", () => {
  const INJECTION = 'x")) (allow network*) (host "y';

  async function policyAndEnv(
    add: (
      vault: NimbusVault,
      servers: Record<string, ServerSpec>,
      sandboxCwd: string,
    ) => Promise<void>,
    service: string,
    secrets: Readonly<Record<string, string>>,
  ): Promise<{ network: string[]; env: Record<string, string | undefined> | undefined }> {
    const vault = createMockVault();
    for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
    const servers: Record<string, ServerSpec> = {};
    await add(vault, servers, fixture.SANDBOX_CWD);
    const spec = servers[service];
    const raw = spec?.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? '{"permissions":{"network":[]}}';
    const policy = JSON.parse(raw) as { permissions: { network: string[] } };
    return { network: policy.permissions.network, env: spec?.env };
  }

  test("isSafeRegion takes real regions and refuses everything else", () => {
    for (const good of ["us-east-1", "eu-west-1", "us-gov-west-1", "cn-north-1", "us-central1"]) {
      expect(isSafeRegion(good)).toBe(true);
    }
    for (const bad of [
      "",
      'us-east-1"',
      INJECTION,
      "-bad",
      "US-EAST-1",
      "us east 1",
      "us.east",
      "us-east-1\n",
      "a".repeat(65),
    ]) {
      expect(isSafeRegion(bad)).toBe(false);
    }
  });

  test("awsRegionalHosts builds nothing from a bad region", () => {
    expect(awsRegionalHosts(INJECTION, ["ecs"])).toEqual([]);
    expect(awsRegionalHosts("", ["ecs"])).toEqual([]);
  });

  const awsFamily = [
    ["aws", addAwsServer("aws")],
    ["athena", addAwsServer("athena")],
    ["cloudwatch", addAwsServer("cloudwatch")],
    ["sagemaker", addAwsServer("sagemaker")],
  ] as const;
  for (const [service, add] of awsFamily) {
    test(`${service}: a stored region with a quote reaches no host and no env`, async () => {
      const { network, env } = await policyAndEnv(add, service, {
        "aws.profile": "dev",
        "aws.default_region": INJECTION,
      });
      expect(env).toBeDefined();
      expect(network.filter((h) => h.includes('"'))).toEqual([]);
      expect(env?.["AWS_DEFAULT_REGION"]).toBeUndefined();
    });

    test(`${service}: keys with only a bad region count as no region, so no spawn`, async () => {
      const { env } = await policyAndEnv(add, service, {
        "aws.access_key_id": "AKIA0001",
        "aws.secret_access_key": "SK0001",
        "aws.default_region": INJECTION,
      });
      expect(env).toBeUndefined();
    });
  }

  test("gcp: a stored region with a quote reaches no host", async () => {
    const { network, env } = await policyAndEnv(phase3AddGcpMcp, "gcp", {
      "gcp.credentials_json_path": "/tmp/k.json",
      "gcp.region": INJECTION,
    });
    expect(env).toBeDefined();
    expect(network.filter((h) => h.includes('"'))).toEqual([]);
  });

  test("vertex_ai: a stored region with a quote falls back to the default", async () => {
    const { network, env } = await policyAndEnv(phase3AddVertexAiMcp, "vertex_ai", {
      "gcp.credentials_json_path": "/tmp/k.json",
      "gcp.region": INJECTION,
    });
    expect(network.filter((h) => h.includes('"'))).toEqual([]);
    expect(network).toContain("us-central1-aiplatform.googleapis.com");
    expect(env?.["VERTEX_AI_REGION"]).toBe("us-central1");
  });
});

describe("a stored value cannot carry a quote into the network list", () => {
  const QUOTED = 'x")) (allow network*) (host "y';

  async function network(
    add: (
      vault: NimbusVault,
      servers: Record<string, ServerSpec>,
      sandboxCwd: string,
    ) => Promise<void>,
    service: string,
    secrets: Readonly<Record<string, string>>,
  ): Promise<string[]> {
    const vault = createMockVault();
    for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
    const servers: Record<string, ServerSpec> = {};
    await add(vault, servers, fixture.SANDBOX_CWD);
    expect(servers[service]).toBeDefined();
    const raw = servers[service]?.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}";
    return (JSON.parse(raw) as { permissions: { network: string[] } }).permissions.network;
  }

  const cases = [
    [
      "imap.host",
      phase3AddImapMcp,
      "imap",
      { "imap.host": QUOTED, "imap.username": "u", "imap.password": "p" },
    ],
    [
      "protonmail.imap_host",
      phase3AddProtonmailMcp,
      "protonmail",
      { "protonmail.username": "u", "protonmail.password": "p", "protonmail.imap_host": QUOTED },
    ],
    [
      "snowflake.account",
      phase3AddSnowflakeMcp,
      "snowflake",
      { "snowflake.account": QUOTED, "snowflake.oauth_token": "t" },
    ],
    [
      "datadog.site",
      phase3AddDatadogMcp,
      "datadog",
      { "datadog.api_key": "a", "datadog.app_key": "b", "datadog.site": 'a"b.com' },
    ],
    [
      "sentry.url",
      phase3AddSentryMcp,
      "sentry",
      { "sentry.auth_token": "t", "sentry.org_slug": "o", "sentry.url": 'https://a"b.com' },
    ],
  ] as const;

  for (const [name, add, service, secrets] of cases) {
    test(`${name}`, async () => {
      const hosts = await network(add, service, secrets);
      expect(hosts.filter((h) => h.includes('"'))).toEqual([]);
    });
  }
});

describe("a refused region is reported, by service and never by value", () => {
  async function warnsFor(run: () => Promise<void>): Promise<unknown[]> {
    const warn = spyOn(manifestRefusals, "warn").mockImplementation(() => {});
    try {
      await run();
      const text = JSON.stringify(warn.mock.calls);
      expect(text).not.toContain("BAD REGION");
      return warn.mock.calls.map((c) => c[0]);
    } finally {
      warn.mockRestore();
    }
  }

  test("aws with a bad region", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0001");
    await vault.set("aws.secret_access_key", "SK0001");
    await vault.set("aws.default_region", "BAD REGION");
    const servers: Record<string, ServerSpec> = {};
    const calls = await warnsFor(() => addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD));
    expect(calls).toEqual([{ serviceId: "aws" }]);
  });

  test("the shared credential is read once, so the report names aws", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0001");
    await vault.set("aws.secret_access_key", "SK0001");
    await vault.set("aws.default_region", "BAD REGION");
    const servers: Record<string, ServerSpec> = {};
    const calls = await warnsFor(() => addAwsServer("athena")(vault, servers, fixture.SANDBOX_CWD));
    expect(calls).toEqual([{ serviceId: "aws" }]);
  });

  test("a good region is silent", async () => {
    const vault = createMockVault();
    await vault.set("aws.access_key_id", "AKIA0001");
    await vault.set("aws.secret_access_key", "SK0001");
    await vault.set("aws.default_region", "us-east-1");
    const servers: Record<string, ServerSpec> = {};
    expect(await warnsFor(() => addAwsServer("aws")(vault, servers, fixture.SANDBOX_CWD))).toEqual(
      [],
    );
  });

  test("gcp with a bad region", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.region", "BAD REGION");
    const servers: Record<string, ServerSpec> = {};
    const calls = await warnsFor(() => phase3AddGcpMcp(vault, servers, fixture.SANDBOX_CWD));
    expect(calls).toEqual([{ serviceId: "gcp" }]);
  });

  test("vertex_ai with a bad region", async () => {
    const vault = createMockVault();
    await vault.set("gcp.credentials_json_path", "/etc/gcp.json");
    await vault.set("gcp.region", "BAD REGION");
    const servers: Record<string, ServerSpec> = {};
    const calls = await warnsFor(() => phase3AddVertexAiMcp(vault, servers, fixture.SANDBOX_CWD));
    expect(calls).toEqual([{ serviceId: "vertex_ai" }]);
  });
});
