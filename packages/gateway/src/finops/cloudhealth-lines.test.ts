import { describe, expect, test } from "bun:test";
import {
  CLOUDHEALTH_ACCOUNT,
  parseCloudhealthReport,
  planCloudhealthMonths,
} from "./cloudhealth-lines.ts";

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
    expect(n.ok && n.lines).toEqual([]);
    expect(n.ok && n.days).toEqual(["2026-10-01"]);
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

describe("planCloudhealthMonths", () => {
  const plan = (days: string[], today: string, fullMonths: string[] = []) => {
    const r = parseCloudhealthReport(report(days));
    if (!r.ok) throw new Error(r.reason);
    return planCloudhealthMonths({ days: r.days, lines: r.lines, today, fullMonths });
  };

  test("a fully covered past month is written once and recorded as full", () => {
    const p = plan(range(1, 31), "2026-11-05");
    expect(p.writes.map((w) => [w.month, w.lines.length])).toEqual([["2026-10", 31]]);
    expect(p.fullMonths).toEqual(["2026-10"]);
    expect(p.gaps).toEqual([]);
  });

  test("a past month missing its last two days is not written and gets the tail gap", () => {
    const p = plan(range(1, 29), "2026-11-05");
    expect(p.writes).toEqual([]);
    expect(p.gaps).toEqual([
      "CloudHealth's daily report ends on 2026-10-29, before 2026-10 closed",
    ]);
  });

  test("an interior missing day is not written", () => {
    const days = range(1, 31).filter((d) => d !== "2026-10-15");
    const p = plan(days, "2026-11-05");
    expect(p.writes).toEqual([]);
    expect(p.gaps).toEqual([
      "CloudHealth's daily report skips 2026-10-15, so 2026-10 could not be read in full",
    ]);
  });

  test("the current month covered from the 1st to yesterday is written, not recorded as full", () => {
    const p = plan(range(1, 4, "2026-11"), "2026-11-05");
    expect(p.writes.map((w) => w.month)).toEqual(["2026-11"]);
    expect(p.fullMonths).toEqual([]);
  });

  test("a label after today is a gap and nothing is written", () => {
    const p = plan([...range(1, 31), "2026-11-01"], "2026-10-31");
    expect(p.writes).toEqual([]);
    expect(p.gaps).toEqual([
      "CloudHealth reported a day after today (2026-11-01); nothing was written",
    ]);
  });

  test("the window's leading partial month: silent when read in full before, else the window gap", () => {
    const days = [...range(10, 31), ...range(1, 4, "2026-11")];
    const known = plan(days, "2026-11-05", ["2026-10"]);
    expect(known.writes.map((w) => w.month)).toEqual(["2026-11"]);
    expect(known.gaps).toEqual([]);
    expect(known.fullMonths).toEqual(["2026-10"]);
    const unknown = plan(days, "2026-11-05");
    expect(unknown.writes.map((w) => w.month)).toEqual(["2026-11"]);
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
