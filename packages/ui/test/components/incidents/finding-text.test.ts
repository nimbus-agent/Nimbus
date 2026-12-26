import { describe, expect, it } from "vitest";
import { findingText } from "../../../src/components/incidents/finding-text";

const AT = Date.UTC(2026, 11, 23, 10, 0, 0);

describe("findingText", () => {
  it("says what a slow sync means, with no internal names", () => {
    expect(
      findingText({
        kind: "anomaly",
        key: "sync:duration_ms:sentry",
        service: "sentry",
        detail: { value: 28, z: 3.4, samples: 64, atMs: AT },
      }),
    ).toEqual({
      headline: "sentry: a sync took an unusual time",
      figures: "28 ms, compared with the 64 syncs before it, at 2026-12-23T10:00:00Z",
    });
  });

  it("does not claim a direction for a sync: an unusually low value opens a finding too", () => {
    for (const [key, headline] of [
      ["sync:duration_ms:s", "s: a sync took an unusual time"],
      ["sync:items_upserted:s", "s: a sync saved an unusual number of items"],
    ] as const) {
      const text = findingText({ kind: "anomaly", key, service: "s", detail: { value: 0 } });
      expect(text.headline).toBe(headline);
    }
  });

  it("gives the usual figure for an hourly count", () => {
    expect(
      findingText({
        kind: "anomaly",
        key: "index:ci_failed:api",
        service: "api",
        detail: { metric: "ci_failed", value: 9, mean: 1.25, z: 5, bucketStartMs: AT },
      }),
    ).toEqual({
      headline: "api: more failed CI runs than usual",
      figures: "9 in an hour, usually about 1.25, at 2026-12-23T10:00:00Z",
    });
  });

  it("says which expected event is missing", () => {
    const radar = { kind: "radar", key: "nightly", service: "api" };
    expect(findingText({ ...radar, detail: { lastAtMs: AT, maxGapMs: 21_600_000 } })).toEqual({
      headline: "api: an expected event is missing (nightly)",
      figures: "last seen 2026-12-23T10:00:00Z, expected at least every 6 h",
    });
    expect(
      findingText({ ...radar, detail: { lastAtMs: null, maxGapMs: 172_800_000 } }).figures,
    ).toBe("none seen so far, expected at least every 2 d");
    expect(findingText({ ...radar, detail: { maxGapMs: 90_000 * 60 } }).figures).toContain(
      "90 min",
    );
    expect(findingText({ ...radar, detail: null }).figures).toBe("none seen so far");
  });

  it("shows a kind or series it does not know as it came, without losing it", () => {
    expect(findingText({ kind: "new", key: "k\u202e", service: null, detail: { a: 1 } })).toEqual({
      headline: "no service: new k\\u{202E}",
      figures: "a: 1",
    });
    expect(
      findingText({ kind: "anomaly", key: "other:x", service: "s", detail: {} }).headline,
    ).toBe("s: anomaly other:x");
  });
});
