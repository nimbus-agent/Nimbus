// The Azure cost writes' reversibility (connectors 0.29.0): each inverse built from a recorded reply,
// the delete irreversible, the create unknown.
import { describe, expect, test } from "bun:test";

import {
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_REPLY,
  BUDGET_UPDATE,
  DISMISS,
  inverse,
  POSTPONE,
  REACTIVATE,
  RECOMMENDATION,
  recommendationReply,
  rowOf,
  SCOPE,
} from "../testing/azure-cost-fixtures.ts";
import { REVERSIBILITY_TABLE, reversibilityClassOf } from "./reversibility.ts";

const base = { scope: SCOPE, name: "team-monthly" };

describe("Azure cost writes: reversibility", () => {
  test("classes: the update reversible through itself, the delete irreversible, the create unknown", () => {
    const d = REVERSIBILITY_TABLE[BUDGET_UPDATE]?.decl;
    expect(d?.class === "reversible" && d.inverse).toBe(BUDGET_UPDATE);
    expect(reversibilityClassOf(rowOf(BUDGET_DELETE))).toBe("irreversible");
    expect(REVERSIBILITY_TABLE[BUDGET_CREATE]).toBeUndefined();
    expect(reversibilityClassOf(rowOf(BUDGET_CREATE))).toBe("unknown");
    for (const id of [DISMISS, POSTPONE]) {
      const e = REVERSIBILITY_TABLE[id]?.decl;
      expect(e?.class === "reversible" && e.inverse, id).toBe(REACTIVATE);
    }
    const r = REVERSIBILITY_TABLE[REACTIVATE]?.decl;
    expect(r?.class === "reversible" && r.inverse).toBe(DISMISS);
  });

  test("a budget update is undone with the old amount, period and end date; an unchanged call has no inverse", () => {
    expect(
      inverse(
        BUDGET_UPDATE,
        { ...base, amount: 750, timeGrain: "Quarterly", endDate: "2037-12-01" },
        BUDGET_REPLY,
      ),
    ).toEqual({ ...base, amount: 500, timeGrain: "Monthly", endDate: "2036-12-01" });
    expect(inverse(BUDGET_UPDATE, { ...base, amount: 750 }, BUDGET_REPLY)).toEqual({
      ...base,
      amount: 500,
    });
    expect(inverse(BUDGET_UPDATE, { ...base, amount: 500 }, BUDGET_REPLY)).toBeUndefined();
  });

  test("a budget update that replaces the alerts, or whose old value is unreadable, has no inverse", () => {
    expect(
      inverse(BUDGET_UPDATE, { ...base, amount: 750, alerts: [{ threshold: 80 }] }, BUDGET_REPLY),
    ).toBeUndefined();
    expect(
      inverse(BUDGET_UPDATE, { ...base, amount: 750 }, { ...BUDGET_REPLY, limit: null }),
    ).toBeUndefined();
    expect(
      inverse(
        BUDGET_UPDATE,
        { ...base, timeGrain: "Annually" },
        { ...BUDGET_REPLY, period: "BillingMonth" },
      ),
    ).toBeUndefined();
  });

  test("a dismissal or postponement of a new recommendation is undone by a reactivation", () => {
    expect(inverse(DISMISS, { id: RECOMMENDATION }, recommendationReply())).toEqual({
      id: RECOMMENDATION,
    });
    expect(inverse(POSTPONE, { id: RECOMMENDATION, days: 7 }, recommendationReply())).toEqual({
      id: RECOMMENDATION,
    });
  });

  test("one already postponed, dismissed or in an unknown state has no inverse: a reactivation would also remove the earlier suppression", () => {
    for (const status of ["Postponed", "Dismissed", "Completed", null]) {
      expect(
        inverse(DISMISS, { id: RECOMMENDATION }, recommendationReply({ status })),
        String(status),
      ).toBeUndefined();
      expect(
        inverse(POSTPONE, { id: RECOMMENDATION, days: 7 }, recommendationReply({ status })),
        String(status),
      ).toBeUndefined();
    }
  });

  test("a reactivation of a dismissed recommendation is undone by a dismissal; a postponed one cannot be (its length is not readable)", () => {
    expect(
      inverse(REACTIVATE, { id: RECOMMENDATION }, recommendationReply({ status: "Dismissed" })),
    ).toEqual({ id: RECOMMENDATION });
    for (const status of ["Postponed", "New", null]) {
      expect(
        inverse(REACTIVATE, { id: RECOMMENDATION }, recommendationReply({ status })),
        String(status),
      ).toBeUndefined();
    }
  });
});
