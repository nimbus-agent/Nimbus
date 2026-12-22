import { describe, expect, test } from "bun:test";

import { type CostImportIpc, runCostImportWith } from "./cost-import-cli.ts";

const replying = (r: unknown): CostImportIpc => ({ call: async () => r });

function sink() {
  const s = { out: "", err: "" };
  return {
    s,
    sink: {
      out: (x: string) => {
        s.out += x;
      },
      err: (x: string) => {
        s.err += x;
      },
    },
  };
}

const ARGS = { mode: "import", path: "/x", dryRun: false, json: false } as const;

const FILE = {
  name: "f.csv",
  importId: null,
  status: "imported",
  lines: 0,
  inserted: 0,
  replaced: 0,
  unchanged: 0,
  removed: 0,
  totals: {},
  skippedCount: 0,
  skipped: [],
  warningCount: 0,
  warnings: [],
};

describe("runCostImportWith", () => {
  test("says how many skipped rows and warnings the listing leaves out", async () => {
    const file = {
      ...FILE,
      skippedCount: 3,
      skipped: [{ row: 1, reason: "no amount" }],
      warningCount: 2,
      warnings: [{ row: 4, reason: "odd unit" }],
    };
    const { s, sink: k } = sink();
    expect(await runCostImportWith(replying({ dryRun: false, files: [file] }), ARGS, k)).toBe(0);
    expect(s.out).toContain("total no cost\n");
    expect(s.out).toContain(
      "    3 rows skipped:\n      record 1: no amount\n      ... and 2 more\n",
    );
    expect(s.out).toContain("    2 warnings:\n      record 4: odd unit\n      ... and 1 more\n");
  });

  test("a refused file without a reason is still named as refused", async () => {
    const file = { ...FILE, status: "refused" };
    const { s, sink: k } = sink();
    expect(await runCostImportWith(replying({ dryRun: false, files: [file] }), ARGS, k)).toBe(1);
    expect(s.err).toBe("  f.csv: refused - unknown error\n");
  });
});
