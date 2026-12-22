import { describe, expect, test } from "bun:test";

import { COST_INTERNAL_CSV_HEADER, type CostViewsIpc, runCostViewsWith } from "./cost-views-cli.ts";

const replying = (r: unknown): CostViewsIpc => ({ call: async () => r });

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

const EMPTY = {
  view: "internal",
  range: { fromDay: "2026-10-28", toDay: "2026-11-26", label: "last 30 days" },
  byCurrency: {},
  freshness: [],
  empty: true,
  excludedSources: [],
  notes: [],
  configError: null,
  internalEnvs: ["dev"],
};
const CSV = { view: "internal", period: "30d", cluster: false, format: "csv" } as const;

describe("runCostViewsWith, a view with nothing to show", () => {
  test("csv keeps its header on stdout and says why on stderr, without control characters", async () => {
    const { s, sink: k } = sink();
    const reply = { ...EMPTY, configError: "bad\u001b[31m env" };
    expect(await runCostViewsWith(replying(reply), CSV, k)).toBe(1);
    expect(s.out).toBe(`${COST_INTERNAL_CSV_HEADER}\n`);
    expect(s.err).toContain("The [cost] config is refused, so no rule applies: bad[31m env\n");
  });

  test("csv of an empty view exits 1 with only the header", async () => {
    const { s, sink: k } = sink();
    expect(await runCostViewsWith(replying(EMPTY), CSV, k)).toBe(1);
    expect(s.out).toBe(`${COST_INTERNAL_CSV_HEADER}\n`);
  });

  test("an empty cluster allocation: csv is the header alone, text says so on stderr", async () => {
    const cluster = { view: "cluster", range: EMPTY.range, rows: [] };
    const csv = sink();
    expect(await runCostViewsWith(replying(cluster), CSV, csv.sink)).toBe(1);
    expect(csv.s.out).toBe("currency,service,dimension,name,amount\n");
    const text = sink();
    const args = { ...CSV, format: "text" } as const;
    expect(await runCostViewsWith(replying(cluster), args, text.sink)).toBe(1);
    expect(text.s.err).toBe("No Kubecost or OpenCost allocation is indexed for this period.\n");
  });
});
