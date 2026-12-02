import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import { costRunner } from "./cost.ts";
import { parseCostCarbonImportArgs, runCostCarbonImportWith } from "./cost-carbon-import.ts";

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, s: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } };
}
function ipc(reply: unknown) {
  const calls: [string, unknown][] = [];
  return {
    calls,
    c: {
      call: async (m: string, p?: unknown) => {
        calls.push([m, p]);
        return reply;
      },
    },
  };
}

const REPORT = {
  importId: "watershed:0123456789abcdef",
  status: "imported",
  basis: "location",
  months: ["2026-09", "2026-10"],
  lines: 7,
  counts: { cloud: 40, nonCloud: 12, unjoined: 2, unmapped: 3 },
};

describe("nimbus cost carbon import (Phase 8 S5a-3)", () => {
  test("arguments: a directory resolved here, --basis, --dry-run, --json; or --remove alone", () => {
    expect(parseCostCarbonImportArgs(["exp"], "/work")).toEqual({
      kind: "import",
      path: resolve("/work", "exp"),
      basis: "location",
      dryRun: false,
      json: false,
    });
    expect(
      parseCostCarbonImportArgs(["exp", "--basis", "market", "--dry-run", "--json"], "/w"),
    ).toMatchObject({
      basis: "market",
      dryRun: true,
      json: true,
    });
    expect(parseCostCarbonImportArgs(["--remove", "watershed:0123456789abcdef"], "/w")).toEqual({
      kind: "remove",
      importId: "watershed:0123456789abcdef",
      json: false,
    });
    for (const bad of [
      [],
      ["a", "b"],
      ["exp", "--basis", "both"],
      ["--remove"],
      ["exp", "--remove", "x"],
      ["exp", "--colour"],
    ]) {
      expect(parseCostCarbonImportArgs(bad, "/w")).toBeUndefined();
    }
  });

  test("the import reports months, lines and what was not imported", async () => {
    const o = sink();
    const i = ipc(REPORT);
    const args = parseCostCarbonImportArgs(["exp"], "/work");
    if (args === undefined) throw new Error("parse");
    expect(await runCostCarbonImportWith(i.c, args, o.s)).toBe(0);
    expect(i.calls).toEqual([
      ["cost.carbonImport", { path: resolve("/work", "exp"), basis: "location", dryRun: false }],
    ]);
    const text = o.out.join("");
    expect(text).toContain("watershed:0123456789abcdef");
    expect(text).toContain("7 carbon lines for 2026-09, 2026-10 (location-based)");
    expect(text).toContain("40 cloud rows");
    expect(text).toContain("12 non-cloud rows not imported");
    expect(text).toContain("2 rows did not join a cloud activity row");
    expect(text).toContain("3 rows had a provider other than aws, azure or gcp");
  });

  test("unchanged and dry-run say so; remove reports the count", async () => {
    const o1 = sink();
    await runCostCarbonImportWith(
      ipc({ ...REPORT, status: "unchanged", lines: 0 }).c,
      { kind: "import", path: "/x", basis: "location", dryRun: false, json: false },
      o1.s,
    );
    expect(o1.out.join("")).toContain("already imported");
    const o2 = sink();
    await runCostCarbonImportWith(
      ipc({ ...REPORT, status: "dry_run" }).c,
      { kind: "import", path: "/x", basis: "location", dryRun: true, json: false },
      o2.s,
    );
    expect(o2.out.join("")).toContain("Dry run: nothing was written");
    const o3 = sink();
    const r = ipc({ importId: "watershed:0123456789abcdef", removed: 7 });
    await runCostCarbonImportWith(
      r.c,
      { kind: "remove", importId: "watershed:0123456789abcdef", json: false },
      o3.s,
    );
    expect(r.calls).toEqual([["cost.carbonImport", { remove: "watershed:0123456789abcdef" }]]);
    expect(o3.out.join("")).toContain("Removed 7 carbon lines");
  });

  test("a gateway refusal and an unexpected reply exit 1", async () => {
    const o = sink();
    const failing = {
      call: async () => Promise.reject(new Error("ERR_COST_IMPORT: unzip the export first")),
    };
    expect(
      await runCostCarbonImportWith(
        failing,
        { kind: "import", path: "/x", basis: "location", dryRun: false, json: false },
        o.s,
      ),
    ).toBe(1);
    expect(o.err.join("")).toContain("unzip the export first");
    const o2 = sink();
    expect(
      await runCostCarbonImportWith(
        ipc({ status: "imported" }).c,
        { kind: "import", path: "/x", basis: "location", dryRun: false, json: false },
        o2.s,
      ),
    ).toBe(1);
  });

  test("nimbus cost routes carbon import", () => {
    expect(costRunner(["carbon", "import", "exp"], sink().s)).toBeDefined();
    expect(costRunner(["carbon", "import"], sink().s)).toBeUndefined();
  });

  test("CodeRabbit: a reply without a valid basis is unexpected, and --json checks the reply too", async () => {
    const { basis: _drop, ...noBasis } = REPORT;
    const args = {
      kind: "import" as const,
      path: "/x",
      basis: "location" as const,
      dryRun: false,
      json: false,
    };
    expect(await runCostCarbonImportWith(ipc(noBasis).c, args, sink().s)).toBe(1);
    expect(await runCostCarbonImportWith(ipc({ ...REPORT, basis: "both" }).c, args, sink().s)).toBe(
      1,
    );
    const o = sink();
    expect(
      await runCostCarbonImportWith(ipc({ status: "imported" }).c, { ...args, json: true }, o.s),
    ).toBe(1);
    expect(o.out.join("")).toBe("");
    const ok = sink();
    expect(await runCostCarbonImportWith(ipc(REPORT).c, { ...args, json: true }, ok.s)).toBe(0);
    const rm = sink();
    expect(
      await runCostCarbonImportWith(
        ipc({ nope: 1 }).c,
        { kind: "remove", importId: "watershed:0123456789abcdef", json: true },
        rm.s,
      ),
    ).toBe(1);
  });
});
