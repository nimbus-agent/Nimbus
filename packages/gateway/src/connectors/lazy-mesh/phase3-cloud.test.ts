// The aws and gcp connectors' network lists at spawn: the hosts their tools call that do not depend
// on the stored region (the cost tools' fixed endpoints: aws in connectors 0.28.0, gcp in 0.30.0),
// and, for aws, no regional host at all when no region is known. The regional hosts themselves are
// tested in `phase3-config.test.ts`; gcp's unsafe-region case is here, with its cost hosts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import { AWS_COST_HOSTS } from "./connector-spawns.ts";
import { manifestForFirstParty } from "./first-party-manifests.ts";
import { GCP_COST_HOSTS, phase3AddGcpMcp } from "./phase3-cloud.ts";
import type { ServerSpec } from "./slot.ts";
import { addAwsServer } from "./testing/aws-tools.test-helpers.ts";

let sandboxCwd: string;
beforeAll(() => {
  sandboxCwd = mkdtempSync(join(tmpdir(), "nimbus-phase3-cloud-test-"));
});
afterAll(() => {
  if (sandboxCwd) rmSync(sandboxCwd, { recursive: true, force: true });
});

/** The network list the aws spawn's sandbox policy declares, for these stored secrets. */
async function awsNetwork(secrets: Readonly<Record<string, string>>): Promise<string[]> {
  const vault = createMockVault();
  for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
  const servers: Record<string, ServerSpec> = {};
  await addAwsServer("aws")(vault, servers, sandboxCwd);
  const raw = servers["aws"]?.env?.["NIMBUS_SANDBOX_POLICY_JSON"];
  if (raw === undefined) throw new Error("aws was not spawned");
  return (JSON.parse(raw) as { permissions: { network: string[] } }).permissions.network;
}

const KEYS = { "aws.access_key_id": "AKIA0001", "aws.secret_access_key": "SK0001" };

describe("the aws connector: the hosts that do not depend on the region", () => {
  test("the cost tools' hosts are the us-east-1 Cost Explorer and Cost Optimization Hub, and global Budgets", () => {
    expect(AWS_COST_HOSTS).toEqual([
      "ce.us-east-1.amazonaws.com",
      "cost-optimization-hub.us-east-1.amazonaws.com",
      "budgets.amazonaws.com",
    ]);
  });

  test("they are declared whatever the stored region, a China region included", async () => {
    for (const region of ["eu-west-1", "cn-north-1"]) {
      const network = await awsNetwork({ ...KEYS, "aws.default_region": region });
      for (const host of AWS_COST_HOSTS) expect(network, `${region}: ${host}`).toContain(host);
      expect(network, region).toContain(
        `ecs.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`,
      );
    }
  });

  test("with no known region, no regional host is added: only the cost tools' fixed ones", async () => {
    const network = await awsNetwork({ "aws.profile": "dev" });
    expect(network.filter((h) => h.split(".").length > 3)).toEqual([
      "ce.us-east-1.amazonaws.com",
      "cost-optimization-hub.us-east-1.amazonaws.com",
    ]);
    expect(network).toContain("budgets.amazonaws.com");
  });
});

/** The network list the gcp spawn's sandbox policy declares, for these stored secrets. */
async function gcpNetwork(secrets: Readonly<Record<string, string>>): Promise<string[]> {
  const vault = createMockVault();
  for (const [key, value] of Object.entries(secrets)) await vault.set(key, value);
  const servers: Record<string, ServerSpec> = {};
  await phase3AddGcpMcp(vault, servers, sandboxCwd);
  const spec = servers["gcp"];
  if (spec === undefined) throw new Error("gcp was not spawned");
  const raw = spec.env?.["NIMBUS_SANDBOX_POLICY_JSON"];
  if (raw === undefined) throw new Error("gcp has no sandbox policy");
  return (JSON.parse(raw) as { permissions: { network: string[] } }).permissions.network;
}

describe("phase3AddGcpMcp: the cost tools' hosts", () => {
  test("they are the BigQuery billing export, Cloud Billing budgets and Recommender", () => {
    expect(GCP_COST_HOSTS).toEqual([
      "bigquery.googleapis.com",
      "billingbudgets.googleapis.com",
      "recommender.googleapis.com",
    ]);
  });

  test("they are declared with a key file or a gcloud login, with or without a stored region", async () => {
    for (const secrets of [
      { "gcp.credentials_json_path": "/keys/sa.json" },
      { "gcp.auth_source": "gcloud", "gcp.region": "europe-west1" },
    ]) {
      const network = await gcpNetwork(secrets);
      for (const host of GCP_COST_HOSTS) expect(network, host).toContain(host);
      expect(network).toContain("oauth2.googleapis.com");
    }
    expect(
      await gcpNetwork({ "gcp.auth_source": "gcloud", "gcp.region": "europe-west1" }),
    ).toContain("europe-west1-run.googleapis.com");
  });

  test("with an unsafe stored region, no regional host: only the manifest's and the cost tools'", async () => {
    const network = await gcpNetwork({
      "gcp.credentials_json_path": "/tmp/k.json",
      "gcp.region": "-bad",
    });
    expect(network).toEqual([
      ...manifestForFirstParty("gcp").permissions.network,
      ...GCP_COST_HOSTS,
    ]);
  });
});
