// Phase 8 S5a-4: removing `cloudhealth` deletes its key and its cost lines.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { readCostLines, replaceCostLines } from "../../finops/cost-line-store.ts";
import { handleConnectorRemove } from "./removal.ts";

let fixture: RpcFixture;
beforeEach(() => {
  fixture = createRpcFixture();
});
afterEach(() => fixture.cleanup());

test("connector remove cloudhealth clears cloudhealth.api_key and the cloudhealth lines", async () => {
  fixture.localIndex.ensureConnectorSchedulerRegistration("cloudhealth", 60_000, 1_700_000_000_000);
  await fixture.vault.set("cloudhealth.api_key", "k");
  const line = {
    source: "cloudhealth",
    provider: "aws",
    billingAccountId: "cloudhealth",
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
    importId: "cloudhealth:cloudhealth:2026-10",
  };
  const db = fixture.localIndex.getDatabase();
  replaceCostLines(
    db,
    {
      source: "cloudhealth",
      provider: "aws",
      billingAccountId: "cloudhealth",
      billingPeriod: "2026-10",
    },
    ["2026-10-01"],
    [line],
  );
  expect(readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" })).toHaveLength(1);
  const r = await handleConnectorRemove({
    rec: { serviceId: "cloudhealth" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
    notify: fixture.notify,
  });
  expect(r.kind).toBe("hit");
  expect(await fixture.vault.get("cloudhealth.api_key")).toBeNull();
  expect(readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" })).toEqual([]);
});
