import { describe, expect, test } from "bun:test";
import { renderStatsSeries, type StatsPoint, type StatsSeries } from "./stats.ts";
import { DAY } from "./testing/stats.test-helpers.ts";

describe("renderStatsSeries — rendering rules", () => {
  function series(points: StatsSeries["points"]): StatsSeries {
    return {
      metric: "mttr",
      service: "checkout-web",
      window: { since_ms: 0, until_ms: 13 * 7 * DAY },
      bucket_ms: 7 * DAY,
      points,
    };
  }

  test("a null value never prints as 0 — it prints the em dash, with its gap in a trailing column", () => {
    const out = renderStatsSeries(
      series([
        {
          start_ms: 0,
          end_ms: 7 * DAY,
          value: null,
          unit: "seconds_median",
          sample: 0,
          gap: "low_sample",
        },
        {
          start_ms: 7 * DAY,
          end_ms: 14 * DAY,
          value: 3600,
          unit: "seconds_median",
          sample: 4,
          gap: null,
        },
      ]),
    );
    expect(out).toContain("—");
    expect(out).not.toMatch(/\b0\s+seconds_median/);
    expect(out).toContain("low_sample");
    expect(out).toContain("3600");
  });

  test.each([null, 3])("a note stands once below the table, with a value of %p", (value) => {
    const point = {
      value,
      unit: "merges",
      sample: 0,
      gap: null,
      note: "Azure DevOps: Web failed.",
    };
    const out = renderStatsSeries(
      series([
        { start_ms: 0, end_ms: 7 * DAY, ...point },
        { start_ms: 7 * DAY, end_ms: 14 * DAY, ...point },
      ]),
    );
    expect(out.split("Azure DevOps: Web failed.")).toHaveLength(2);
  });

  test("summary line: N of M buckets had data, with gap reasons and counts", () => {
    const points: StatsPoint[] = [
      { start_ms: 0, end_ms: 7 * DAY, value: 10, unit: "incidents", sample: 10, gap: null },
      { start_ms: 7 * DAY, end_ms: 14 * DAY, value: 20, unit: "incidents", sample: 20, gap: null },
    ];
    for (let i = 2; i < 13; i++) {
      points.push({
        start_ms: i * 7 * DAY,
        end_ms: (i + 1) * 7 * DAY,
        value: null,
        unit: "incidents",
        sample: 0,
        gap: "low_sample",
      });
    }
    const out = renderStatsSeries(series(points));
    expect(out).toContain("2 of 13 buckets had data · 11 empty (11 low_sample)");
  });

  test("summary line lists multiple distinct gap reasons, most frequent first", () => {
    const out = renderStatsSeries(
      series([
        { start_ms: 0, end_ms: 7 * DAY, value: 1, unit: "merges", sample: 1, gap: null },
        {
          start_ms: 7 * DAY,
          end_ms: 14 * DAY,
          value: null,
          unit: "merges",
          sample: 0,
          gap: "low_sample",
        },
        {
          start_ms: 14 * DAY,
          end_ms: 21 * DAY,
          value: null,
          unit: "merges",
          sample: 0,
          gap: "low_sample",
        },
        {
          start_ms: 21 * DAY,
          end_ms: 28 * DAY,
          value: null,
          unit: "merges",
          sample: 0,
          gap: "no_repos",
        },
      ]),
    );
    expect(out).toContain("1 of 4 buckets had data · 3 empty (2 low_sample, 1 no_repos)");
  });

  // A caveated value is a REAL number carrying a gap — `mttr`'s median over two incidents
  // returns the median AND `low_sample`. Suppressing the gap whenever a value was present
  // rendered it as a bare number indistinguishable from a solid one, and the summary counted
  // it in a way that read as "this bucket had no data".
  test("a gap next to a REAL value is printed on its row and counted as caveated, not empty", () => {
    const out = renderStatsSeries(
      series([
        {
          start_ms: 0,
          end_ms: 7 * DAY,
          value: 1800,
          unit: "seconds_median",
          sample: 2,
          gap: "low_sample",
        },
        {
          start_ms: 7 * DAY,
          end_ms: 14 * DAY,
          value: 3600,
          unit: "seconds_median",
          sample: 9,
          gap: null,
        },
        {
          start_ms: 14 * DAY,
          end_ms: 21 * DAY,
          value: null,
          unit: "seconds_median",
          sample: 0,
          gap: "no_pagerduty_mapping",
        },
      ]),
    );
    // The caveated row carries BOTH its number and its gap...
    expect(out).toMatch(/1800\s+seconds_median\s+n=2\s+low_sample/);
    // ...the solid row carries no gap at all...
    expect(out).toMatch(/3600\s+seconds_median\s+n=9\s*$/m);
    // ...and the summary separates the two populations rather than merging them.
    expect(out).toContain(
      "2 of 3 buckets had data (1 caveated: 1 low_sample) · 1 empty (1 no_pagerduty_mapping)",
    );
  });

  // A null must still be distinguishable from a zero now that gaps print on every row: the
  // value column does that work, and it is the column that matters.
  test("a caveated 0 still renders 0 while an empty bucket renders the em dash", () => {
    const out = renderStatsSeries(
      series([
        { start_ms: 0, end_ms: 7 * DAY, value: 0, unit: "merges", sample: 3, gap: "mixed_source" },
        {
          start_ms: 7 * DAY,
          end_ms: 14 * DAY,
          value: null,
          unit: "merges",
          sample: 0,
          gap: "mixed_source",
        },
      ]),
    );
    expect(out).toMatch(/\s0\s+merges\s+n=3\s+mixed_source/);
    expect(out).toMatch(/—\s+merges\s+n=0\s+mixed_source/);
    expect(out).toContain("1 of 2 buckets had data (1 caveated: 1 mixed_source)");
    expect(out).toContain("1 empty (1 mixed_source)");
  });

  // `printHelp` advertises h/m/s buckets; date-only labels made every sub-day row identical.
  test("a sub-day bucket labels rows with the time, not four identical dates", () => {
    const SIX_H = 6 * 60 * 60 * 1000;
    const out = renderStatsSeries({
      metric: "pr-merges",
      service: "checkout-web",
      window: { since_ms: 0, until_ms: 4 * SIX_H },
      bucket_ms: SIX_H,
      points: [0, 1, 2, 3].map((i) => ({
        start_ms: i * SIX_H,
        end_ms: (i + 1) * SIX_H,
        value: i,
        unit: "merges",
        sample: i,
        gap: null,
      })),
    });
    expect(out).toContain("1970-01-01 00:00 → 1970-01-01 06:00");
    expect(out).toContain("1970-01-01 18:00 → 1970-01-02 00:00");
  });

  test("a day-or-wider bucket keeps date-only labels", () => {
    const out = renderStatsSeries(
      series([{ start_ms: 0, end_ms: 7 * DAY, value: 1, unit: "merges", sample: 1, gap: null }]),
    );
    expect(out).toContain("1970-01-01 → 1970-01-08");
    expect(out).not.toContain("1970-01-01 00:00");
  });

  test("a bucket size that doesn't divide evenly falls back to a raw-ms label", () => {
    const out = renderStatsSeries({
      metric: "mttr",
      service: "checkout-web",
      window: { since_ms: 0, until_ms: 12_345 },
      bucket_ms: 12_345,
      points: [{ start_ms: 0, end_ms: 12_345, value: 1, unit: "x", sample: 1, gap: null }],
    });
    expect(out).toContain("bucket 12345ms");
  });

  test("every bucket null → one plain sentence naming the dominant gap, not an all-dash table", () => {
    const out = renderStatsSeries(
      series([
        {
          start_ms: 0,
          end_ms: 7 * DAY,
          value: null,
          unit: "incidents",
          sample: 0,
          gap: "no_pagerduty_mapping",
        },
        {
          start_ms: 7 * DAY,
          end_ms: 14 * DAY,
          value: null,
          unit: "incidents",
          sample: 0,
          gap: "no_pagerduty_mapping",
        },
      ]),
    );
    expect(out).toContain("No data: all 2 buckets are empty");
    expect(out).toContain("no_pagerduty_mapping");
    // Not the per-bucket table shape — no per-bucket sample counts, and no "N of M buckets
    // had data" summary line (this sentence replaces both).
    expect(out).not.toContain("n=");
    expect(out).not.toContain("buckets had data");
  });

  function emptyBucket(i: number, gap: string | null): StatsPoint {
    return {
      start_ms: i * 7 * DAY,
      end_ms: (i + 1) * 7 * DAY,
      value: null,
      unit: "incidents",
      sample: 0,
      gap,
    };
  }

  test("every bucket null with NO gap at all names no dominant gap rather than inventing one", () => {
    const out = renderStatsSeries(series([emptyBucket(0, null), emptyBucket(1, null)]));
    expect(out.split("\n").at(-1)).toBe("No data: all 2 buckets are empty.");
  });

  test("the dominant gap is the MOST frequent one, wherever it first appears", () => {
    const out = renderStatsSeries(
      series([emptyBucket(0, "a_gap"), emptyBucket(1, "b_gap"), emptyBucket(2, "b_gap")]),
    );
    expect(out.split("\n").at(-1)).toBe("No data: all 3 buckets are empty (dominant gap: b_gap).");
  });

  test("a tie keeps the gap seen FIRST, and an ungapped empty bucket counts toward no gap", () => {
    const out = renderStatsSeries(
      series([emptyBucket(0, "first_gap"), emptyBucket(1, null), emptyBucket(2, "second_gap")]),
    );
    expect(out.split("\n").at(-1)).toBe(
      "No data: all 3 buckets are empty (dominant gap: first_gap).",
    );
  });

  test("a fractional value prints to three places; an integer prints bare", () => {
    const out = renderStatsSeries(
      series([
        { start_ms: 0, end_ms: 7 * DAY, value: 2.5, unit: "per_day", sample: 3, gap: null },
        { start_ms: 7 * DAY, end_ms: 14 * DAY, value: 4, unit: "per_day", sample: 4, gap: null },
      ]),
    );
    expect(out).toMatch(/ {5}2\.500 per_day/);
    expect(out).toMatch(/ {9}4 per_day/);
    expect(out).not.toContain("4.000");
  });

  test("empty buckets with no recorded gap are counted, with no empty parenthetical", () => {
    const out = renderStatsSeries(
      series([
        { start_ms: 0, end_ms: 7 * DAY, value: 1, unit: "incidents", sample: 1, gap: null },
        emptyBucket(1, null),
      ]),
    );
    expect(out.split("\n").at(-1)).toBe("1 of 2 buckets had data · 1 empty");
  });
});
