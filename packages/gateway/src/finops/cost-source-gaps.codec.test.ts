import { describe, expect, test } from "bun:test";
import {
  type CostSyncCursor,
  decodeCostSyncCursor,
  decodeGithubBillingCursor,
  encodeCostSyncCursor,
  encodeGithubBillingCursor,
} from "./cost-source-gaps.ts";

const PREFIX = "nimbus-test:";
const HASH = "a".repeat(64);
const EMPTY = { gaps: {}, synced: {}, pending: {} };

/** A cursor as some other build, or a damaged store, might have left it. */
const stored = (body: unknown): string =>
  PREFIX + Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
const decode = (body: unknown): CostSyncCursor => decodeCostSyncCursor(PREFIX, stored(body));

describe("cost sync cursor codec", () => {
  test("round-trips every field", () => {
    const cursor: CostSyncCursor = {
      gaps: { org: "could not read" },
      synced: { org: "2026-11-27" },
      pending: { org: ["2026-10"] },
      rates: "r1",
      payer: "123456789012",
      ceFailed: { "2026-10": "2026-11-01" },
      emptyScan: { "a|2026-10": "2026-11-01" },
      failedScan: { a: { "2026-10": "2026-11-01" } },
      fullMonths: ["2026-10"],
      providersByScope: { org1: { "2026-10": ["aws"] } },
      inputHash: { "2026-10": { hash: HASH, gap: "g", partial: [[1.5, "m", "f"]] } },
    };
    expect(decodeCostSyncCursor(PREFIX, encodeCostSyncCursor(PREFIX, cursor))).toEqual(cursor);
    expect(decodeGithubBillingCursor(encodeGithubBillingCursor(cursor))).toEqual(cursor);
  });

  test("reads another prefix, no cursor and undecodable text as empty", () => {
    expect(decodeCostSyncCursor(PREFIX, null)).toEqual(EMPTY);
    expect(decodeCostSyncCursor(PREFIX, "other:abc")).toEqual(EMPTY);
    expect(decodeCostSyncCursor(PREFIX, `${PREFIX}!!!`)).toEqual(EMPTY);
    expect(decode([1, 2])).toEqual(EMPTY);
  });

  test("drops malformed entries of every map and keeps the rest", () => {
    expect(
      decode({
        gaps: { ok: "x", bad: 1 },
        synced: null,
        pending: { a: ["2026-13", 7], b: "2026-10", c: ["2026-10", "nope"] },
        rates: 4,
        payer: "12",
        emptyScan: { a: 1 },
        ceFailed: [],
        fullMonths: ["x", 3],
      }),
    ).toEqual({ gaps: { ok: "x" }, synced: {}, pending: { c: ["2026-10"] } });
  });

  test("keeps only real months and days of failed scans and provider lists", () => {
    const out = decode({
      failedScan: {
        a: { "2026-10": "2026-11-01", "2026-9": "2026-11-01", "2026-11": "soon", "2026-12": 1 },
        b: { nope: "2026-11-01" },
      },
      providersByScope: {
        s: { "2026-10": ["aws", "", 3], "2026-11": [], bad: ["x"], "2026-12": "aws" },
        t: null,
      },
    });
    expect(out.failedScan).toEqual({ a: { "2026-10": "2026-11-01" } });
    expect(out.providersByScope).toEqual({ s: { "2026-10": ["aws"] } });
  });

  test("an input-hash record with a malformed hash, gap or partial result is dropped whole", () => {
    const bad = [
      { hash: "short" },
      { hash: HASH, gap: 1 },
      { hash: HASH, partial: "x" },
      { hash: HASH, partial: [[1, "m"]] },
      { hash: HASH, partial: [[-1, "m", "f"]] },
      { hash: HASH, partial: [["1", "m", "f"]] },
      { hash: HASH, partial: [[1, 2, "f"]] },
      { hash: HASH, partial: Array.from({ length: 1001 }, () => [1, "m", "f"]) },
    ];
    for (const entry of bad) {
      expect(decode({ inputHash: { "2026-10": entry } }).inputHash).toBeUndefined();
    }
  });

  test("keeps the newest 24 input hashes, and any older month still pending", () => {
    const months = Array.from(
      { length: 26 },
      (_, i) => `${String(2024 + Math.floor(i / 12))}-${String((i % 12) + 1).padStart(2, "0")}`,
    );
    const out = decode({
      pending: { a: ["2024-01"] },
      inputHash: Object.fromEntries(months.map((m) => [m, { hash: HASH }])),
    });
    const kept = Object.keys(out.inputHash ?? {});
    expect(kept).toHaveLength(25);
    expect(kept).toContain("2024-01");
    expect(kept).not.toContain("2024-02");
  });
});
