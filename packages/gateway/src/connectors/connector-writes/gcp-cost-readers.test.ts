// The before-state readers of the GCP cost writes (connectors 0.30.0): the args each sends, and what
// each shows the owner from a recorded reply in the connector's own projection.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  MARK_CLAIMED,
  MARK_DISMISSED,
  MARKS,
  OTHER_BUDGET,
  RECOMMENDATION,
  RECOMMENDATION_BY_ID,
  readArgs,
  readerOf,
  recommendationReply,
  shown,
} from "../testing/gcp-cost-fixtures.ts";
import { savingText } from "./cost-saving-text.ts";

const lines = (fields: readonly { label: string; value: string }[]) =>
  fields.map((f) => `${f.label}: ${f.value}`);

describe("GCP budget reader", () => {
  test("reads the budget the write names, by its whole resource name", () => {
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(readerOf(id).tool, id).toBe("gcp_budget_get");
      expect(readArgs(id, { budget: BUDGET, amount: 9 }), id).toEqual({ budget: BUDGET });
      expect(readArgs(id, {}), id).toBeUndefined();
    }
  });

  test("an update shows the display name and limit it changes; spend the API does not report is left out", () => {
    expect(
      lines(
        shown(BUDGET_UPDATE, { budget: BUDGET, displayName: "team", amount: 750 }, budgetReply()),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Display name: team monthly -> team",
      "Type: COST",
      "Limit: 500 USD -> 750",
      "Period: MONTH",
    ]);
  });

  test("a delete shows the budget as it is, a custom period's dates included", () => {
    expect(
      lines(
        shown(
          BUDGET_DELETE,
          { budget: BUDGET },
          budgetReply({ period: "CUSTOM", startDate: "2027-01-01", endDate: "2027-06-30" }),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Display name: team monthly",
      "Type: COST",
      "Limit: 500 USD",
      "Period: CUSTOM",
      "Starts: 2027-01-01",
      "Ends: 2027-06-30",
    ]);
  });

  test("a reply for another budget is refused, not shown", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budget: BUDGET }, budgetReply({ name: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
  });
});

describe("GCP recommendation reader", () => {
  test("every mark reads the recommendation it names", () => {
    for (const id of MARKS) {
      expect(readerOf(id).tool, id).toBe("gcp_recommendation_get");
      expect(readArgs(id, { recommendation: RECOMMENDATION }), id).toEqual({
        recommendation: RECOMMENDATION,
      });
      expect(readArgs(id, {}), id).toBeUndefined();
    }
  });

  test("shows what it says, its state now and the state the mark sets, and its saving", () => {
    expect(
      lines(shown(MARK_CLAIMED, { recommendation: RECOMMENDATION }, recommendationReply())),
    ).toEqual([
      "Recommendation: Save cost by stopping Idle VM 'vm1'.",
      "State: ACTIVE -> CLAIMED",
      "Recommender: google.compute.instance.IdleResourceRecommender",
      "Resource: //compute.googleapis.com/projects/prod-project/zones/us-central1-a/instances/vm1",
      "Saving: 24.5 USD per month",
    ]);
  });

  test("a write naming the project by id matches the reply, which names it by number", () => {
    expect(
      lines(
        shown(MARK_DISMISSED, { recommendation: RECOMMENDATION_BY_ID }, recommendationReply()),
      )[1],
    ).toBe("State: ACTIVE -> DISMISSED");
  });

  test("a reply for another recommendation is refused, not shown", () => {
    const other = RECOMMENDATION.replace(/recommendations\/[^/]+$/, "recommendations/other");
    expect(() =>
      shown(MARK_CLAIMED, { recommendation: RECOMMENDATION }, recommendationReply({ id: other })),
    ).toThrow(/not the recommendation the write names/);
    expect(() =>
      shown(
        MARK_CLAIMED,
        { recommendation: RECOMMENDATION },
        recommendationReply({ id: "projects/123456789012/recommendations/x" }),
      ),
    ).toThrow(/not the recommendation the write names/);
  });

  test("the saving text leaves out what the reply lacks", () => {
    expect(savingText({ saving: { amount: 3, currency: null, period: "year" } })).toBe(
      "3 per year",
    );
    expect(savingText({ saving: { amount: null } })).toBeUndefined();
  });
});
