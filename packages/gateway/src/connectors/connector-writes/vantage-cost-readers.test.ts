// The before-state reader of the Vantage budget writes (connectors 0.31.0): the args it sends, and
// what it shows the owner from a recorded reply in the connector's own projection.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  COST_REPORT,
  OTHER_BUDGET,
  readArgs,
  readerOf,
  shown,
  WORKSPACE,
} from "../testing/vantage-cost-fixtures.ts";
import { periodsText } from "./vantage-cost-readers.ts";

const lines = (fields: readonly { label: string; value: string }[]) =>
  fields.map((f) => `${f.label}: ${f.value}`);

describe("Vantage budget reader", () => {
  test("reads the budget the write names, by its token, and nothing else", () => {
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(readerOf(id).tool, id).toBe("vantage_budget_get");
      expect(readArgs(id, { budgetToken: BUDGET, name: "x" }), id).toEqual({
        budgetToken: BUDGET,
      });
      expect(readArgs(id, {}), id).toBeUndefined();
      expect(readArgs(id, { budgetToken: "" }), id).toBeUndefined();
    }
  });

  test("an update shows the name, cost report and periods it changes; the new periods replace the list", () => {
    expect(
      lines(
        shown(
          BUDGET_UPDATE,
          {
            budgetToken: BUDGET,
            name: "team",
            costReportToken: "rprt_new",
            periods: [{ startDate: "2027-03-01", amount: 900 }],
          },
          budgetReply(),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: team monthly -> team",
      `Workspace: ${WORKSPACE}`,
      `Cost report: ${COST_REPORT} -> rprt_new`,
      "Type: cost",
      "Limit: 500",
      "Period: 1 month",
      "Actual spend: 212.5",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Periods: 2027-01-01 to 2027-01-31: 500; 2027-02-01 to open: 600 -> 2027-03-01 to open: 900",
    ]);
  });

  test("a delete shows the budget as it is; a budget with no cost report says so", () => {
    expect(
      lines(
        shown(
          BUDGET_DELETE,
          { budgetToken: BUDGET },
          budgetReply({ costReportToken: null, actualSpend: null }),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: team monthly",
      `Workspace: ${WORKSPACE}`,
      "Cost report: (none)",
      "Type: cost",
      "Limit: 500",
      "Period: 1 month",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Periods: 2027-01-01 to 2027-01-31: 500; 2027-02-01 to open: 600",
    ]);
  });

  test("a reply for another budget is refused, not shown; so is one with no token", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budgetToken: BUDGET }, budgetReply({ token: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
    expect(() =>
      shown(BUDGET_DELETE, { budgetToken: BUDGET }, budgetReply({ token: null })),
    ).toThrow(/no token/);
  });

  test("a reply named like the write's budget is not mistaken for it: the token is compared", () => {
    expect(() =>
      shown(
        BUDGET_DELETE,
        { budgetToken: BUDGET },
        budgetReply({ name: BUDGET, token: OTHER_BUDGET }),
      ),
    ).toThrow(/not the budget the write names/);
  });

  test("the period text reads an open end and a missing amount, and an empty list", () => {
    expect(periodsText([{ startDate: "2027-01-01", endDate: null, amount: null }])).toBe(
      "2027-01-01 to open: (none)",
    );
    expect(periodsText([])).toBe("(none)");
    expect(periodsText(undefined)).toBeUndefined();
  });
});
