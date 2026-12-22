// The reversibility of the Vantage budget writes (connectors 0.31.0): what a budget update
// captures, the inverse it builds and the cases with none, and the irreversible delete.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  COST_REPORT,
  capture,
  inverse,
  READ_PERIODS,
} from "../testing/vantage-cost-fixtures.ts";
import { REVERSIBILITY_TABLE } from "./reversibility.ts";

describe("Vantage budget update: reversible by the same tool", () => {
  test("captures the name, the cost report and the periods as JSON, an open end as null", () => {
    expect(capture(BUDGET_UPDATE, { budgetToken: BUDGET, name: "x" }, budgetReply())).toEqual({
      name: '"team monthly"',
      costReportToken: `"${COST_REPORT}"`,
      periods: JSON.stringify(READ_PERIODS),
    });
  });

  test("what the update cannot write back is captured as none", () => {
    expect(
      capture(
        BUDGET_UPDATE,
        { budgetToken: BUDGET },
        budgetReply({
          name: "",
          costReportToken: null,
          periods: [{ startDate: "2027-01-01", endDate: null, amount: null }],
        }),
      ),
    ).toEqual({ name: "none", costReportToken: "none", periods: "none" });
    // More periods than a capture holds (512 characters).
    const many = Array.from({ length: 12 }, (_, i) => ({
      startDate: `2027-${String(i + 1).padStart(2, "0")}-01`,
      endDate: `2027-${String(i + 1).padStart(2, "0")}-28`,
      amount: 1000,
    }));
    expect(
      capture(BUDGET_UPDATE, { budgetToken: BUDGET }, budgetReply({ periods: many }))["periods"],
    ).toBe("none");
    // No periods at all: an update needs at least one.
    expect(
      capture(BUDGET_UPDATE, { budgetToken: BUDGET }, budgetReply({ periods: [] }))["periods"],
    ).toBe("none");
  });

  test("the inverse sets back the fields the call changed, and only those", () => {
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetToken: BUDGET, name: "team", costReportToken: "rprt_new" },
        budgetReply(),
      ),
    ).toEqual({ budgetToken: BUDGET, name: "team monthly", costReportToken: COST_REPORT });
    // The old periods go back as read: the open end stays null.
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetToken: BUDGET, periods: [{ startDate: "2027-01-01", amount: 900 }] },
        budgetReply(),
      ),
    ).toEqual({ budgetToken: BUDGET, periods: READ_PERIODS });
    // A name the call left as it was (once trimmed) is not set back.
    expect(
      inverse(
        BUDGET_UPDATE,
        { budgetToken: BUDGET, name: " team monthly ", costReportToken: "rprt_new" },
        budgetReply(),
      ),
    ).toEqual({ budgetToken: BUDGET, costReportToken: COST_REPORT });
  });

  test("no inverse when it would be incomplete or change nothing", () => {
    const none: readonly [Record<string, unknown>, Record<string, unknown>][] = [
      // a cost report set on a budget that had none: the update cannot clear it
      [{ budgetToken: BUDGET, costReportToken: "rprt_new" }, { costReportToken: null }],
      // periods replaced where an old period had no amount
      [
        { budgetToken: BUDGET, periods: [{ startDate: "2027-01-01", amount: 9 }] },
        { periods: [{ startDate: "2027-01-01", endDate: null, amount: null }] },
      ],
      // nothing changed: the same periods, an omitted end being the read's null
      [
        {
          budgetToken: BUDGET,
          periods: [
            { startDate: "2027-01-01", endDate: "2027-01-31", amount: 500 },
            { startDate: "2027-02-01", amount: 600 },
          ],
        },
        {},
      ],
      [{ budgetToken: BUDGET, name: "team monthly" }, {}],
      [{ budgetToken: BUDGET }, {}],
      // no token
      [{ name: "team" }, {}],
    ];
    for (const [input, over] of none)
      expect(
        inverse(BUDGET_UPDATE, input, budgetReply(over)),
        JSON.stringify(input),
      ).toBeUndefined();
  });

  test("the declaration restores exactly the three fields, by the update itself", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_UPDATE]?.decl;
    expect(decl?.class).toBe("reversible");
    if (decl?.class !== "reversible") throw new Error("not reversible");
    expect(decl.inverse).toBe(BUDGET_UPDATE);
    expect(decl.fromBefore).toEqual(["name", "costReportToken", "periods"]);
  });
});

describe("Vantage budget writes: the rest", () => {
  test("the delete is irreversible, with a reason naming the new token; the create has no entry", () => {
    const decl = REVERSIBILITY_TABLE[BUDGET_DELETE]?.decl;
    expect(decl?.class).toBe("irreversible");
    expect(decl?.class === "irreversible" ? decl.reason : "").toMatch(/new token/);
    expect(REVERSIBILITY_TABLE[BUDGET_CREATE]).toBeUndefined();
  });
});
