import { describe, expect, test } from "bun:test";
import {
  CLOUDHEALTH_ACCOUNT,
  parseCloudhealthReport,
  planCloudhealthMonths,
} from "./cloudhealth-lines.ts";
import type { CostLine } from "./cost-line.ts";

const dims = (
  days: readonly string[],
  accounts = ["111111111111"],
  services = ["EC2 - Compute"],
) => [
  { time: days.map((label, i) => ({ name: String(i), label })) },
  { "AWS-Account": accounts.map((label) => ({ name: label, label })) },
  { "AWS-Service-Category": services.map((label) => ({ name: label, label })) },
];

/** A report where every (day, account, service) costs `cost` (wrapped as the one `cost` measure). */
function report(
  days: readonly string[],
  cost: unknown = [1.5],
  accounts?: string[],
  services?: string[],
) {
  const a = accounts ?? ["111111111111"];
  const s = services ?? ["EC2 - Compute"];
  return {
    dimensions: dims(days, a, s),
    data: days.map(() => a.map(() => s.map(() => cost))),
  };
}

const range = (from: number, to: number, month = "2026-10") =>
  Array.from({ length: to - from + 1 }, (_, i) => `${month}-${String(from + i).padStart(2, "0")}`);

describe("parseCloudhealthReport (Phase 8 S5a-4)", () => {
  test("lines carry the scope-level billing account, the account and the AWS provider", () => {
    const r = parseCloudhealthReport(report(["2026-10-01"]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.days).toEqual(["2026-10-01"]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({
      source: "cloudhealth",
      provider: "aws",
      billingAccountId: CLOUDHEALTH_ACCOUNT,
      billingPeriod: "2026-10",
      chargeDay: "2026-10-01",
      subAccountId: "111111111111",
      subAccountName: null,
      serviceName: "EC2 - Compute",
      billedCost: 1.5,
      effectiveCost: null,
      currency: "USD",
      importId: "cloudhealth:cloudhealth:2026-10",
    });
  });

  test("a bare number leaf and null at every level are read; null means no line", () => {
    const body = report(["2026-10-01", "2026-10-02"], 2);
    body.data[1] = null as never;
    const r = parseCloudhealthReport(body);
    expect(r.ok && r.lines.map((l) => [l.chargeDay, l.billedCost])).toEqual([["2026-10-01", 2]]);
    const nested = report(["2026-10-01"], [null], ["a", "b"]);
    (nested.data[0] as unknown[])[1] = null;
    const n = parseCloudhealthReport(nested);
    expect(n).toEqual({ ok: false, reason: "CloudHealth's report holds no data yet" });
  });

  test("two services sharing a label merge into one line", () => {
    const r = parseCloudhealthReport(report(["2026-10-01"], [2], undefined, ["EC2", "EC2"]));
    expect(r.ok && r.lines.map((l) => l.billedCost)).toEqual([4]);
  });

  test("dimensions other than time, AWS-Account, AWS-Service-Category in order are a gap", () => {
    const body = report(["2026-10-01"]);
    body.dimensions = [body.dimensions[1], body.dimensions[0], body.dimensions[2]] as never;
    const r = parseCloudhealthReport(body);
    expect(r).toEqual({
      ok: false,
      reason:
        "CloudHealth's report has unexpected dimensions: AWS-Account, time, AWS-Service-Category",
    });
  });

  test("a non-date label is a gap", () => {
    expect(parseCloudhealthReport(report(["Oct 1"]))).toEqual({
      ok: false,
      reason: "CloudHealth daily labels are not dates: Oct 1",
    });
  });

  test("a non-numeric leaf, a wrong-length row or a bad member is a gap", () => {
    expect(parseCloudhealthReport(report(["2026-10-01"], ["1.5"])).ok).toBe(false);
    expect(parseCloudhealthReport(report(["2026-10-01"], [Number.NaN])).ok).toBe(false);
    const short = report(["2026-10-01"], [1], ["a", "b"]);
    (short.data[0] as unknown[]).pop();
    expect(parseCloudhealthReport(short).ok).toBe(false);
    const extraDay = report(["2026-10-01"]);
    extraDay.data.push(extraDay.data[0] as never);
    expect(parseCloudhealthReport(extraDay).ok).toBe(false);
    const blank = report(["2026-10-01"], [1], [" "]);
    expect(parseCloudhealthReport(blank).ok).toBe(false);
    expect(parseCloudhealthReport({}).ok).toBe(false);
    expect(parseCloudhealthReport(report([])).ok).toBe(false);
  });
});

describe("CloudHealth's Total members (final review)", () => {
  test("a Total member in every dimension is skipped with its cells; a real account called Total is kept", () => {
    const body = {
      dimensions: [
        {
          time: [
            { name: "total", label: "Total" },
            { name: "0", label: "2026-10-01" },
          ],
        },
        {
          "AWS-Account": [
            { name: "total", label: "Total" },
            { name: "111", label: "111111111111" },
            { name: "222", label: "Total" },
          ],
        },
        {
          "AWS-Service-Category": [
            { name: "total", label: "Total" },
            { name: "ec2", label: "EC2" },
          ],
        },
      ],
      data: [
        [
          [[30], [30]],
          [[10], [10]],
          [[20], [20]],
        ],
        [
          [[30], [30]],
          [[10], [10]],
          [[20], [20]],
        ],
      ],
    };
    const r = parseCloudhealthReport(body);
    expect(
      r.ok && r.lines.map((l) => [l.chargeDay, l.subAccountId, l.serviceName, l.billedCost]),
    ).toEqual([
      ["2026-10-01", "111111111111", "EC2", 10],
      ["2026-10-01", "Total", "EC2", 20],
    ]);
  });

  test("a day whose every cell is null is not a reported day", () => {
    const body = {
      dimensions: dims(["2026-10-01", "2026-10-02"]),
      data: [[[[1]]], [[[null]]]],
    };
    const r = parseCloudhealthReport(body);
    expect(r.ok && r.days).toEqual(["2026-10-01"]);
  });
});

describe("planCloudhealthMonths", () => {
  const plan = (
    days: string[],
    today: string,
    fullMonths: string[] = [],
    stored: Record<string, CostLine[]> = {},
  ) => {
    const r = parseCloudhealthReport(report(days));
    if (!r.ok) throw new Error(r.reason);
    return planCloudhealthMonths({
      days: r.days,
      lines: r.lines,
      today,
      fullMonths,
      storedFor: (m) => stored[m] ?? [],
    });
  };
  const storedLine = (day: string, cost = 9): CostLine => {
    const r = parseCloudhealthReport(report([day], [cost]));
    if (!r.ok) throw new Error(r.reason);
    return r.lines[0] as CostLine;
  };

  test("a fully covered past month is written once and recorded as full", () => {
    const p = plan(range(1, 31), "2026-11-05");
    expect(p.writes.map((w) => [w.month, w.lines.length])).toEqual([["2026-10", 31]]);
    expect(p.fullMonths).toEqual(["2026-10"]);
    expect(p.gaps).toEqual([]);
  });

  test("a past month missing its last two days keeps their stored lines, is not full, and names the tail", () => {
    const stored = { "2026-10": [storedLine("2026-10-30"), storedLine("2026-10-31")] };
    const known = plan(range(1, 29), "2026-11-05", [], stored);
    expect(known.writes[0]?.lines.map((l) => l.chargeDay)).toContain("2026-10-31");
    expect(known.writes[0]?.lines).toHaveLength(31);
    expect(known.fullMonths).toEqual([]);
    expect(known.gaps).toEqual([]);
    const fresh = plan(range(1, 29), "2026-11-05");
    expect(fresh.gaps).toEqual([
      "CloudHealth's daily report ends on 2026-10-29, before 2026-10 closed",
    ]);
    expect(fresh.fullMonths).toEqual([]);
  });

  test("trailing null days do not make a past month full", () => {
    const r = parseCloudhealthReport({
      dimensions: dims(range(1, 31)),
      data: range(1, 31).map((d) => (d > "2026-10-29" ? null : [[[1]]])),
    });
    if (!r.ok) throw new Error(r.reason);
    const p = planCloudhealthMonths({
      days: r.days,
      lines: r.lines,
      today: "2026-11-01",
      fullMonths: [],
      storedFor: () => [],
    });
    expect(p.fullMonths).toEqual([]);
    expect(p.gaps).toEqual([
      "CloudHealth's daily report ends on 2026-10-29, before 2026-10 closed",
    ]);
  });

  test("an interior missing day is named", () => {
    const days = range(1, 31).filter((d) => d !== "2026-10-15");
    const p = plan(days, "2026-11-05");
    expect(p.gaps).toEqual([
      "CloudHealth's daily report skips 2026-10-15, so 2026-10 could not be read in full",
    ]);
    expect(p.fullMonths).toEqual([]);
  });

  test("the current month: written, never full; a report ending earlier keeps the stored later day", () => {
    const p = plan(range(1, 3, "2026-11"), "2026-11-05", [], {
      "2026-11": [storedLine("2026-11-04")],
    });
    expect(p.writes[0]?.lines.map((l) => l.chargeDay).sort()).toEqual([
      "2026-11-01",
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
    ]);
    expect(p.fullMonths).toEqual([]);
  });

  test("a stored line on a reported day is replaced, not kept", () => {
    const p = plan(["2026-11-01"], "2026-11-05", [], { "2026-11": [storedLine("2026-11-01", 99)] });
    expect(p.writes[0]?.lines.map((l) => l.billedCost)).toEqual([1.5]);
  });

  test("a label after today is a gap and nothing is written", () => {
    const p = plan([...range(1, 31), "2026-11-01"], "2026-10-31");
    expect(p.writes).toEqual([]);
    expect(p.gaps).toEqual([
      "CloudHealth reported a day after today (2026-11-01); nothing was written",
    ]);
  });

  test("the leading partial month: silent when read in full before, else the window gap", () => {
    const days = [...range(10, 31), ...range(1, 4, "2026-11")];
    const known = plan(days, "2026-11-05", ["2026-10"]);
    expect(known.gaps).toEqual([]);
    expect(known.fullMonths).toEqual(["2026-10"]);
    const unknown = plan(days, "2026-11-05");
    expect(unknown.gaps).toEqual([
      "CloudHealth's daily window starts on 2026-10-10, so 2026-10 could not be read in full",
    ]);
  });

  test("full months are kept to the last 24", () => {
    const old = Array.from({ length: 24 }, (_, i) =>
      new Date(Date.UTC(2024, i, 1)).toISOString().slice(0, 7),
    );
    const p = plan(range(1, 31), "2026-11-05", old);
    expect(p.fullMonths).toHaveLength(24);
    expect(p.fullMonths[0]).toBe("2024-02");
    expect(p.fullMonths.at(-1)).toBe("2026-10");
  });
});

describe("CodeRabbit: zero-cost days and an all-null report", () => {
  test("a day reported at zero keeps one zero line, so later runs still count it covered", () => {
    const r = parseCloudhealthReport(report(["2026-10-01"], [0]));
    expect(r.ok && r.days).toEqual(["2026-10-01"]);
    expect(r.ok && r.lines.map((l) => [l.chargeDay, l.billedCost])).toEqual([["2026-10-01", 0]]);
  });

  test("a zero cell beside a nonzero one adds no line", () => {
    const r = parseCloudhealthReport(report(["2026-10-01"], [0], ["a", "b"]));
    const body = report(["2026-10-01"], [0], ["a", "b"]);
    ((body.data[0] as unknown[])[1] as unknown[])[0] = [3];
    const mixed = parseCloudhealthReport(body);
    expect(r.ok && r.lines).toHaveLength(1);
    expect(mixed.ok && mixed.lines.map((l) => l.billedCost)).toEqual([3]);
  });

  test("a report whose every day is null is not data", () => {
    const body = report(["2026-10-01", "2026-10-02"]);
    body.data = [null, null] as never;
    expect(parseCloudhealthReport(body)).toEqual({
      ok: false,
      reason: "CloudHealth's report holds no data yet",
    });
  });
});
