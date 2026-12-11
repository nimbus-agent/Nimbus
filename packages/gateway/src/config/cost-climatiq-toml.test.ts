import { describe, expect, test } from "bun:test";

import {
  CLIMATIQ_DEFAULT_ACTIVITY_ID,
  CostClimatiqConfigError,
  DEFAULT_COST_CLIMATIQ_CONFIG,
  readCostClimatiqTable,
} from "./cost-climatiq-toml.ts";
import { resolveCostConfig } from "./cost-toml.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";

const load = (text: string) =>
  resolveCostConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x/0" }, text)]).sections,
  );

describe("[cost.climatiq] (Phase 8 S5a-2)", () => {
  test("defaults: the EXIOBASE computer-services activity, US, 300 items", () => {
    expect(DEFAULT_COST_CLIMATIQ_CONFIG).toEqual({
      activityId: CLIMATIQ_DEFAULT_ACTIVITY_ID,
      region: "US",
      maxItems: 300,
    });
    expect(CLIMATIQ_DEFAULT_ACTIVITY_ID).toBe(
      "professional_services-type_computer_related_services-basis_product",
    );
    expect(readCostClimatiqTable({})).toEqual(DEFAULT_COST_CLIMATIQ_CONFIG);
  });

  test("every key, within its bounds", () => {
    expect(
      readCostClimatiqTable({ activity_id: "cloud-x_y.z", region: "de", max_items: 1000 }),
    ).toEqual({ activityId: "cloud-x_y.z", region: "DE", maxItems: 1000 });
  });

  test("an unknown key, a bad region, an out-of-range max_items or a bad activity id is refused", () => {
    for (const t of [
      { colour: "red" },
      { region: "USA" },
      { region: 1 },
      { max_items: 0 },
      { max_items: 1001 },
      { max_items: 2.5 },
      { activity_id: "" },
      { activity_id: "has space" },
      { activity_id: "x".repeat(201) },
    ]) {
      expect(() => readCostClimatiqTable(t)).toThrow(CostClimatiqConfigError);
    }
  });

  test("the cost config carries it, and a malformed table refuses the whole cost config", () => {
    const ok = load('[cost.climatiq]\nregion = "GB"\n');
    expect(ok.climatiq.region).toBe("GB");
    expect(ok.error).toBeNull();
    const bad = load('[cost.climatiq]\nregion = "nowhere"\n');
    expect(bad.error).toContain("[cost.climatiq]");
  });
});
