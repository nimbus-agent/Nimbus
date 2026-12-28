// Fixtures for the GCP cost write tests (connectors 0.30.0): the seven tool ids, a budget and a
// recommendation name in the forms Google issues, recorded read replies in the connector's own
// projections, and the helpers that run a row's before-state reader and its reversibility capture the
// way the runner does.
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const BUDGET_CREATE = "gcp_budget_create";
export const BUDGET_UPDATE = "gcp_budget_update";
export const BUDGET_DELETE = "gcp_budget_delete";
export const MARK_CLAIMED = "gcp_recommendation_mark_claimed";
export const MARK_SUCCEEDED = "gcp_recommendation_mark_succeeded";
export const MARK_FAILED = "gcp_recommendation_mark_failed";
export const MARK_DISMISSED = "gcp_recommendation_mark_dismissed";
export const BUDGETS = [BUDGET_CREATE, BUDGET_UPDATE, BUDGET_DELETE] as const;
export const MARKS = [MARK_CLAIMED, MARK_SUCCEEDED, MARK_FAILED, MARK_DISMISSED] as const;
export const IDS = [...BUDGETS, ...MARKS] as const;

export const ACCOUNT = "01A2B3-C4D5E6-F7A8B9";
export const BUDGET = `billingAccounts/${ACCOUNT}/budgets/4f2c8e1a-9b3d-4e7f-a1c2-6d5e8f9a0b1c`;
/** Two budgets whose ids share a tail: only the whole name tells them apart. */
export const OTHER_BUDGET = `billingAccounts/${ACCOUNT}/budgets/7a1d0c3e-1b2a-4c5d-a1c2-6d5e8f9a0b1c`;
const REC_TAIL =
  "/locations/global/recommenders/google.compute.instance.IdleResourceRecommender/recommendations/7c1a3e5f-0b2d-4c6e-8f1a-3b5d7e9f1a2c";
/** A recommendation as Recommender returns it: the project by its number. */
export const RECOMMENDATION = `projects/123456789012${REC_TAIL}`;
/** The same recommendation as a caller may name it: the project by its id. */
export const RECOMMENDATION_BY_ID = `projects/prod-project${REC_TAIL}`;

/** `gcp_budget_get`'s reply: the cost kit's `Budget` plus `displayName`. */
export const budgetReply = (over: Record<string, unknown> = {}) => ({
  name: BUDGET,
  displayName: "team monthly",
  type: "COST",
  period: "MONTH",
  limit: 500,
  unit: "USD",
  currency: "USD",
  actualSpend: null,
  forecastedSpend: null,
  startDate: null,
  endDate: null,
  ...over,
});

/** `gcp_recommendation_get`'s reply: the cost kit's `Recommendation`, `status` being its state. */
export const recommendationReply = (over: Record<string, unknown> = {}) => ({
  id: RECOMMENDATION,
  provider: "gcp",
  accountId: "123456789012",
  service: "google.compute.instance.IdleResourceRecommender",
  resource: "//compute.googleapis.com/projects/prod-project/zones/us-central1-a/instances/vm1",
  description: "Save cost by stopping Idle VM 'vm1'.",
  type: "STOP_VM",
  category: "COST",
  saving: { amount: 24.5, period: "month", currency: "USD" },
  resourcesAffected: 1,
  createdAt: "2026-12-01T00:00:00Z",
  documentationUrl: null,
  status: "ACTIVE",
  ...over,
});
