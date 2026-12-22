// Fixtures for the CloudZero write tests (connectors 0.33.0): the five tool ids, object ids in the
// connector's id form, recorded `cloudzero_budget_get`, `cloudzero_insight_get` and
// `cloudzero_recommendation_get` replies in the connector's own projections, and the helpers that
// run a row's before-state reader and its reversibility capture the way the runner does.
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const BUDGET_CREATE = "cloudzero_budget_create";
export const BUDGET_UPDATE = "cloudzero_budget_update";
export const BUDGET_DELETE = "cloudzero_budget_delete";
export const INSIGHT_UPDATE = "cloudzero_insight_update";
export const RECOMMENDATION_UPDATE = "cloudzero_recommendation_update";
export const BUDGET_IDS = [BUDGET_CREATE, BUDGET_UPDATE, BUDGET_DELETE] as const;
export const STATUS_IDS = [INSIGHT_UPDATE, RECOMMENDATION_UPDATE] as const;
export const IDS = [...BUDGET_IDS, ...STATUS_IDS] as const;

export const BUDGET = "bdg-7f3e2a91c4d8";
/** Two budgets whose ids share a tail: only the whole id tells them apart. */
export const OTHER_BUDGET = "bdg-0b1d6e53c4d8";
export const VIEW = "view-31a8";
export const INSIGHT = "ins-5d20c1";
export const RECOMMENDATION = "rec-9b41f7";

/** `cloudzero_budget_get`'s reply: the cost kit's `Budget` plus CloudZero's id, view, months and alerts. */
export const budgetReply = (over: Record<string, unknown> = {}) => ({
  id: BUDGET,
  name: "payments monthly",
  type: "real_cost",
  period: "monthly",
  limit: 1000,
  unit: null,
  currency: null,
  actualSpend: 412.5,
  forecastedSpend: null,
  startDate: "2027-01-01",
  endDate: "2027-01-31",
  viewId: VIEW,
  monthlyLimits: [
    { month: "2027-01", amount: 1000 },
    { month: "2027-02", amount: 1200 },
  ],
  skippedMonths: 0,
  alerts: [
    { percent: 50, enabled: true },
    { percent: 100, enabled: false },
  ],
  created: "1798761600",
  lastUpdated: "1798848000",
  ...over,
});

/** `cloudzero_insight_get`'s reply. */
export const insightReply = (over: Record<string, unknown> = {}) => ({
  id: INSIGHT,
  title: "EC2 spend up 40% in us-east-1",
  status: "new",
  effort: "low",
  category: "anomaly",
  costImpact: 1830.25,
  description: "Spend on EC2 instances rose sharply.",
  link: "https://app.cloudzero.com/insights/ins-5d20c1",
  created: "1798761600",
  lastUpdated: "1798848000",
  ...over,
});

/** `cloudzero_recommendation_get`'s reply: the cost kit's recommendation plus CloudZero's fields. */
export const recommendationReply = (over: Record<string, unknown> = {}) => ({
  id: RECOMMENDATION,
  provider: "aws",
  accountId: "123456789012",
  service: "AmazonEC2",
  resource: "i-0abc123",
  description: "Rightsize an underused EC2 instance",
  type: "CIR-AWS-00216",
  category: "rightsizing",
  saving: { amount: 212.4, period: "month", currency: null },
  resourcesAffected: null,
  createdAt: "2027-01-02T00:00:00.000Z",
  documentationUrl: null,
  status: "not_started",
  effort: "low",
  workItem: null,
  costImpactLast30Days: 212.4,
  realizedSavingsLast30Days: 0,
  ...over,
});
