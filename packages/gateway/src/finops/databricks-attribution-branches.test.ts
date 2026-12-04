// databricksAttribution's edge branches: a line missing its tags or quantity, and the label tie-break.
import { describe, expect, test } from "bun:test";

import type { CostLine } from "./cost-line.ts";
import { databricksAttribution } from "./databricks-attribution.ts";
import { databricksUsageLines } from "./databricks-usage-lines.ts";

const base = databricksUsageLines(
  [
    {
      usage_date: "2026-11-03",
      workspace_id: "123",
      attribution: "job:42",
      attribution_kind: "job",
      sku: "JOBS",
      dbus: "1",
      list_usd: null,
    },
  ],
  "dbc-1.cloud.databricks.com",
  "2026-11",
).lines[0] as CostLine;

const line = (tags: Record<string, string>, consumedQuantity: number | null = 1): CostLine => ({
  ...base,
  tags,
  consumedQuantity,
});

describe("databricksAttribution: edge branches", () => {
  test("a line with no kind or attribution tag is unattributed under (no user); no quantity counts 0", () => {
    const a = databricksAttribution([line({}), line({}, null)]);
    expect(a.dbus).toBe(1);
    expect(a.shares).toEqual({ pipeline: 0, userOnly: 0, unattributed: 1 });
    expect(a.top).toEqual([{ label: "(no user)", dbus: 1, pricedDbus: 0, usd: null }]);
  });

  test("keys with equal DBUs are ordered by label, whichever order they arrive in", () => {
    const tagged = (label: string) => line({ attribution: label, attribution_kind: "job" });
    for (const order of [
      ["job:b", "job:a", "job:c"],
      ["job:c", "job:a", "job:b"],
    ]) {
      const a = databricksAttribution([...order.map(tagged), tagged("job:a")]);
      expect(a.top.map((k) => k.label)).toEqual(["job:a", "job:b", "job:c"]);
    }
  });
});
