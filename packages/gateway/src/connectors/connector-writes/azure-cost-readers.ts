// packages/gateway/src/connectors/connector-writes/azure-cost-readers.ts
// The before-state readers of the Azure cost writes (connectors 0.29.0): a budget through
// `azure_budget_get` (named by scope AND name, since a name is only unique within its scope) and an
// Advisor recommendation through `azure_advisor_recommendation_get` (by its ARM id). The replies are
// the connector's own projections (the cost kit's `Budget` and `Recommendation`). Both reads are one
// ARM GET by id, so unlike the AWS list reads they cannot miss their target or cost money. Imported
// BY `azure-cost-rows.ts`, so it imports nothing from the row table.
import {
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  excerptHead,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "./before-select.ts";
import type { BeforeStateField } from "./types.ts";

/** `azure_budget_get` input: the write's scope and budget name, both required. */
export function azureBudgetReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const scope = nonEmptyString(input["scope"]);
  const name = nonEmptyString(input["name"]);
  return scope === undefined || name === undefined ? undefined : { scope, name };
}

/** `azure_advisor_recommendation_get` input: the write's recommendation id. */
export function azureRecommendationReadArgs(
  input: BeforeInput,
): Record<string, unknown> | undefined {
  const id = nonEmptyString(input["id"]);
  return id === undefined ? undefined : { id };
}

/** `now -> next` when the call sets a new value, else the current value. */
function change(now: string | undefined, next: unknown): string | undefined {
  if (next === undefined || next === null) return now;
  return `${now ?? "(unknown)"} -> ${String(next)}`;
}

/**
 * `azure_budget_get` (before-state) for a budget update or delete: the budget the write names (another
 * name throws), where it lives, its limit, period and end date (with the new values an update sets),
 * spend and start. The reply carries no alerts, so none are shown.
 */
export function selectAzureBudget(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = requiredStringAt(j, ["name"]);
  if (name !== picked["name"]) throw new Error("before reply: not the budget the write names");
  const unit = stringAt(j, ["unit"]) ?? "";
  const limit = stringAt(j, ["limit"]);
  const spend = (key: string) => {
    const v = stringAt(j, [key]);
    return v === undefined ? undefined : `${v} ${unit}`.trim();
  };
  return [
    { label: "Budget", value: excerptHead(name) },
    ...presentFields([
      ["Scope", shownHead(stringAt(picked, ["scope"]))],
      ["Type", shownHead(stringAt(j, ["type"]))],
      [
        "Limit",
        shownHead(
          change(limit === undefined ? undefined : `${limit} ${unit}`.trim(), picked["amount"]),
        ),
      ],
      ["Period", shownHead(change(stringAt(j, ["period"]), picked["timeGrain"]))],
      ["Actual spend", shownHead(spend("actualSpend"))],
      ["Forecast spend", shownHead(spend("forecastedSpend"))],
      ["Starts", shownHead(stringAt(j, ["startDate"]))],
      ["Ends", shownHead(change(stringAt(j, ["endDate"]), picked["endDate"]))],
    ]),
  ];
}

/**
 * `azure_advisor_recommendation_get` (before-state) for a dismiss, postpone or reactivate: the
 * recommendation the write names (another id throws; ARM ids are case-insensitive), what it says, its
 * status now and its saving.
 */
export function selectAzureRecommendation(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const id = requiredStringAt(j, ["id"]);
  const want = picked["id"];
  if (typeof want !== "string" || id.toLowerCase() !== want.toLowerCase()) {
    throw new Error("before reply: not the recommendation the write names");
  }
  const amount = stringAt(j, ["saving", "amount"]);
  const currency = stringAt(j, ["saving", "currency"]);
  const period = stringAt(j, ["saving", "period"]);
  const saving =
    amount === undefined
      ? undefined
      : [amount, currency, period === undefined ? undefined : `per ${period}`]
          .filter((x) => x !== undefined)
          .join(" ");
  return [
    { label: "Recommendation", value: excerptHead(stringAt(j, ["description"]) ?? id) },
    ...presentFields([
      ["Status", shownHead(stringAt(j, ["status"]))],
      ["Service", shownHead(stringAt(j, ["service"]))],
      ["Resource", shownHead(stringAt(j, ["resource"]))],
      ["Saving", shownHead(saving)],
    ]),
  ];
}
