// The aws connector's network list at spawn: the hosts its tools call that do not depend on the
// stored region (connectors 0.28.0: the cost tools' fixed us-east-1 and global endpoints), and no
// regional host at all when no region is known. The regional hosts themselves are tested in
// `phase3-config.test.ts`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import { AWS_COST_HOSTS, phase3AddAwsMcp } from "./phase3-cloud.ts";
import type { ServerSpec } from "./slot.ts";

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
  await phase3AddAwsMcp(vault, servers, sandboxCwd);
  const raw = servers["aws"]?.env?.["NIMBUS_SANDBOX_POLICY_JSON"];
  if (raw === undefined) throw new Error("aws was not spawned");
  return (JSON.parse(raw) as { permissions: { network: string[] } }).permissions.network;
}

const KEYS = { "aws.access_key_id": "AKIA0001", "aws.secret_access_key": "SK0001" };

describe("phase3AddAwsMcp: the hosts that do not depend on the region", () => {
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
