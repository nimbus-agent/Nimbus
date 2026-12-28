// packages/gateway/src/connectors/connector-writes/cost-saving-text.ts
// How a recommendation's saving reads in a before-state, shared by the Azure (connectors 0.29.0) and
// GCP (0.30.0) recommendation readers: both connectors project it to the cost kit's
// `{amount, currency, period}`. Imports nothing from the row table.
import { stringAt } from "./before-select.ts";

/** `123.4 USD per month`, leaving out what the reply lacks; `undefined` when it has no amount. */
export function savingText(recommendation: unknown): string | undefined {
  const amount = stringAt(recommendation, ["saving", "amount"]);
  if (amount === undefined) return undefined;
  const currency = stringAt(recommendation, ["saving", "currency"]);
  const period = stringAt(recommendation, ["saving", "period"]);
  return [amount, currency, period === undefined ? undefined : `per ${period}`]
    .filter((x) => x !== undefined)
    .join(" ");
}
