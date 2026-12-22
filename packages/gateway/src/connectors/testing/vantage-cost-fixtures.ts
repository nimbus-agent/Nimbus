// Fixtures for the Vantage budget write tests (connectors 0.31.0): the three tool ids, budget tokens
// in the form Vantage issues, a recorded `vantage_budget_get` reply in the connector's own
// projection, and the helpers that run a row's before-state reader and its reversibility capture
// the way the runner does.
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const BUDGET_CREATE = "vantage_budget_create";
export const BUDGET_UPDATE = "vantage_budget_update";
export const BUDGET_DELETE = "vantage_budget_delete";
export const IDS = [BUDGET_CREATE, BUDGET_UPDATE, BUDGET_DELETE] as const;

export const BUDGET = "bdgt_4f2c8e1a9b3d4e7f";
/** Two budgets whose tokens share a tail: only the whole token tells them apart. */
export const OTHER_BUDGET = "bdgt_7a1d0c3e9b3d4e7f";
export const WORKSPACE = "wrkspc_1a2b3c4d";
export const COST_REPORT = "rprt_5e6f7a8b";

/** Two periods as `vantage_budget_get` reads them: the second open-ended. */
export const READ_PERIODS = [
  { startDate: "2027-01-01", endDate: "2027-01-31", amount: 500 },
  { startDate: "2027-02-01", endDate: null, amount: 600 },
];

/** `vantage_budget_get`'s reply: the cost kit's `Budget` plus Vantage's token, links and periods. */
export const budgetReply = (over: Record<string, unknown> = {}) => ({
  token: BUDGET,
  name: "team monthly",
  type: "cost",
  unit: null,
  period: "1 month",
  limit: 500,
  currency: null,
  actualSpend: 212.5,
  forecastedSpend: null,
  startDate: "2027-01-01",
  endDate: "2027-01-31",
  costReportToken: COST_REPORT,
  workspaceToken: WORKSPACE,
  periods: READ_PERIODS,
  cadence: { startsAt: "2027-01-01", intervalCount: 1, intervalUnit: "month" },
  ...over,
});
