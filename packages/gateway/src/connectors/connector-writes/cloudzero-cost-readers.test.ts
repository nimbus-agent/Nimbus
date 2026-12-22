// The before-state readers of the CloudZero writes (connectors 0.33.0): the args they send, and what
// they show the owner from recorded replies in the connector's own projections.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  INSIGHT,
  INSIGHT_UPDATE,
  insightReply,
  OTHER_BUDGET,
  RECOMMENDATION,
  RECOMMENDATION_UPDATE,
  readArgs,
  readerOf,
  recommendationReply,
  shown,
} from "../testing/cloudzero-cost-fixtures.ts";
import { alertsText, monthsText } from "./cloudzero-cost-readers.ts";

const lines = (fields: readonly { label: string; value: string }[]) =>
  fields.map((f) => `${f.label}: ${f.value}`);

describe("CloudZero budget reader", () => {
  test("reads the budget the write names, by its id, and nothing else", () => {
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(readerOf(id).tool, id).toBe("cloudzero_budget_get");
      expect(readArgs(id, { budgetId: BUDGET, name: "x", viewId: "v" }), id).toEqual({
        budgetId: BUDGET,
      });
      expect(readArgs(id, {}), id).toBeUndefined();
      expect(readArgs(id, { budgetId: "" }), id).toBeUndefined();
    }
  });

  test("an update shows each field it changes, the months and alerts laid over the stored ones", () => {
    expect(
      lines(
        shown(
          BUDGET_UPDATE,
          {
            budgetId: BUDGET,
            name: "payments",
            viewId: "view-other",
            monthlyLimits: [
              { month: "2027-02", amount: 1500 },
              { month: "2027-03", amount: 900 },
            ],
            alerts: [{ percent: 100, enabled: true }],
          },
          budgetReply(),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: payments monthly -> payments",
      "View: view-31a8 -> view-other",
      "Type: real_cost",
      "Limit: 1000",
      "Period: monthly",
      "Actual spend: 412.5",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Monthly limits: 2027-01: 1000, 2027-02: 1200 -> 2027-01: 1000, 2027-02: 1500, 2027-03: 900",
      "Alerts: 50% on, 100% off -> 50% on, 100% on",
    ]);
  });

  test("a delete shows the budget as it is; no months and no alerts say so", () => {
    expect(
      lines(
        shown(
          BUDGET_DELETE,
          { budgetId: BUDGET },
          budgetReply({ monthlyLimits: [], alerts: [], actualSpend: null, viewId: null }),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: payments monthly",
      "Type: real_cost",
      "Limit: 1000",
      "Period: monthly",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Monthly limits: (none)",
      "Alerts: (none)",
    ]);
  });

  test("a reply for another budget is refused, not shown; so is one with no id", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ id: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
    expect(() => shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ id: null }))).toThrow(
      /no id/,
    );
  });

  test("a reply named like the write's budget is not mistaken for it: the id is compared", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ name: BUDGET, id: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
  });

  test("the months and alerts text: empty, unreadable, sorted", () => {
    expect(monthsText(new Map())).toBe("(none)");
    expect(
      monthsText(
        new Map<string, unknown>([
          ["2027-02", null],
          ["2027-01", 5],
        ]),
      ),
    ).toBe("2027-01: 5, 2027-02: (unknown)");
    expect(alertsText(new Map())).toBe("(none)");
    expect(
      alertsText(
        new Map<string, unknown>([
          ["100", "Y"],
          ["50", false],
        ]),
      ),
    ).toBe("50% off, 100% (unknown)");
  });
});

describe("CloudZero insight and recommendation readers", () => {
  test("each reads the object the write names, by its id", () => {
    expect(readerOf(INSIGHT_UPDATE).tool).toBe("cloudzero_insight_get");
    expect(readArgs(INSIGHT_UPDATE, { insightId: INSIGHT, status: "addressed" })).toEqual({
      insightId: INSIGHT,
    });
    expect(readArgs(INSIGHT_UPDATE, { status: "addressed" })).toBeUndefined();
    expect(readerOf(RECOMMENDATION_UPDATE).tool).toBe("cloudzero_recommendation_get");
    expect(
      readArgs(RECOMMENDATION_UPDATE, { recommendationId: RECOMMENDATION, status: "ignored" }),
    ).toEqual({ recommendationId: RECOMMENDATION });
    expect(readArgs(RECOMMENDATION_UPDATE, { recommendationId: "" })).toBeUndefined();
  });

  test("an insight shows its title and the status it moves to; its description is left out", () => {
    const text = lines(
      shown(INSIGHT_UPDATE, { insightId: INSIGHT, status: "addressed" }, insightReply()),
    );
    expect(text).toEqual([
      "Insight: EC2 spend up 40% in us-east-1",
      "Status: new -> addressed",
      "Effort: low",
      "Category: anomaly",
      "Cost impact: 1830.25",
    ]);
    expect(text.join("\n")).not.toContain("rose sharply");
  });

  test("a recommendation shows its title, the status it moves to and its monthly saving", () => {
    expect(
      lines(
        shown(
          RECOMMENDATION_UPDATE,
          { recommendationId: RECOMMENDATION, status: "ignored" },
          recommendationReply(),
        ),
      ),
    ).toEqual([
      "Recommendation: Rightsize an underused EC2 instance",
      "Status: not_started -> ignored",
      "Type: CIR-AWS-00216",
      "Service: AmazonEC2",
      "Resource: i-0abc123",
      "Effort: low",
      "Saving: 212.4 per month",
    ]);
  });

  test("a reply for another object is refused, not shown", () => {
    expect(() =>
      shown(
        INSIGHT_UPDATE,
        { insightId: INSIGHT, status: "ignored" },
        insightReply({ id: "ins-other" }),
      ),
    ).toThrow(/not the insight the write names/);
    expect(() =>
      shown(
        RECOMMENDATION_UPDATE,
        { recommendationId: RECOMMENDATION, status: "ignored" },
        recommendationReply({ id: RECOMMENDATION.toUpperCase() }),
      ),
    ).toThrow(/not the recommendation the write names/);
  });
});
