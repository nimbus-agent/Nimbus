import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeSandbox, type Harness, harness, PLAN } from "./iac-cost-runner.test-helpers.ts";
import { createIacCostRunner } from "./iac-cost-runner.ts";

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterEach(() => h.cleanup());

describe("a sandbox spawn that throws", () => {
  test("reports unavailable after the egress row, and the next run still starts", async () => {
    const sb = fakeSandbox(() => {});
    sb.spawn = () => {
      throw new Error("no helper");
    };
    const runner = createIacCostRunner(h.deps(sb));
    const failed = { kind: "unavailable", reason: "Infracost could not be started" } as const;
    expect(await runner.run(PLAN)).toEqual(failed);
    expect(h.egressRows()).toBe(1);
    expect(await runner.run(PLAN)).toEqual(failed);
    expect(h.egressRows()).toBe(2);
  });
});
