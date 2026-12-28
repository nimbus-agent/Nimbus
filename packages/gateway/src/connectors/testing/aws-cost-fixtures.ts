// Fixtures for the AWS cost write tests (connectors 0.28.0): the ten tool ids, ARNs in the forms
// Cost Explorer issues, recorded read replies in the connector's own projections, and the helpers
// that run a row's before-state reader and its reversibility capture the way the runner does.
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const CREATES = [
  "aws_budget_create",
  "aws_cost_anomaly_monitor_create",
  "aws_cost_anomaly_subscription_create",
] as const;
export const CHANGES = [
  "aws_budget_update",
  "aws_budget_delete",
  "aws_cost_anomaly_monitor_update",
  "aws_cost_anomaly_monitor_delete",
  "aws_cost_anomaly_subscription_update",
  "aws_cost_anomaly_subscription_delete",
] as const;
export const TAGS = "aws_cost_allocation_tag_update";
export const IDS = [...CREATES, ...CHANGES, TAGS] as const;

export const MONITOR =
  "arn:aws:ce::123456789012:anomalymonitor/0b1c2d3e-aaaa-bbbb-cccc-1234567890ab";
export const OTHER_MONITOR =
  "arn:aws:ce::123456789012:anomalymonitor/ffffffff-aaaa-bbbb-cccc-000000000000";
export const SUBSCRIPTION =
  "arn:aws:ce::123456789012:anomalysubscription/9a8b7c6d-aaaa-bbbb-cccc-1234567890ab";
export const TOPIC = "arn:aws:sns:us-east-1:123456789012:cost-alerts";

export const BUDGET_REPLY = {
  name: "team-monthly",
  type: "COST",
  period: "MONTHLY",
  limit: 500,
  unit: "USD",
  currency: "USD",
  actualSpend: 123.45,
  forecastedSpend: 410,
  startDate: "2026-12-01",
  endDate: null,
};

export const monitorItem = (arn: string, name: string) => ({
  arn,
  name,
  type: "DIMENSIONAL",
  dimension: "SERVICE",
  specification: null,
  createdAt: "2026-11-01",
  lastEvaluatedAt: "2026-12-20",
});
export const MONITORS_REPLY = {
  items: [monitorItem(OTHER_MONITOR, "other"), monitorItem(MONITOR, "services")],
  nextCursor: null,
  skipped: 0,
};

export const leaf = (key: string, value: string) => ({
  Dimensions: { Key: key, MatchOptions: ["GREATER_THAN_OR_EQUAL"], Values: [value] },
});
export const subscriptionItem = (over: Record<string, unknown> = {}) => ({
  arn: SUBSCRIPTION,
  name: "daily-digest",
  frequency: "DAILY",
  monitorArns: [MONITOR],
  subscribers: [
    { address: "a@example.com", type: "EMAIL", status: "CONFIRMED" },
    { address: "b@example.com", type: "EMAIL", status: "CONFIRMED" },
  ],
  thresholdExpression: leaf("ANOMALY_TOTAL_IMPACT_ABSOLUTE", "100"),
  ...over,
});
export const subscriptions = (item: unknown) => ({ items: [item], nextCursor: null, skipped: 0 });

export const TAGS_REPLY = {
  items: [
    { key: "team", type: "UserDefined", status: "Inactive" },
    { key: "env", type: "UserDefined", status: "Active" },
  ],
  nextCursor: null,
  skipped: 0,
};
