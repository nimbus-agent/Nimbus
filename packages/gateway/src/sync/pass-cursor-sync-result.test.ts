import { describe, expect, test } from "bun:test";

import { clampSyncTitle, syncPassCursorSuccess } from "./pass-cursor-sync-result.ts";

describe("pass-cursor-sync-result", () => {
  test("syncPassCursorSuccess carries upsert count", () => {
    const t0 = performance.now();
    const r = syncPassCursorSuccess(t0, 100, "c", 3);
    expect(r.cursor).toBe("c");
    expect(r.itemsUpserted).toBe(3);
  });

  test("clampSyncTitle truncates long strings", () => {
    const s = "x".repeat(600);
    expect(clampSyncTitle(s)).toHaveLength(512);
    expect(clampSyncTitle("short")).toBe("short");
  });
});
