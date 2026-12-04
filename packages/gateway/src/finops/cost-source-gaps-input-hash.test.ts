import { describe, expect, test } from "bun:test";

import {
  COST_SYNC_CURSOR_PREFIXES,
  decodeCostSyncCursor,
  encodeCostSyncCursor,
} from "./cost-source-gaps.ts";

const P = COST_SYNC_CURSOR_PREFIXES.climatiq;
const H = "a".repeat(64);
const base = { gaps: {}, synced: {}, pending: {} };
const raw = (inputHash: unknown) =>
  `${P}${Buffer.from(JSON.stringify({ ...base, inputHash }), "utf8").toString("base64url")}`;

describe("the cost cursor's inputHash (Phase 8 S5a-2)", () => {
  test("round-trips a hash and a recorded gap", () => {
    const c = {
      ...base,
      inputHash: { "2026-10": { hash: H }, "2026-11": { hash: H, gap: "no factor" } },
    };
    expect(decodeCostSyncCursor(P, encodeCostSyncCursor(P, c))).toEqual(c);
  });

  test("drops a bad month key, a hash that is not 64 hex, and a non-string gap", () => {
    expect(
      decodeCostSyncCursor(
        P,
        raw({
          "2026-13": { hash: H },
          nope: { hash: H },
          "2026-10": { hash: "xyz" },
          "2026-09": { hash: H, gap: 4 },
          "2026-08": { hash: H },
          __proto__: { hash: H },
        }),
      ).inputHash,
    ).toEqual({ "2026-08": { hash: H } });
  });

  test("keeps the newest 24 months", () => {
    const many: Record<string, { hash: string }> = {};
    for (let i = 0; i < 30; i += 1) {
      const d = new Date(Date.UTC(2024, i, 1));
      many[d.toISOString().slice(0, 7)] = { hash: H };
    }
    const kept = Object.keys(decodeCostSyncCursor(P, raw(many)).inputHash ?? {}).sort();
    expect(kept).toHaveLength(24);
    expect(kept[0]).toBe("2024-07");
    expect(kept[23]).toBe("2026-06");
  });

  test("absent when none is valid", () => {
    expect(decodeCostSyncCursor(P, raw({ "2026-10": { hash: "x" } })).inputHash).toBeUndefined();
  });
});
