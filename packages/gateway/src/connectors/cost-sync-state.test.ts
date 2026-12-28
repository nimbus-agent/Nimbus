import { describe, expect, test } from "bun:test";
import { encodeCostSyncCursor } from "../finops/cost-source-gaps.ts";
import { unreadCostSync } from "./cost-sync-state.ts";

describe("unreadCostSync", () => {
  test("the first run writes an empty cursor, the same each time", () => {
    const empty = encodeCostSyncCursor("p:", { gaps: {}, synced: {}, pending: {} });
    for (let run = 0; run < 2; run++) {
      const result = unreadCostSync(performance.now(), "p:", null);
      expect(result.cursor).toBe(empty);
      expect(result.itemsUpserted).toBe(0);
    }
  });

  test("a stored cursor is kept whole", () => {
    expect(unreadCostSync(performance.now(), "p:", "stored").cursor).toBe("stored");
  });
});
