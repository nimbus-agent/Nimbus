// Which connector each metadata-only cloud entry runs, and the variable it is told the project in:
// the five share two builders, so a service name and its connector can drift apart.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { createMockVault } from "../../vault/mock.ts";
import { phase3AddBigqueryMcp, phase3AddCloudLoggingMcp } from "./phase3-cloud.ts";
import type { ServerSpec } from "./slot.ts";
import { addAwsServer } from "./testing/aws-tools.test-helpers.ts";

const SECRETS = {
  "aws.profile": "dev",
  "gcp.credentials_json_path": "/etc/gcp.json",
  "gcp.project_id": "my-project",
};

const CASES = [
  { add: phase3AddBigqueryMcp, serviceId: "bigquery", connector: "bigquery" },
  { add: phase3AddCloudLoggingMcp, serviceId: "cloud_logging", connector: "cloud-logging" },
  { add: addAwsServer("athena"), serviceId: "athena", connector: "athena" },
  { add: addAwsServer("cloudwatch"), serviceId: "cloudwatch", connector: "cloudwatch" },
  { add: addAwsServer("sagemaker"), serviceId: "sagemaker", connector: "sagemaker" },
] as const;

describe("the metadata-only cloud connectors", () => {
  for (const { add, serviceId, connector } of CASES) {
    test(`${serviceId} runs the ${connector} connector`, async () => {
      const vault = createMockVault();
      for (const [key, value] of Object.entries(SECRETS)) await vault.set(key, value);
      const servers: Record<string, ServerSpec> = {};
      await add(vault, servers, tmpdir());
      expect(Object.keys(servers)).toEqual([serviceId]);
      expect(servers[serviceId]?.args.at(-1)).toBe(connector);
    });
  }

  test("each gcloud one is told the project in its own variable", async () => {
    const vault = createMockVault();
    for (const [key, value] of Object.entries(SECRETS)) await vault.set(key, value);
    const servers: Record<string, ServerSpec> = {};
    await phase3AddBigqueryMcp(vault, servers, tmpdir());
    await phase3AddCloudLoggingMcp(vault, servers, tmpdir());
    expect(servers["bigquery"]?.env["BIGQUERY_PROJECT"]).toBe("my-project");
    expect(servers["bigquery"]?.env["GOOGLE_CLOUD_PROJECT"]).toBeUndefined();
    expect(servers["cloud_logging"]?.env["GOOGLE_CLOUD_PROJECT"]).toBe("my-project");
    expect(servers["cloud_logging"]?.env["BIGQUERY_PROJECT"]).toBeUndefined();
  });
});
