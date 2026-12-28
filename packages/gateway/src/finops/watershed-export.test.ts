import { describe, expect, test } from "bun:test";

import {
  isCloudHeader,
  isFootprintHeader,
  parseWatershedExport,
  WATERSHED_CLOUD_TABLE,
  WatershedExportError,
} from "./watershed-export.ts";

const FP_HEAD =
  "footprint_kind,month,description,category_id,subcategory_id,ghg_category_id,activity_data_join_key,activity_data_table,ghg_emissions_market_based,ghg_emissions_location_based_kgco2e";
const CLOUD_HEAD =
  "month,fiscal_year,footprint_join_key,spend,cloud_usage_quantity,cloud_provider,cloud_service,cloud_region,cloud_service_class,currency";

const fp = (rows: string[]) => [FP_HEAD, ...rows].join("\n");
const cloud = (rows: string[]) => [CLOUD_HEAD, ...rows].join("\n");
const fpRow = (
  key: string,
  loc: string,
  market = "1",
  table = WATERSHED_CLOUD_TABLE,
  month = "2026-10-01",
) => `corporate,${month},desc,cat,sub,ghg,${key},${table},${market},${loc}`;
const cloudRow = (key: string, provider = "aws", service = "EC2", month = "2026-10") =>
  `${month},2026,${key},100,5,${provider},${service},us-east-1,compute,USD`;

const ID = "watershed:0123456789abcdef";

describe("parseWatershedExport (Phase 8 S5a-3)", () => {
  test("joins footprint to cloud rows; monthly kgCO2e lines per (month, provider, service); non-cloud skipped", () => {
    const r = parseWatershedExport(
      fp([fpRow("k1", "10"), fpRow("k2", "5"), fpRow("k3", "7", "1", "travel"), fpRow("k4", "2")]),
      cloud([cloudRow("k1"), cloudRow("k2"), cloudRow("k4", "gcp", "BigQuery")]),
      "location",
      ID,
    );
    expect(r.counts).toMatchObject({ cloud: 3, nonCloud: 1, unjoined: 0, unmapped: 0 });
    expect(r.months).toEqual(["2026-10"]);
    const aws = r.byMonth.get("2026-10")?.get("aws") ?? [];
    expect(aws).toHaveLength(1);
    expect(aws[0]).toMatchObject({
      source: "watershed",
      provider: "aws",
      billingAccountId: "watershed",
      billingPeriod: "2026-10",
      chargeDay: "2026-10-01",
      serviceName: "EC2",
      billedCost: 0,
      priced: false,
      consumedQuantity: 15,
      consumedUnit: "kgCO2e",
      importId: ID,
      tags: { carbon_source: "watershed", grain: "month", basis: "location" },
    });
    expect(r.byMonth.get("2026-10")?.get("gcp")?.[0]?.consumedQuantity).toBe(2);
  });

  test("the market basis reads ghg_emissions_market_based and requires that header", () => {
    const r = parseWatershedExport(
      fp([fpRow("k1", "10", "4")]),
      cloud([cloudRow("k1")]),
      "market",
      ID,
    );
    expect(r.byMonth.get("2026-10")?.get("aws")?.[0]?.consumedQuantity).toBe(4);
    expect(r.byMonth.get("2026-10")?.get("aws")?.[0]?.tags["basis"]).toBe("market");
    const noMarket = fp([fpRow("k1", "10")]).replace(
      "ghg_emissions_market_based",
      "ghg_emissions_market_based_kgco2e",
    );
    expect(() => parseWatershedExport(noMarket, cloud([cloudRow("k1")]), "market", ID)).toThrow(
      /ghg_emissions_market_based/,
    );
  });

  test("each missing column is named", () => {
    for (const col of [
      "month",
      "activity_data_join_key",
      "activity_data_table",
      "ghg_emissions_location_based_kgco2e",
    ]) {
      const text = fp([fpRow("k1", "1")]).replace(new RegExp(`\\b${col}\\b`), "x_renamed");
      expect(() => parseWatershedExport(text, cloud([cloudRow("k1")]), "location", ID)).toThrow(
        col,
      );
    }
    for (const col of ["footprint_join_key", "cloud_provider", "cloud_service"]) {
      const text = cloud([cloudRow("k1")]).replace(col, "x_renamed");
      expect(() => parseWatershedExport(fp([fpRow("k1", "1")]), text, "location", ID)).toThrow(col);
    }
  });

  test("an unknown provider and an unjoined row are counted, never coerced", () => {
    const r = parseWatershedExport(
      fp([fpRow("k1", "1"), fpRow("k2", "1"), fpRow("missing", "1"), fpRow("", "1")]),
      cloud([cloudRow("k1", "oracle"), cloudRow("k2", "Amazon Web Services")]),
      "location",
      ID,
    );
    expect(r.counts).toMatchObject({ unmapped: 1, unjoined: 2 });
    expect([...(r.byMonth.get("2026-10")?.keys() ?? [])]).toEqual(["aws"]);
  });

  test("a negative, non-finite or blank figure refuses the file", () => {
    for (const bad of ["-1", "NaN", "Infinity", "", "1e999", "ten"]) {
      expect(() =>
        parseWatershedExport(fp([fpRow("k1", bad)]), cloud([cloudRow("k1")]), "location", ID),
      ).toThrow(WatershedExportError);
    }
  });

  test("a duplicate cloud join key, or a month that differs between the files, refuses the import", () => {
    expect(() =>
      parseWatershedExport(
        fp([fpRow("k1", "1")]),
        cloud([cloudRow("k1"), cloudRow("k1")]),
        "location",
        ID,
      ),
    ).toThrow(/duplicate/);
    expect(() =>
      parseWatershedExport(
        fp([fpRow("k1", "1")]),
        cloud([cloudRow("k1", "aws", "EC2", "2026-11")]),
        "location",
        ID,
      ),
    ).toThrow(/month/);
  });

  test("month accepts YYYY-MM or a real YYYY-MM-DD; anything else refuses the file", () => {
    const ok = parseWatershedExport(
      fp([fpRow("k1", "1", "1", WATERSHED_CLOUD_TABLE, "2026-10")]),
      cloud([cloudRow("k1", "aws", "EC2", "2026-10-01")]),
      "location",
      ID,
    );
    expect(ok.months).toEqual(["2026-10"]);
    for (const m of ["2026-13-01", "2026-02-30", "Oct 2026", "2026/10"]) {
      expect(() =>
        parseWatershedExport(
          fp([fpRow("k1", "1", "1", WATERSHED_CLOUD_TABLE, m)]),
          cloud([cloudRow("k1")]),
          "location",
          ID,
        ),
      ).toThrow(WatershedExportError);
    }
  });

  test("headers tell the two files apart", () => {
    const [fpHeader] = fp([]).split("\n");
    const [cloudHeader] = cloud([]).split("\n");
    expect(isFootprintHeader((fpHeader ?? "").split(","))).toBe(true);
    expect(isCloudHeader((fpHeader ?? "").split(","))).toBe(false);
    expect(isCloudHeader((cloudHeader ?? "").split(","))).toBe(true);
    expect(isFootprintHeader((cloudHeader ?? "").split(","))).toBe(false);
  });
});

test("Phase 8 S5a-3: watershed is a carbon source, so no cost view reads it", async () => {
  const { CARBON_SOURCES } = await import("./cost-view-input.ts");
  expect(CARBON_SOURCES.has("watershed")).toBe(true);
});

test("final review: a row with more or fewer fields than the header refuses the file", () => {
  const short = fp(["corporate,2026-10-01,desc,cat,sub,ghg,k1,cloud_usage_and_spend,1"]);
  expect(() => parseWatershedExport(short, cloud([cloudRow("k1")]), "location", ID)).toThrow(
    /fields/,
  );
  const long = cloud([`${cloudRow("k1")},extra`]);
  expect(() => parseWatershedExport(fp([fpRow("k1", "1")]), long, "location", ID)).toThrow(
    /fields/,
  );
});

describe("parseWatershedExport: odd files", () => {
  test("an empty file is refused by name, never read as zero emissions", () => {
    expect(() => parseWatershedExport("", cloud([cloudRow("k1")]), "location", ID)).toThrow(
      "the footprint file is empty",
    );
    expect(() => parseWatershedExport(fp([fpRow("k1", "1")]), "\n\n", "location", ID)).toThrow(
      "the cloud activity file is empty",
    );
  });

  test("cloud rows with a blank join key join nothing and are not duplicates of each other", () => {
    const r = parseWatershedExport(
      fp([fpRow("", "100"), fpRow("k1", "1")]),
      cloud([cloudRow(""), cloudRow(""), cloudRow("k1")]),
      "location",
      ID,
    );
    expect(r.counts).toMatchObject({ cloud: 1, unjoined: 1 });
    expect(r.byMonth.get("2026-10")?.get("aws")?.[0]?.consumedQuantity).toBe(1);
  });

  test("a joined row with no service is counted as unmapped and carries no line", () => {
    const r = parseWatershedExport(
      fp([fpRow("k1", "3")]),
      cloud([cloudRow("k1", "aws", "  ")]),
      "location",
      ID,
    );
    expect(r.counts).toMatchObject({ cloud: 0, unmapped: 1 });
    expect(r.months).toEqual([]);
  });
});
