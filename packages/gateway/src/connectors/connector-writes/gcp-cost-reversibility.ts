// packages/gateway/src/connectors/connector-writes/gcp-cost-reversibility.ts
// The reversibility of the GCP cost writes (connectors 0.30.0, owner rulings 2026-12-21), used by the
// ONE table in `reversibility.ts`. A budget update is undone by the same tool with the display name
// and amount its before reader captured; each captured value is JSON, or `none` when it cannot be
// restored through the tool. The read carries no thresholds or notification channels, so an update
// that set either has no inverse, and neither has one that moved a last-period budget to a fixed
// amount (its limit reads as none). The budget create has no entry (unknown, like
// `gcal_event_create`): it has no before reader. The delete and the four marks are irreversible.
import { beforeReplyJson, stringAt } from "./before-select.ts";
import { type CostReversibilityEntry, keep, NONE, restored, same } from "./cost-captures.ts";
import type { BeforeCaptures } from "./types.ts";

/** The fields `gcp_budget_update` can set back from what `gcp_budget_get` reads. */
const RESTORED_KEYS = ["displayName", "amount"] as const;
/** The update's fields the read does not carry: setting one leaves nothing to restore it with. */
const UNREAD_KEYS = ["thresholds", "notificationChannels"] as const;

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: [...RESTORED_KEYS, "currency"],
  pick(reply) {
    const j = beforeReplyJson(reply);
    const limit = (j as { limit?: unknown } | null)?.limit;
    const displayName = stringAt(j, ["displayName"]);
    return {
      displayName:
        displayName !== undefined && displayName.length >= 1 && displayName.length <= 60
          ? keep(displayName)
          : NONE,
      amount: typeof limit === "number" && limit > 0 && limit <= 1e12 ? keep(limit) : NONE,
      currency: keep(stringAt(j, ["currency"])),
    };
  },
};

/**
 * A budget update's inverse: the old value of each field the call set and changed, in the budget's
 * own currency. None when the call set thresholds or notification channels (they are not in the
 * read), named a currency other than the budget's, changed nothing, or set a field whose old value
 * cannot be written back.
 */
function invertBudget(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const budget = input["budget"];
  if (typeof budget !== "string") return undefined;
  if (UNREAD_KEYS.some((key) => input[key] !== undefined)) return undefined;
  if (input["currency"] !== undefined && !same(input["currency"], restored(captured, "currency"))) {
    return undefined;
  }
  const back: Record<string, unknown> = {};
  for (const key of RESTORED_KEYS) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    if (!same(was, input[key])) back[key] = was;
  }
  return Object.keys(back).length === 0 ? undefined : { budget, ...back };
}

const MARK_IRREVERSIBLE: CostReversibilityEntry = {
  decl: {
    class: "irreversible",
    reason:
      "Recommender moves a recommendation back to ACTIVE only by markActive, which no Nimbus tool calls",
  },
};

export const GCP_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    gcp_budget_update: {
      captures: BUDGET_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "gcp_budget_update",
        fromBefore: [...RESTORED_KEYS],
        invert: invertBudget,
      },
    },
    gcp_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "a deleted budget takes its thresholds and notification channels with it, and they are not in what Nimbus reads, so it cannot be made again as it was",
      },
    },
    gcp_recommendation_mark_claimed: MARK_IRREVERSIBLE,
    gcp_recommendation_mark_succeeded: MARK_IRREVERSIBLE,
    gcp_recommendation_mark_failed: MARK_IRREVERSIBLE,
    gcp_recommendation_mark_dismissed: MARK_IRREVERSIBLE,
  });
