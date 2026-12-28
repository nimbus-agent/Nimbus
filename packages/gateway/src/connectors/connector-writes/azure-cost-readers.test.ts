// The Azure cost writes' before-state readers (connectors 0.29.0): a budget by scope and name, an
// Advisor recommendation by its ARM id.
import { describe, expect, test } from "bun:test";

import {
  BUDGET_DELETE,
  BUDGET_REPLY,
  BUDGET_UPDATE,
  DISMISS,
  POSTPONE,
  REACTIVATE,
  RECOMMENDATION,
  readArgs,
  recommendationReply,
  SCOPE,
  shown,
} from "../testing/azure-cost-fixtures.ts";

describe("Azure cost writes: the before-state readers", () => {
  test("a budget is read by scope and name, and an update shows what it changes", () => {
    const input = { scope: SCOPE, name: "team-monthly", amount: 750, endDate: "2037-12-01" };
    expect(readArgs(BUDGET_UPDATE, input)).toEqual({ scope: SCOPE, name: "team-monthly" });
    expect(readArgs(BUDGET_UPDATE, { scope: SCOPE })).toBeUndefined();
    expect(readArgs(BUDGET_UPDATE, { name: "team-monthly" })).toBeUndefined();
    expect(shown(BUDGET_UPDATE, input, BUDGET_REPLY)).toEqual([
      { label: "Budget", value: "team-monthly" },
      { label: "Scope", value: SCOPE },
      { label: "Type", value: "Cost" },
      { label: "Limit", value: "500 USD -> 750" },
      { label: "Period", value: "Monthly" },
      { label: "Actual spend", value: "123.45 USD" },
      { label: "Forecast spend", value: "410 USD" },
      { label: "Starts", value: "2026-12-01" },
      { label: "Ends", value: "2036-12-01 -> 2037-12-01" },
    ]);
  });

  test("a delete shows the budget as it stands", () => {
    const fields = shown(BUDGET_DELETE, { scope: SCOPE, name: "team-monthly" }, BUDGET_REPLY);
    expect(fields).toContainEqual({ label: "Limit", value: "500 USD" });
    expect(fields).toContainEqual({ label: "Ends", value: "2036-12-01" });
  });

  test("a reply naming another budget is refused, never shown as this one's", () => {
    expect(() =>
      shown(
        BUDGET_DELETE,
        { scope: SCOPE, name: "team-monthly" },
        { ...BUDGET_REPLY, name: "other" },
      ),
    ).toThrow(/not the budget the write names/);
  });

  test("a reply naming the budget in another letter case is this budget: Azure names ignore case", () => {
    const fields = shown(
      BUDGET_DELETE,
      { scope: SCOPE, name: "team-monthly" },
      { ...BUDGET_REPLY, name: "Team-Monthly" },
    );
    expect(fields).toContainEqual({ label: "Budget", value: "Team-Monthly" });
    expect(() =>
      shown(
        BUDGET_DELETE,
        { scope: SCOPE, name: "team-monthly" },
        { ...BUDGET_REPLY, name: "Team-Monthly2" },
      ),
    ).toThrow(/not the budget the write names/);
  });

  test("a recommendation is read by its ARM id and shown with its status and saving", () => {
    for (const id of [DISMISS, POSTPONE, REACTIVATE]) {
      expect(readArgs(id, { id: RECOMMENDATION, days: 7 }), id).toEqual({ id: RECOMMENDATION });
      expect(readArgs(id, {}), id).toBeUndefined();
    }
    expect(shown(POSTPONE, { id: RECOMMENDATION, days: 7 }, recommendationReply())).toEqual([
      { label: "Recommendation", value: "Right-size or shutdown underutilized virtual machines" },
      { label: "Status", value: "New" },
      { label: "Service", value: "Microsoft.Compute/virtualMachines" },
      {
        label: "Resource",
        value: `${SCOPE}/resourceGroups/prod/providers/Microsoft.Compute/virtualMachines/vm1`,
      },
      { label: "Saving", value: "123.4 USD per month" },
    ]);
  });

  test("a reply for another recommendation is refused; the id compares without regard to case", () => {
    expect(() =>
      shown(DISMISS, { id: RECOMMENDATION }, recommendationReply({ id: `${SCOPE}/other` })),
    ).toThrow(/not the recommendation the write names/);
    expect(() =>
      shown(
        DISMISS,
        { id: RECOMMENDATION },
        recommendationReply({ id: RECOMMENDATION.toUpperCase() }),
      ),
    ).not.toThrow();
  });

  test("a recommendation with nothing readable still names itself", () => {
    const fields = shown(
      DISMISS,
      { id: RECOMMENDATION },
      recommendationReply({
        description: null,
        status: null,
        service: null,
        resource: null,
        saving: { amount: null, period: "month", currency: null },
      }),
    );
    expect(fields).toEqual([{ label: "Recommendation", value: RECOMMENDATION }]);
  });
});
