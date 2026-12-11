import { describe, expect, test } from "bun:test";

import {
  CostBigqueryConfigError,
  DEFAULT_COST_BIGQUERY_CONFIG,
  readCostBigqueryTable,
} from "./cost-bigquery-toml.ts";
import { resolveCostConfig } from "./cost-toml.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";

const load = (text: string) =>
  resolveCostConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x/0" }, text)]).sections,
  );

describe("[cost.bigquery]", () => {
  test("defaults: nothing read until projects is set; US region, the US on-demand price, 50 GiB cap", () => {
    expect(DEFAULT_COST_BIGQUERY_CONFIG).toEqual({
      projects: [],
      region: "us",
      pricePerTib: 6.25,
      maxBytesBilled: 53_687_091_200,
    });
    expect(readCostBigqueryTable({})).toEqual(DEFAULT_COST_BIGQUERY_CONFIG);
  });

  test("reads projects, region, price and the byte cap", () => {
    expect(
      readCostBigqueryTable({
        projects: ["analytics-prod", "dbt-dev-1"],
        region: "europe-west2",
        price_per_tib: 7.5,
        max_bytes_billed: 2_147_483_648,
      }),
    ).toEqual({
      projects: ["analytics-prod", "dbt-dev-1"],
      region: "europe-west2",
      pricePerTib: 7.5,
      maxBytesBilled: 2_147_483_648,
    });
  });

  test.each([
    ["an unknown key", { project: ["a-proj1"] }],
    ["a project that is not a project id", { projects: ["Analytics Prod"] }],
    ["a project listed twice", { projects: ["proj-one", "proj-one"] }],
    [
      "eleven projects",
      { projects: Array.from({ length: 11 }, (_, i) => `proj-${String(i).padStart(2, "0")}`) },
    ],
    ["projects not a list", { projects: "proj-one" }],
    ["a region with a space", { region: "us east" }],
    ["a zero price", { price_per_tib: 0 }],
    ["a price over 1000", { price_per_tib: 1001 }],
    ["a byte cap under 1 GiB", { max_bytes_billed: 1024 }],
  ])("refuses %s", (_name, table) => {
    expect(() => readCostBigqueryTable(table)).toThrow(CostBigqueryConfigError);
  });

  test("the cost loader reads the section, and a bad value refuses the whole cost config", () => {
    const ok = load('[cost.bigquery]\nprojects = ["analytics-prod"]\n');
    expect(ok.error).toBeNull();
    expect(ok.bigquery.projects).toEqual(["analytics-prod"]);
    const bad = load("[cost.bigquery]\nprice_per_tib = 0\n");
    expect(bad.error).toContain("[cost.bigquery].price_per_tib");
    expect(bad.bigquery).toEqual(DEFAULT_COST_BIGQUERY_CONFIG);
  });
});
