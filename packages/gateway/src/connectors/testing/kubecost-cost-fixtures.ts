// Fixtures for the Kubecost budget write tests (connectors 0.32.0): the three tool ids, budget ids,
// a recorded `kubecost_budget_get` reply in the connector's own projection, and the helpers that
// run a row's before-state reader and its reversibility capture the way the runner does.
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const BUDGET_CREATE = "kubecost_budget_create";
export const BUDGET_UPDATE = "kubecost_budget_update";
export const BUDGET_DELETE = "kubecost_budget_delete";
export const IDS = [BUDGET_CREATE, BUDGET_UPDATE, BUDGET_DELETE] as const;

export const BUDGET = "budget-7f3e2a91c4d8";
/** Two budgets whose ids share a tail: only the whole id tells them apart. */
export const OTHER_BUDGET = "budget-0b1d6e53c4d8";

/** The workloads the recorded budget covers. */
export const READ_VALUES = { namespace: ["payments", "checkout"], cluster: ["prod"] };

/** `kubecost_budget_get`'s reply: the cost kit's `Budget` plus Kubecost's id, workloads and actions. */
export const budgetReply = (over: Record<string, unknown> = {}) => ({
  id: BUDGET,
  name: "payments monthly",
  type: "allocations",
  period: "monthly",
  limit: 400,
  unit: null,
  currency: null,
  actualSpend: 123.45,
  forecastedSpend: null,
  startDate: "2027-01-01",
  endDate: "2027-01-31",
  values: READ_VALUES,
  intervalDay: 1,
  kind: "soft",
  actions: [
    {
      percentage: 80,
      emailCount: 2,
      slackWebhookCount: 1,
      msTeamsWebhookCount: 0,
      lastFired: null,
    },
  ],
  ...over,
});
