import { describe, expect, test } from "bun:test";

import { cfg, PD_SVC } from "../testing/oncall.test-helpers.ts";
import { noCiRunGap, runtimeGaps } from "./gaps.ts";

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

describe("noCiRunGap says why the CI section is empty", () => {
  test("a deployment reported without its run id: how to report it", () => {
    const gap = noCiRunGap("not_reported", "github-actions");
    expect(gap.detail).toContain("without its CI run id");
    expect(gap.detail).toContain("does not mean that no CI ran");
    expect(gap.remediation).toContain("`--run-id`");
  });

  test("a CI service whose runs cannot be matched is named", () => {
    const gap = noCiRunGap("unsupported_provider", "jenkins");
    expect(gap.detail).toStartWith("A run of `jenkins` cannot be matched to a deployment");
  });

  test("a run that is not in the index: the connector to look at", () => {
    const gap = noCiRunGap("not_indexed", "github-actions");
    expect(gap.category).toBe("missing_connector");
    expect(gap.detail).toContain("is not in the index");
    expect(gap.remediation).toContain("the `github_actions` connector");
    expect(gap.remediation).toContain("`nimbus connector status`");
    // A stored run id of a CI service that is not in the table: its own name is the best there is.
    expect(noCiRunGap("not_indexed", "jenkins").remediation).toContain("the `jenkins` connector");
  });
});
