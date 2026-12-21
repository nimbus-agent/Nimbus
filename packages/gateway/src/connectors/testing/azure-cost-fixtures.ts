// Fixtures for the Azure cost write tests (connectors 0.29.0): the six tool ids, an ARM scope and an
// Advisor recommendation id in the forms Azure issues, recorded read replies in the connector's own
// projections, and the helpers that run a row's before-state reader and its reversibility capture the
// way the runner does.
import { CONNECTOR_WRITE_ROWS } from "../connector-writes/index.ts";
import { REVERSIBILITY_TABLE } from "../connector-writes/reversibility.ts";
import {
  type BeforeStateReader,
  type ConnectorWriteRow,
  pickBeforeReaderArgs,
} from "../connector-writes/types.ts";

export const BUDGET_CREATE = "azure_budget_create";
export const BUDGET_UPDATE = "azure_budget_update";
export const BUDGET_DELETE = "azure_budget_delete";
export const DISMISS = "azure_advisor_recommendation_dismiss";
export const POSTPONE = "azure_advisor_recommendation_postpone";
export const REACTIVATE = "azure_advisor_recommendation_reactivate";

export const BUDGETS = [BUDGET_CREATE, BUDGET_UPDATE, BUDGET_DELETE] as const;
export const ADVISOR = [DISMISS, POSTPONE, REACTIVATE] as const;
export const IDS = [...BUDGETS, ...ADVISOR] as const;

export const SCOPE = "/subscriptions/00000000-1111-2222-3333-444444444444";
export const RECOMMENDATION = `${SCOPE}/resourceGroups/prod/providers/Microsoft.Compute/virtualMachines/vm1/providers/Microsoft.Advisor/recommendations/0b1c2d3e-aaaa-bbbb-cccc-1234567890ab`;

export function rowOf(id: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
  if (r === undefined) throw new Error(`no row ${id}`);
  return r;
}

export function readerOf(id: string): BeforeStateReader {
  const b = rowOf(id).before;
  if (b === undefined) throw new Error(`${id}: no reader`);
  return b;
}

/** What the runner hands the reader: the input cut to its `argKeys`. */
export const picked = (id: string, input: Record<string, unknown>) =>
  pickBeforeReaderArgs(readerOf(id).argKeys, input);

export const readArgs = (id: string, input: Record<string, unknown>) =>
  readerOf(id).args(picked(id, input));

export const shown = (id: string, input: Record<string, unknown>, reply: unknown) =>
  readerOf(id).select(reply, picked(id, input), undefined);

export function capture(id: string, input: Record<string, unknown>, reply: unknown) {
  const entry = REVERSIBILITY_TABLE[id];
  if (entry?.captures === undefined) throw new Error(`${id}: no captures`);
  return entry.captures.pick(reply, picked(id, input), undefined);
}

export function inverse(id: string, input: Record<string, unknown>, reply: unknown) {
  const decl = REVERSIBILITY_TABLE[id]?.decl;
  if (decl?.class !== "reversible") throw new Error(`${id}: not reversible`);
  return decl.invert(input, capture(id, input, reply));
}

/** `azure_budget_get`'s reply: the cost kit's `Budget`. */
export const BUDGET_REPLY = {
  name: "team-monthly",
  type: "Cost",
  period: "Monthly",
  limit: 500,
  unit: "USD",
  currency: "USD",
  actualSpend: 123.45,
  forecastedSpend: 410,
  startDate: "2026-12-01",
  endDate: "2036-12-01",
};

/** `azure_advisor_recommendation_get`'s reply: the cost kit's `Recommendation`. */
export const recommendationReply = (over: Record<string, unknown> = {}) => ({
  id: RECOMMENDATION,
  provider: "azure",
  accountId: "00000000-1111-2222-3333-444444444444",
  service: "Microsoft.Compute/virtualMachines",
  resource: `${SCOPE}/resourceGroups/prod/providers/Microsoft.Compute/virtualMachines/vm1`,
  description: "Right-size or shutdown underutilized virtual machines",
  type: "e10b1381-5f0a-47ff-8c7b-37bd4eaea707",
  category: "Cost",
  saving: { amount: 123.4, period: "month", currency: "USD" },
  resourcesAffected: null,
  createdAt: "2026-12-01T00:00:00Z",
  documentationUrl: null,
  status: "New",
  ...over,
});
