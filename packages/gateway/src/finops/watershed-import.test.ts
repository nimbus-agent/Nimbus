import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalIndex } from "../index/local-index.ts";
import { isCostImportAccepted, readCostLines } from "./cost-line-store.ts";
import {
  importWatershedExport,
  removeWatershedImport,
  WatershedImportError,
} from "./watershed-import.ts";

const FP_HEAD =
  "footprint_kind,month,description,category_id,subcategory_id,ghg_category_id,activity_data_join_key,activity_data_table,ghg_emissions_market_based,ghg_emissions_location_based_kgco2e";
const CLOUD_HEAD =
  "month,fiscal_year,footprint_join_key,spend,cloud_usage_quantity,cloud_provider,cloud_service,cloud_region,cloud_service_class,currency";
const fpRow = (key: string, loc: number, market = 1) =>
  `corporate,2026-10-01,d,c,s,g,${key},cloud_usage_and_spend,${String(market)},${String(loc)}`;
const cloudRow = (key: string, provider = "aws", service = "EC2") =>
  `2026-10,2026,${key},100,5,${provider},${service},r,compute,USD`;

let db: Database;
let root: string;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  root = mkdtempSync(join(tmpdir(), "nimbus-watershed-"));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

/** An unzipped export directory with the given files (names are deliberately not the documented ones). */
function exportDir(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}

const standard = (fp: string[], cloud: string[]) => ({
  "a.csv": [FP_HEAD, ...fp].join("\n"),
  "b.csv": [CLOUD_HEAD, ...cloud].join("\n"),
});

const carbon = () =>
  readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" }).filter(
    (l) => l.source === "watershed",
  );

describe("importWatershedExport (Phase 8 S5a-3)", () => {
  test("imports by header, not file name; an unchanged re-import writes nothing", () => {
    const dir = exportDir(
      "e1",
      standard([fpRow("k1", 10), fpRow("k2", 3)], [cloudRow("k1"), cloudRow("k2", "gcp", "GCE")]),
    );
    const r = importWatershedExport(db, dir, { basis: "location" });
    expect(r.status).toBe("imported");
    expect(r.importId).toMatch(/^watershed:[0-9a-f]{16}$/);
    expect(r.months).toEqual(["2026-10"]);
    expect(r.lines).toBe(2);
    expect(isCostImportAccepted(db, r.importId)).toBe(true);
    expect(
      carbon()
        .map((l) => [l.provider, l.consumedQuantity])
        .sort(),
    ).toEqual([
      ["aws", 10],
      ["gcp", 3],
    ]);
    expect(importWatershedExport(db, dir, { basis: "location" }).status).toBe("unchanged");
  });

  test("dry-run writes nothing", () => {
    const dir = exportDir("e1", standard([fpRow("k1", 10)], [cloudRow("k1")]));
    const r = importWatershedExport(db, dir, { basis: "location", dryRun: true });
    expect(r.status).toBe("dry_run");
    expect(r.lines).toBe(1);
    expect(carbon()).toEqual([]);
    expect(isCostImportAccepted(db, r.importId)).toBe(false);
  });

  test("the basis is part of the import id: re-importing with market replaces the lines", () => {
    const dir = exportDir("e1", standard([fpRow("k1", 10, 4)], [cloudRow("k1")]));
    const loc = importWatershedExport(db, dir, { basis: "location" });
    const mkt = importWatershedExport(db, dir, { basis: "market" });
    expect(mkt.importId).not.toBe(loc.importId);
    expect(carbon().map((l) => l.consumedQuantity)).toEqual([4]);
  });

  test("a re-import that drops a provider clears its lines for that month", () => {
    importWatershedExport(
      db,
      exportDir(
        "e1",
        standard([fpRow("k1", 10), fpRow("k2", 3)], [cloudRow("k1"), cloudRow("k2", "gcp", "GCE")]),
      ),
      { basis: "location" },
    );
    importWatershedExport(
      db,
      exportDir("e2", standard([fpRow("k2", 5)], [cloudRow("k2", "gcp", "GCE")])),
      { basis: "location" },
    );
    expect(carbon().map((l) => [l.provider, l.consumedQuantity])).toEqual([["gcp", 5]]);
  });

  test("an older export re-imported after a newer one replaced it is applied again, not 'unchanged'", () => {
    const older = exportDir("e1", standard([fpRow("k1", 10)], [cloudRow("k1")]));
    importWatershedExport(db, older, { basis: "location" });
    importWatershedExport(db, exportDir("e2", standard([fpRow("k1", 20)], [cloudRow("k1")])), {
      basis: "location",
    });
    const again = importWatershedExport(db, older, { basis: "location" });
    expect(again.status).toBe("imported");
    expect(carbon().map((l) => l.consumedQuantity)).toEqual([10]);
  });

  test("remove deletes one import's lines and its ledger row; a bad id is refused", () => {
    const r = importWatershedExport(
      db,
      exportDir("e1", standard([fpRow("k1", 10)], [cloudRow("k1")])),
      { basis: "location" },
    );
    expect(removeWatershedImport(db, r.importId)).toEqual({ importId: r.importId, removed: 1 });
    expect(carbon()).toEqual([]);
    expect(isCostImportAccepted(db, r.importId)).toBe(false);
    for (const bad of ["focus:0123456789abcdef", "watershed:XYZ", "watershed:0123456789abcdef0"]) {
      expect(() => removeWatershedImport(db, bad)).toThrow(WatershedImportError);
    }
  });

  test("a .zip, a .parquet in the directory, two candidates, none, or a missing path are refused", () => {
    const zip = join(root, "export.zip");
    writeFileSync(zip, "PK");
    expect(() => importWatershedExport(db, zip, { basis: "location" })).toThrow(
      /unzip the export first/,
    );
    const withParquet = exportDir("p", {
      ...standard([fpRow("k1", 1)], [cloudRow("k1")]),
      "c.parquet": "x",
    });
    expect(() => importWatershedExport(db, withParquet, { basis: "location" })).toThrow(/parquet/);
    const two = exportDir("two", {
      ...standard([fpRow("k1", 1)], [cloudRow("k1")]),
      "c.csv": [FP_HEAD, fpRow("k1", 1)].join("\n"),
    });
    expect(() => importWatershedExport(db, two, { basis: "location" })).toThrow(
      /2 footprint files/,
    );
    const none = exportDir("none", { "x.csv": "a,b\n1,2" });
    expect(() => importWatershedExport(db, none, { basis: "location" })).toThrow(
      /no footprint file/,
    );
    expect(() => importWatershedExport(db, join(root, "missing"), { basis: "location" })).toThrow(
      WatershedImportError,
    );
    expect(carbon()).toEqual([]);
  });

  test("a refused file pair writes nothing at all", () => {
    const bad = exportDir(
      "bad",
      standard(
        [fpRow("k1", 10), "corporate,2026-10-01,d,c,s,g,k2,cloud_usage_and_spend,1,-5"],
        [cloudRow("k1"), cloudRow("k2")],
      ),
    );
    expect(() => importWatershedExport(db, bad, { basis: "location" })).toThrow(
      WatershedImportError,
    );
    expect(carbon()).toEqual([]);
  });

  test("final review: an export partly replaced by a newer one is re-applied, not 'unchanged'", () => {
    const sepOct = [
      FP_HEAD,
      "corporate,2026-09-01,d,c,s,g,k1,cloud_usage_and_spend,1,10",
      "corporate,2026-10-01,d,c,s,g,k2,cloud_usage_and_spend,1,20",
    ].join("\n");
    const cloudSepOct = [
      CLOUD_HEAD,
      "2026-09,2026,k1,1,1,aws,EC2,r,c,USD",
      "2026-10,2026,k2,1,1,aws,EC2,r,c,USD",
    ].join("\n");
    const a = exportDir("a", { "a.csv": sepOct, "b.csv": cloudSepOct });
    importWatershedExport(db, a, { basis: "location" });
    const octOnly = exportDir("b", standard([fpRow("k9", 99)], [cloudRow("k9")]));
    const b = importWatershedExport(db, octOnly, { basis: "location" });
    removeWatershedImport(db, b.importId);
    const again = importWatershedExport(db, a, { basis: "location" });
    expect(again.status).toBe("imported");
    expect(carbon().map((l) => l.consumedQuantity)).toEqual([20]);
  });

  test("CodeRabbit: an unrelated oversized or non-UTF-8 CSV does not block the import", () => {
    const dir = exportDir("mixed", {
      ...standard([fpRow("k1", 10)], [cloudRow("k1")]),
      "purchased_goods.csv": `colA,colB\n${"x,".repeat(400)}y`,
      "latin1.csv": Buffer.from([0x63, 0x6f, 0x6c, 0x0a, 0xff, 0xfe]).toString("latin1"),
    });
    writeFileSync(join(dir, "latin1.csv"), Buffer.from([0x63, 0x6f, 0x6c, 0x0a, 0xff, 0xfe]));
    const r = importWatershedExport(db, dir, { basis: "location", maxBytes: 600 });
    expect(r.status).toBe("imported");
    expect(carbon()).toHaveLength(1);
  });

  test("CodeRabbit: a matched file over the cap or not UTF-8 is still refused", () => {
    const big = exportDir("big", standard([fpRow("k1", 10)], [cloudRow("k1")]));
    expect(() => importWatershedExport(db, big, { basis: "location", maxBytes: 100 })).toThrow(
      /cap/,
    );
  });
});

describe("importWatershedExport: refused directories and files", () => {
  const refusal = (dir: string): string => {
    try {
      importWatershedExport(db, dir, { basis: "location" });
    } catch (e) {
      if (e instanceof WatershedImportError) return e.message;
      throw e;
    }
    throw new Error("expected a refusal");
  };

  test("a file instead of a directory, and a directory named .csv", () => {
    const file = join(root, "footprint.csv");
    writeFileSync(file, FP_HEAD);
    expect(refusal(file)).toBe("give the unzipped export's directory, not a file");
    const dir = exportDir("e", standard([fpRow("k1", 1)], [cloudRow("k1")]));
    mkdirSync(join(dir, "x.csv"));
    expect(refusal(dir)).toContain("x.csv is not a plain file");
  });

  test("a matched file that is not UTF-8 is named", () => {
    const dir = exportDir("e", standard([], [cloudRow("k1")]));
    writeFileSync(
      join(dir, "a.csv"),
      Buffer.concat([Buffer.from(`${FP_HEAD}\n`), Buffer.from([0xff, 0xfe])]),
    );
    expect(refusal(dir)).toBe("the a.csv file is not valid UTF-8");
  });
});
