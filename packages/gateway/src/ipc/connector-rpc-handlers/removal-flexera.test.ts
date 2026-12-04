// Phase 8 S5a-4: removing `flexera` deletes its key and its cost lines.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { readCostLines, replaceCostLines } from "../../finops/cost-line-store.ts";
import { handleConnectorRemove } from "./removal.ts";

let fixture: RpcFixture;
beforeEach(() => {
  fixture = createRpcFixture();
});
afterEach(() => fixture.cleanup());

test("connector remove flexera clears all three flexera keys and the flexera lines", async () => {
  fixture.localIndex.ensureConnectorSchedulerRegistration("flexera", 60_000, 1_700_000_000_000);
  await fixture.vault.set("flexera.refresh_token", "k");
  await fixture.vault.set("flexera.org_id", "12345");
  await fixture.vault.set("flexera.region", "eu");
  const line = {
    source: "flexera",
    provider: "aws",
    billingAccountId: "12345",
    billingPeriod: "2026-10",
    chargeDay: "2026-10-01",
    subAccountId: "111111111111",
    subAccountName: null,
    serviceName: "EC2",
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage" as const,
    billedCost: 3,
    effectiveCost: null,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: "flexera:12345:2026-10",
  };
  const db = fixture.localIndex.getDatabase();
  replaceCostLines(
    db,
    {
      source: "flexera",
      provider: "aws",
      billingAccountId: "12345",
      billingPeriod: "2026-10",
    },
    ["2026-10-01"],
    [line],
  );
  expect(readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" })).toHaveLength(1);
  const r = await handleConnectorRemove({
    rec: { serviceId: "flexera" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
    notify: fixture.notify,
  });
  expect(r.kind).toBe("hit");
  for (const k of ["refresh_token", "org_id", "region"]) {
    expect(await fixture.vault.get(`flexera.${k}`)).toBeNull();
  }
  expect(readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" })).toEqual([]);
});
