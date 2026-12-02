import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readCostLines } from "../finops/cost-line-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { CostRpcError, dispatchCostRpc } from "./cost-rpc.ts";

const FP =
  "footprint_kind,month,description,category_id,subcategory_id,ghg_category_id,activity_data_join_key,activity_data_table,ghg_emissions_market_based,ghg_emissions_location_based_kgco2e\n" +
  "corporate,2026-10-01,d,c,s,g,k1,cloud_usage_and_spend,4,10\n" +
  "corporate,2026-10-01,d,c,s,g,k9,cloud_usage_and_spend,1,1\n";
const CLOUD =
  "month,fiscal_year,footprint_join_key,spend,cloud_usage_quantity,cloud_provider,cloud_service,cloud_region,cloud_service_class,currency\n" +
  "2026-10,2026,k1,100,5,aws,EC2,r,compute,USD\n";

let db: Database;
let root: string;
let dir: string;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  root = mkdtempSync(join(tmpdir(), "nimbus-ws-rpc-"));
  dir = join(root, "export");
  mkdirSync(dir);
  writeFileSync(join(dir, "f.csv"), FP);
  writeFileSync(join(dir, "c.csv"), CLOUD);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const cli = { kind: "cli" as const };
async function call(
  params: unknown,
  caller: { kind: "cli" | "ui" | "mcp" } | null = cli,
  demo = false,
) {
  const r = await dispatchCostRpc("cost.carbonImport", params, {
    db,
    now: () => 1,
    ...(caller === null ? {} : { caller }),
    ...(demo ? { demo: true } : {}),
  });
  if (r.kind !== "hit") throw new Error("miss");
  return r.value as Record<string, unknown>;
}

describe("cost.carbonImport (Phase 8 S5a-3)", () => {
  test("imports the export; the reply carries the id, months, lines and counts", async () => {
    const r = await call({ path: dir });
    expect(r).toMatchObject({
      status: "imported",
      basis: "location",
      months: ["2026-10"],
      lines: 1,
      counts: { cloud: 1, unjoined: 1, unmapped: 0, nonCloud: 0 },
    });
    expect(String(r["importId"])).toMatch(/^watershed:[0-9a-f]{16}$/);
    expect(readCostLines(db, { fromDay: "2026-10-01", toDay: "2026-10-31" })).toHaveLength(1);
  });

  test("basis and dryRun are passed; remove deletes the import", async () => {
    expect(await call({ path: dir, basis: "market", dryRun: true })).toMatchObject({
      status: "dry_run",
      basis: "market",
    });
    const r = await call({ path: dir });
    expect(await call({ remove: r["importId"] })).toEqual({ importId: r["importId"], removed: 1 });
  });

  test("only the owner's terminal, never the desktop, an MCP client or the demo gateway", async () => {
    for (const caller of [null, { kind: "ui" as const }, { kind: "mcp" as const }]) {
      await expect(call({ path: dir }, caller)).rejects.toThrow("ERR_COST_FORBIDDEN_CLIENT");
    }
    await expect(call({ path: dir }, cli, true)).rejects.toThrow("ERR_COST_DEMO");
  });

  test("bad params are refused: a relative path, an unknown basis, path with remove, an unknown key", async () => {
    for (const p of [
      { path: "relative/dir" },
      { path: dir, basis: "both" },
      { path: dir, remove: "watershed:0123456789abcdef" },
      { path: dir, colour: 1 },
      {},
      { remove: "focus:0123456789abcdef" },
    ]) {
      await expect(call(p)).rejects.toBeInstanceOf(CostRpcError);
    }
  });

  test("an import refusal is an ERR_COST_IMPORT error naming the reason", async () => {
    writeFileSync(join(dir, "x.parquet"), "x");
    await expect(call({ path: dir })).rejects.toThrow(/ERR_COST_IMPORT: .*parquet/);
  });
});
