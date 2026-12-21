// packages/gateway/src/connectors/connector-writes/gcp-cost-readers.ts
// The before-state readers of the GCP cost writes (connectors 0.30.0): a budget through
// `gcp_budget_get` and a Recommender recommendation through `gcp_recommendation_get`, each by its
// full resource name. The replies are the connector's own projections (the cost kit's `Budget` plus
// `displayName`, and its `Recommendation`, whose `status` is Recommender's state). Both reads are one
// GET by name, so they cannot miss their target or cost money. Imported BY `gcp-cost-rows.ts`, so it
// imports nothing from the row table.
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
import { changedTo, selectBudgetFields } from "./cost-budget-fields.ts";
import { savingText } from "./cost-saving-text.ts";
import type { BeforeStateField } from "./types.ts";

/** `gcp_budget_get` input: the write's budget name (`billingAccounts/<account>/budgets/<id>`). */
export function gcpBudgetReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const budget = nonEmptyString(input["budget"]);
  return budget === undefined ? undefined : { budget };
}

/** `gcp_recommendation_get` input: the write's recommendation name. */
export function gcpRecommendationReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const recommendation = nonEmptyString(input["recommendation"]);
  return recommendation === undefined ? undefined : { recommendation };
}

/**
 * `gcp_budget_get` (before-state) for a budget update or delete: the budget the write names (another
 * name throws), its display name, limit and period (with the new name and amount an update sets) and
 * a custom period's dates. The API reports no spend, and the read carries no thresholds or
 * notification channels, so none are shown.
 */
export function selectGcpBudget(reply: unknown, picked: BeforePicked): readonly BeforeStateField[] {
  // The shared fields match the reply's `name` against the write's; a GCP write names it `budget`.
  // `period` is no input of the update, so the period is shown as it is.
  const [budget, ...rest] = selectBudgetFields(
    reply,
    { ...picked, name: picked["budget"] },
    { periodKey: "period" },
  );
  const displayName = shownHead(
    changedTo(stringAt(beforeReplyJson(reply), ["displayName"]), picked["displayName"]),
  );
  return [
    ...(budget === undefined ? [] : [budget]),
    ...presentFields([["Display name", displayName]]),
    ...rest,
  ];
}

/**
 * The part of a recommendation name from `/locations/` on. Recommender names a project by its NUMBER
 * in what it returns, while the write may name it by id, so the two are matched on the rest.
 */
function afterProject(name: string): string | undefined {
  const at = name.indexOf("/locations/");
  return at < 0 ? undefined : name.slice(at);
}

/**
 * `gcp_recommendation_get` (before-state) for a mark: the recommendation the write names (another one
 * throws), what it says, its state now (with the state the mark sets) and its saving.
 */
export function selectGcpRecommendation(
  newState: string,
): (reply: unknown, picked: BeforePicked) => readonly BeforeStateField[] {
  return (reply, picked) => {
    const j = beforeReplyJson(reply);
    const id = requiredStringAt(j, ["id"]);
    const want = picked["recommendation"];
    const tail = afterProject(id);
    if (typeof want !== "string" || tail === undefined || tail !== afterProject(want)) {
      throw new Error("before reply: not the recommendation the write names");
    }
    return [
      { label: "Recommendation", value: excerptHead(stringAt(j, ["description"]) ?? id) },
      ...presentFields([
        ["State", shownHead(changedTo(stringAt(j, ["status"]), newState))],
        ["Recommender", shownHead(stringAt(j, ["service"]))],
        ["Resource", shownHead(stringAt(j, ["resource"]))],
        ["Saving", shownHead(savingText(j))],
      ]),
    ];
  };
}
