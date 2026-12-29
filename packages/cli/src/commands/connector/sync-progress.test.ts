import { describe, expect, test } from "bun:test";
import { elapsed, isQuiet, progressText, type SyncProgress } from "./sync-progress.ts";

const NOW = 10_000_000;
const working = (quietMs: number): SyncProgress => ({
  phase: "working",
  startedAt: NOW - 130_000,
  itemsSaved: 1_240,
  lastActivityAt: NOW - quietMs,
});

describe("the text of a sync's progress", () => {
  test("working: time, items and the last activity", () => {
    expect(progressText(working(1_000), NOW)).toBe(
      "working   2m 10s   1,240 items   last activity 1s ago",
    );
  });

  test("two minutes without a sign of life may mean stuck, a second less does not", () => {
    expect(isQuiet(working(119_999), NOW)).toBe(false);
    expect(progressText(working(120_000), NOW)).toBe(
      "working   2m 10s   1,240 items   no sign of life for 2m 0s: it may be stuck",
    );
  });

  test("a wait for the request limit is never called stuck", () => {
    const p: SyncProgress = { ...working(900_000), phase: "waiting", waitingUntil: NOW + 40_000 };
    expect(isQuiet(p, NOW)).toBe(false);
    expect(progressText(p, NOW)).toEndWith("request limit of the service, goes on in 40s");
  });

  test("queued: behind how many, and next", () => {
    expect(progressText({ phase: "queued", queuedBehind: 3 }, NOW)).toBe(
      "queued behind 3 other syncs",
    );
    expect(progressText({ phase: "queued", queuedBehind: 1 }, NOW)).toBe(
      "queued behind 1 other sync",
    );
    expect(progressText({ phase: "queued", queuedBehind: 0 }, NOW)).toBe("queued, starts next");
  });

  test("elapsed time in seconds, minutes and hours", () => {
    expect([elapsed(-5), elapsed(59_999), elapsed(61_000), elapsed(3_700_000)]).toEqual([
      "0s",
      "59s",
      "1m 1s",
      "1h 1m",
    ]);
  });
});
