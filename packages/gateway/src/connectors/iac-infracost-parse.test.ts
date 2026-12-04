import { describe, expect, test } from "bun:test";
import { parseInfracostOutput } from "./iac-infracost-parse.ts";

const TAIL = "Infracost list prices; informational, not part of the approval";

function out(o: Record<string, unknown>): string {
  return JSON.stringify({
    version: "0.2",
    currency: "USD",
    totalMonthlyCost: "120.5",
    pastTotalMonthlyCost: "100",
    diffTotalMonthlyCost: "20.5",
    summary: { totalUnsupportedResources: 0 },
    ...o,
  });
}

describe("parseInfracostOutput (Phase 8 S5c)", () => {
  test("past, total and diff", () => {
    expect(parseInfracostOutput(out({}))).toEqual({
      kind: "estimate",
      text: `monthly $100.00 → $120.50 (+$20.50/month), ${TAIL}`,
    });
  });

  test("null past or diff shows the total only", () => {
    const want = { kind: "estimate", text: `monthly $120.50, ${TAIL}` } as const;
    expect(parseInfracostOutput(out({ pastTotalMonthlyCost: null }))).toEqual(want);
    expect(parseInfracostOutput(out({ diffTotalMonthlyCost: null }))).toEqual(want);
  });

  test("a negative diff prints -$42.50/month", () => {
    const r = parseInfracostOutput(
      out({
        pastTotalMonthlyCost: "142.5",
        totalMonthlyCost: "100",
        diffTotalMonthlyCost: "-42.50",
      }),
    );
    expect(r).toEqual({
      kind: "estimate",
      text: `monthly $142.50 → $100.00 (-$42.50/month), ${TAIL}`,
    });
    expect(JSON.stringify(r)).not.toContain("$-");
    expect(JSON.stringify(r)).not.toContain("+-");
  });

  test("a non-USD currency is printed by its code", () => {
    expect(parseInfracostOutput(out({ currency: "EUR" }))).toEqual({
      kind: "estimate",
      text: `monthly EUR 100.00 → EUR 120.50 (+EUR 20.50/month), ${TAIL}`,
    });
  });

  test("unsupported resources are named", () => {
    const one = parseInfracostOutput(out({ summary: { totalUnsupportedResources: 1 } }));
    expect(
      one.kind === "estimate" && one.text.endsWith("; 1 resource not priced by Infracost"),
    ).toBe(true);
    const three = parseInfracostOutput(out({ summary: { totalUnsupportedResources: 3 } }));
    expect(
      three.kind === "estimate" && three.text.endsWith("; 3 resources not priced by Infracost"),
    ).toBe(true);
  });

  test("a null or missing total is a reason, never a number", () => {
    expect(parseInfracostOutput(out({ totalMonthlyCost: null })).kind).toBe("unavailable");
    expect(parseInfracostOutput(out({ totalMonthlyCost: undefined })).kind).toBe("unavailable");
  });

  test("a non-decimal value is a reason", () => {
    expect(parseInfracostOutput(out({ totalMonthlyCost: "12e3" })).kind).toBe("unavailable");
    expect(parseInfracostOutput(out({ diffTotalMonthlyCost: 5 })).kind).toBe("unavailable");
    expect(parseInfracostOutput(out({ currency: "usd$" })).kind).toBe("unavailable");
  });

  test("another output version is refused with the v0.10 reason", () => {
    expect(parseInfracostOutput(out({ version: "0.3" }))).toEqual({
      kind: "unavailable",
      reason: "unsupported Infracost output (version 0.3); Nimbus supports the v0.10 CLI",
    });
    expect(parseInfracostOutput(out({ version: 2 })).kind).toBe("unavailable");
  });

  test("bad JSON and a non-object are reasons", () => {
    expect(parseInfracostOutput("{nope")).toEqual({
      kind: "unavailable",
      reason: "Infracost's output could not be read",
    });
    expect(parseInfracostOutput("[]").kind).toBe("unavailable");
  });

  test("a project error is a reason, never a total (final review)", () => {
    const r = parseInfracostOutput(
      out({
        totalMonthlyCost: "0",
        projects: [{ metadata: { errors: [{ message: "parse failed /home/me" }] } }],
      }),
    );
    expect(r).toEqual({ kind: "unavailable", reason: "Infracost reported errors for this plan" });
    expect(JSON.stringify(r)).not.toContain("/home/me");
    expect(parseInfracostOutput(out({ projects: [{ metadata: { errors: [] } }] })).kind).toBe(
      "estimate",
    );
  });

  test("CodeRabbit: an overflowing decimal, a negative total and an object version are handled", () => {
    expect(parseInfracostOutput(out({ totalMonthlyCost: "9".repeat(400) })).kind).toBe(
      "unavailable",
    );
    expect(
      parseInfracostOutput(out({ totalMonthlyCost: "-12", pastTotalMonthlyCost: null })),
    ).toEqual({ kind: "estimate", text: `monthly -$12.00, ${TAIL}` });
    expect(parseInfracostOutput(out({ version: { toString: null } }))).toEqual({
      kind: "unavailable",
      reason: "unsupported Infracost output (version unknown); Nimbus supports the v0.10 CLI",
    });
  });
});
