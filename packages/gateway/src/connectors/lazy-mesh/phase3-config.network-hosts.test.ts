import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { manifestForFirstParty } from "./first-party-manifests.ts";
import {
  phase3AddDatadogMcp,
  phase3AddFastmailMcp,
  phase3AddFlagsmithMcp,
  phase3AddGcpMcp,
  phase3AddLaunchdarklyMcp,
  phase3AddSentryMcp,
  phase3AddSonarqubeMcp,
  phase3AddVertexAiMcp,
  phase3AddWizMcp,
} from "./phase3-config.ts";
import type { ServerSpec } from "./slot.ts";
import { addAwsServer } from "./testing/aws-tools.test-helpers.ts";
import { setupPhase3ConfigTests } from "./testing/phase3-config.test-helpers.ts";

const fixture = setupPhase3ConfigTests();

describe("a host the connector calls is in its network list", () => {
  type Add = (
    vault: NimbusVault,
    servers: Record<string, ServerSpec>,
    sandboxCwd: string,
  ) => Promise<void>;

  async function spawned(
    add: Add,
    service: string,
    secrets: Readonly<Record<string, string>>,
  ): Promise<{ network: string[]; owner: string[] | undefined }> {
    const vault = createMockVault();
    for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
    const servers: Record<string, ServerSpec> = {};
    await add(vault, servers, fixture.SANDBOX_CWD);
    const raw = servers[service]?.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}";
    const policy = JSON.parse(raw) as {
      permissions: { network: string[] };
      ownerConfiguredNetwork?: string[];
    };
    return { network: policy.permissions.network, owner: policy.ownerConfiguredNetwork };
  }

  const stored: ReadonlyArray<{
    name: string;
    add: Add;
    service: string;
    secrets: Readonly<Record<string, string>>;
    expected: readonly string[];
  }> = [
    {
      name: "a self-hosted sentry",
      add: phase3AddSentryMcp,
      service: "sentry",
      secrets: {
        "sentry.auth_token": "t",
        "sentry.org_slug": "o",
        "sentry.url": "https://sentry.acme.test:9000",
      },
      expected: ["sentry.acme.test:9000"],
    },
    {
      name: "a self-hosted sonarqube",
      add: phase3AddSonarqubeMcp,
      service: "sonarqube",
      secrets: { "sonarqube.token": "t", "sonarqube.url": "http://sonar.acme.test:9000" },
      expected: ["sonar.acme.test:9000"],
    },
    {
      name: "a wiz tenant's api and auth urls",
      add: phase3AddWizMcp,
      service: "wiz",
      secrets: {
        "wiz.client_id": "c",
        "wiz.client_secret": "s",
        "wiz.api_url": "https://api.us17.app.wiz.test/graphql",
        "wiz.auth_url": "https://auth.gov.wiz.test/oauth/token",
      },
      expected: ["api.us17.app.wiz.test", "auth.gov.wiz.test"],
    },
    {
      name: "a launchdarkly base url",
      add: phase3AddLaunchdarklyMcp,
      service: "launchdarkly",
      secrets: { "launchdarkly.token": "t", "launchdarkly.base_url": "https://ld.acme.test" },
      expected: ["ld.acme.test"],
    },
    {
      name: "a self-hosted flagsmith",
      add: phase3AddFlagsmithMcp,
      service: "flagsmith",
      secrets: { "flagsmith.token": "t", "flagsmith.api_base": "https://flags.acme.test" },
      expected: ["flags.acme.test"],
    },
    {
      name: "a fastmail base url",
      add: phase3AddFastmailMcp,
      service: "fastmail",
      secrets: { "fastmail.api_token": "t", "fastmail.base_url": "https://jmap.acme.test" },
      expected: ["jmap.acme.test"],
    },
  ];

  for (const c of stored) {
    test(`${c.name} is declared, and labelled as the owner's`, async () => {
      const { network, owner } = await spawned(c.add, c.service, c.secrets);
      for (const host of c.expected) expect(network).toContain(host);
      expect([...(owner ?? [])].sort()).toEqual([...c.expected].sort());
    });
  }

  test("with no stored url, sentry keeps the fixed list and no label", async () => {
    const { network, owner } = await spawned(phase3AddSentryMcp, "sentry", {
      "sentry.auth_token": "t",
      "sentry.org_slug": "o",
    });
    expect(network).toEqual(["sentry.io"]);
    expect(owner).toBeUndefined();
  });

  test("a datadog site declares api.<site>, built in code so not the owner's", async () => {
    const { network, owner } = await spawned(phase3AddDatadogMcp, "datadog", {
      "datadog.api_key": "a",
      "datadog.app_key": "b",
      "datadog.site": "datadoghq.eu",
    });
    expect(network).toContain("api.datadoghq.eu");
    expect(owner).toBeUndefined();
  });

  const awsKeys = {
    "aws.access_key_id": "AKIA0001",
    "aws.secret_access_key": "SK0001",
    "aws.default_region": "eu-west-1",
  };

  test("aws declares the regional endpoint of every service its tools call", async () => {
    const { network, owner } = await spawned(addAwsServer("aws"), "aws", awsKeys);
    for (const service of ["ecs", "lambda", "ec2", "sts"]) {
      expect(network).toContain(`${service}.eu-west-1.amazonaws.com`);
    }
    expect(owner).toBeUndefined();
  });

  test("a China region takes the amazonaws.com.cn suffix", async () => {
    const { network } = await spawned(addAwsServer("aws"), "aws", {
      ...awsKeys,
      "aws.default_region": "cn-north-1",
    });
    expect(network).toContain("ecs.cn-north-1.amazonaws.com.cn");
  });

  const awsFamily: ReadonlyArray<[string, Add, string]> = [
    ["athena", addAwsServer("athena"), "athena.eu-west-1.amazonaws.com"],
    ["cloudwatch", addAwsServer("cloudwatch"), "logs.eu-west-1.amazonaws.com"],
    ["sagemaker", addAwsServer("sagemaker"), "api.sagemaker.eu-west-1.amazonaws.com"],
  ];
  for (const [service, add, serviceHost] of awsFamily) {
    test(`${service} declares its service host and regional STS`, async () => {
      const { network } = await spawned(add, service, awsKeys);
      expect(network).toContain(serviceHost);
      expect(network).toContain("sts.eu-west-1.amazonaws.com");
    });
  }

  test("gcp declares the Cloud Run host of the stored region", async () => {
    const { network, owner } = await spawned(phase3AddGcpMcp, "gcp", {
      "gcp.credentials_json_path": "/tmp/k.json",
      "gcp.region": "europe-west1",
    });
    expect(network).toContain("europe-west1-run.googleapis.com");
    expect(network).toContain("run.googleapis.com");
    expect(network).toContain("container.googleapis.com");
    expect(owner).toBeUndefined();
  });
});

describe("a spawn carries the wildcard hosts of the manifest key it spawns under", () => {
  type Add = (
    vault: NimbusVault,
    servers: Record<string, ServerSpec>,
    sandboxCwd: string,
  ) => Promise<void>;

  const awsKeys = {
    "aws.access_key_id": "AKIA0001",
    "aws.secret_access_key": "SK0001",
    "aws.default_region": "eu-west-1",
  };
  const gcpKeys = { "gcp.credentials_json_path": "/etc/gcp.json" };

  // Spawn-site keys, not the table's: a rename of either side breaks exactly one of these.
  const cases: ReadonlyArray<[string, Add, Readonly<Record<string, string>>]> = [
    ["aws", addAwsServer("aws"), awsKeys],
    ["athena", addAwsServer("athena"), awsKeys],
    ["cloudwatch", addAwsServer("cloudwatch"), awsKeys],
    ["sagemaker", addAwsServer("sagemaker"), awsKeys],
    ["gcp", phase3AddGcpMcp, { ...gcpKeys, "gcp.region": "europe-west1" }],
    ["vertex_ai", phase3AddVertexAiMcp, gcpKeys],
  ];

  for (const [service, add, secrets] of cases) {
    test(`${service}: the policy on the wire holds the table's patterns, apart from the hosts`, async () => {
      const vault = createMockVault();
      for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
      const servers: Record<string, ServerSpec> = {};
      await add(vault, servers, fixture.SANDBOX_CWD);
      const spec = servers[service];
      expect(spec).toBeDefined();
      if (spec === undefined) return;
      const policy = JSON.parse(spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as {
        permissions: { network: string[] };
        firstPartyWildcardHosts?: string[];
      };
      expect(policy.firstPartyWildcardHosts?.length ?? 0).toBeGreaterThan(0);
      expect(policy.firstPartyWildcardHosts).toEqual([
        ...(manifestForFirstParty(service).firstPartyWildcardHosts ?? []),
      ]);
      expect(policy.permissions.network.some((h) => h.includes("*"))).toBe(false);
    });
  }
});
