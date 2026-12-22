import { describe, expect, test } from "bun:test";

import { cfg, PD_SVC } from "../testing/oncall.test-helpers.ts";
import { runtimeGaps } from "./gaps.ts";

const REPO = { provider: "github" as const, providerId: "acme/checkout" };
const BOUND = { nimbusServiceId: "checkout", pagerdutyServiceId: PD_SVC };

describe("runtimeGaps names one cause for the empty sections", () => {
  test("a bound service with repositories and a matched change has nothing to disclose", () => {
    const gaps = runtimeGaps({
      binding: BOUND,
      cfg: cfg({ repos: [REPO] }),
      hasDeployment: true,
      hasChange: true,
    });
    expect(gaps).toEqual([]);
  });

  test("an unmapped PagerDuty service is named, so the reader knows which id to add", () => {
    const [gap, ...rest] = runtimeGaps({
      binding: { nimbusServiceId: null, pagerdutyServiceId: "PNOBODY" },
      cfg: null,
      hasDeployment: false,
      hasChange: false,
    });
    expect(gap?.detail).toContain("`PNOBODY`");
    expect(gap?.remediation).toContain("[metrics.dora.<service>]");
    expect(rest).toEqual([]);
  });

  test("an incident without a service id says that, and blames no config", () => {
    const [gap, ...rest] = runtimeGaps({
      binding: { nimbusServiceId: null, pagerdutyServiceId: null },
      cfg: null,
      hasDeployment: false,
      hasChange: false,
    });
    expect(gap?.detail).toStartWith("This incident carries no PagerDuty service id");
    expect(rest).toEqual([]);
  });

  test("no repositories is the cause even when a deploy was found without its change", () => {
    const gaps = runtimeGaps({
      binding: BOUND,
      cfg: cfg({ repos: [] }),
      hasDeployment: true,
      hasChange: false,
    });
    expect(gaps.map((g) => g.category)).toEqual(["missing_entity_type"]);
    expect(gaps[0]?.detail).toContain("no repositories configured");
  });

  test("the merge-commit gap needs a deploy: without one there was no commit to match", () => {
    const args = { binding: BOUND, cfg: cfg({ repos: [REPO] }), hasChange: false };
    expect(runtimeGaps({ ...args, hasDeployment: false })).toEqual([]);
    const [gap, ...rest] = runtimeGaps({ ...args, hasDeployment: true });
    expect(gap?.detail).toStartWith("No pull request could be matched");
    expect(rest).toEqual([]);
  });
});
