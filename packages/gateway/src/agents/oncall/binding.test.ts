import { describe, expect, test } from "bun:test";

import { cfg, incident, PD_SVC } from "../testing/oncall.test-helpers.ts";
import { resolveBinding } from "./binding.ts";

describe("resolveBinding", () => {
  test("the config that lists the incident's PagerDuty service claims it", () => {
    const other = cfg({ serviceId: "billing", pagerdutyServices: ["POTHER"] });
    const mine = cfg();
    expect(resolveBinding(incident(), [other, mine])).toEqual({
      binding: { nimbusServiceId: "checkout", pagerdutyServiceId: PD_SVC },
      cfg: mine,
    });
  });

  test("two configs claiming one PagerDuty service resolve to the first, every time", () => {
    const first = cfg({ serviceId: "first" });
    const second = cfg({ serviceId: "second" });
    expect(resolveBinding(incident(), [first, second]).binding.nimbusServiceId).toBe("first");
    expect(resolveBinding(incident(), [second, first]).binding.nimbusServiceId).toBe("second");
  });

  test("an unclaimed service keeps its PagerDuty id, so the brief can name what is unmapped", () => {
    expect(resolveBinding(incident({ pagerdutyServiceId: "PNOBODY" }), [cfg()])).toEqual({
      binding: { nimbusServiceId: null, pagerdutyServiceId: "PNOBODY" },
      cfg: null,
    });
  });

  test("an incident without a PagerDuty service id matches no config", () => {
    const { binding, cfg: matched } = resolveBinding(incident({ pagerdutyServiceId: null }), [
      cfg(),
    ]);
    expect(binding).toEqual({ nimbusServiceId: null, pagerdutyServiceId: null });
    expect(matched).toBeNull();
  });
});
