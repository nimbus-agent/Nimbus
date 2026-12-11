// Phase 8 S5c: the real `createSchedulerWithMesh` gives the IaC host an Infracost runner only with a
// sandbox runner and never in a demo-rooted gateway (I41).
import { afterEach, describe, expect, it } from "bun:test";
import {
  buildSchedulerHarness,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";

let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe("createSchedulerWithMesh: the Infracost runner (Phase 8 S5c)", () => {
  it("with a sandbox runner the IaC host carries the reader and the estimator", async () => {
    h = await buildSchedulerHarness({
      withUserMcpCanConfine: true,
      toml: '[iac]\ncost_estimator = "infracost"\n',
    });
    const host = h.out.connectorMesh.iacHost();
    expect(typeof host.infracost).toBe("function");
    expect(host.costEstimator?.()).toBe("infracost");
  });

  it("without a sandbox runner there is no Infracost reader", async () => {
    h = await buildSchedulerHarness({});
    expect(h.out.connectorMesh.iacHost().infracost).toBeUndefined();
  });

  it("a demo-rooted gateway builds no Infracost runner", async () => {
    h = await buildSchedulerHarness({ demo: true, withUserMcpCanConfine: true });
    expect(h.out.connectorMesh.iacHost().infracost).toBeUndefined();
  });
});
