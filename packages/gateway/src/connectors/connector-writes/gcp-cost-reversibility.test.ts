// The reversibility of the GCP cost writes (connectors 0.30.0): what a budget update captures, the
// inverse it builds and the cases with none, and the irreversible delete and marks.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  capture,
  inverse,
  MARKS,
} from "../testing/gcp-cost-fixtures.ts";
import { REVERSIBILITY_TABLE } from "./reversibility.ts";

describe("GCP budget update: reversible by the same tool", () => {
  test("captures the display name, the amount and the currency as JSON", () => {
    expect(capture(BUDGET_UPDATE, { budget: BUDGET, amount: 750 }, budgetReply())).toEqual({
      displayName: '"team monthly"',
      amount: "500",
      currency: '"USD"',
    });
  });

  test("a last-period budget's limit, or a missing display name, cannot be restored", () => {
    expect(
      capture(BUDGET_UPDATE, { budget: BUDGET }, budgetReply({ limit: null, displayName: null })),
    ).toEqual({ displayName: "none", amount: "none", currency: '"USD"' });
  });

  test("the inverse sets back the fields the call changed, and only those", () => {
    expect(
      inverse(BUDGET_UPDATE, { budget: BUDGET, displayName: "team", amount: 750 }, budgetReply()),
    ).toEqual({ budget: BUDGET, displayName: "team monthly", amount: 500 });
    expect(inverse(BUDGET_UPDATE, { budget: BUDGET, amount: 750 }, budgetReply())).toEqual({
      budget: BUDGET,
      amount: 500,
    });
    // The budget's own currency, named, is no change of currency.
    expect(
      inverse(BUDGET_UPDATE, { budget: BUDGET, amount: 750, currency: "USD" }, budgetReply()),
    ).toEqual({ budget: BUDGET, amount: 500 });
  });

  test("no inverse when it would be incomplete or wrong", () => {
    const none: readonly Record<string, unknown>[] = [
      // thresholds and channels are not in the read
      { budget: BUDGET, amount: 750, thresholds: [{ percent: 90 }] },
      { budget: BUDGET, notificationChannels: [] },
      // another currency than the budget's
      { budget: BUDGET, amount: 750, currency: "EUR" },
      // nothing changed
      { budget: BUDGET, amount: 500 },
      { budget: BUDGET },
    ];
    for (const input of none)
      expect(inverse(BUDGET_UPDATE, input, budgetReply()), JSON.stringify(input)).toBeUndefined();
    // a last-period budget moved to a fixed amount
    expect(
      inverse(BUDGET_UPDATE, { budget: BUDGET, amount: 750 }, budgetReply({ limit: null })),
    ).toBeUndefined();
  });
});

describe("GCP cost writes: the rest", () => {
  test("the delete and the four marks are irreversible, with a reason; the create has no entry", () => {
    for (const id of [BUDGET_DELETE, ...MARKS]) {
      const decl = REVERSIBILITY_TABLE[id]?.decl;
      expect(decl?.class, id).toBe("irreversible");
      expect(decl?.class === "irreversible" ? decl.reason : "", id).not.toBe("");
    }
    expect(REVERSIBILITY_TABLE[BUDGET_CREATE]).toBeUndefined();
  });
});
