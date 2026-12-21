// packages/gateway/src/connectors/connector-writes/azure-cost-reversibility.ts
// The reversibility of the Azure cost writes (connectors 0.29.0, owner rulings 2026-12-21), used by the
// ONE table in `reversibility.ts`. A budget update is undone by the same tool with the values its
// before reader captured; each captured value is JSON, or `none` when it cannot be restored through
// the tool. The budget create has no entry (unknown, like `gcal_event_create`): it has no before
// reader. The delete is irreversible: the alerts are not in the read, so the budget cannot be made
// again as it was.
//
// Advisor: a postponement or dismissal is a suppression, and `azure_advisor_recommendation_reactivate`
// deletes EVERY suppression of the recommendation. So a dismiss or postpone is undone by a reactivate
// only when the recommendation had none before (status `New`); on an already suppressed one it would
// remove the earlier suppression too. A reactivate is undone by a dismiss only when the recommendation
// was `Dismissed`: a postponement's length is not in the read, so it cannot be put back.
import { beforeReplyJson, stringAt } from "./before-select.ts";
import type { BeforeCaptures, ReversibilityDecl } from "./types.ts";

type ReversibilityEntry = { readonly decl: ReversibilityDecl; readonly captures?: BeforeCaptures };

/** A value that cannot be restored through the tool. */
const NONE = "none";

/** `v` as a capture: its JSON, or `none` when absent. */
function keep(v: unknown): string {
  return v === undefined ? NONE : JSON.stringify(v);
}

/** A captured value back as JSON, or `undefined` for `none`, an absent key or bad JSON. */
function restored(captured: Readonly<Record<string, string>>, key: string): unknown {
  const v = captured[key];
  if (v === undefined || v === NONE) return undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return undefined;
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---- Budgets -------------------------------------------------------------------------------------

/** The periods `azure_budget_update` accepts; any other (`BillingMonth`, ...) cannot be set back. */
const TIME_GRAINS: ReadonlySet<string> = new Set(["Monthly", "Quarterly", "Annually"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const RESTORED_KEYS = ["amount", "timeGrain", "endDate"] as const;

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: RESTORED_KEYS,
  pick(reply) {
    const j = beforeReplyJson(reply);
    const limit = (j as { limit?: unknown } | null)?.limit;
    const period = stringAt(j, ["period"]);
    const end = stringAt(j, ["endDate"]);
    return {
      amount: typeof limit === "number" && limit > 0 && limit <= 1e12 ? keep(limit) : NONE,
      timeGrain: period !== undefined && TIME_GRAINS.has(period) ? keep(period) : NONE,
      endDate: end !== undefined && DAY.test(end) ? keep(end) : NONE,
    };
  },
};

/**
 * A budget update's inverse: the old value of each field the call set and changed. None when the call
 * replaced the alerts (they are not in the read), changed nothing, or set a field whose old value
 * cannot be written back.
 */
function invertBudget(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const scope = input["scope"];
  const name = input["name"];
  if (typeof scope !== "string" || typeof name !== "string") return undefined;
  if (input["alerts"] !== undefined) return undefined;
  const back: Record<string, unknown> = {};
  for (const key of RESTORED_KEYS) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    if (!same(was, input[key])) back[key] = was;
  }
  return Object.keys(back).length === 0 ? undefined : { scope, name, ...back };
}

// ---- Advisor suppressions ------------------------------------------------------------------------

const STATUS_CAPTURES: BeforeCaptures = {
  keys: ["status"],
  pick(reply) {
    return { status: keep(stringAt(beforeReplyJson(reply), ["status"])) };
  },
};

/** The inverse `{ id }` when the recommendation's status before the write was `wasStatus`. */
function invertWhenWas(
  wasStatus: string,
): (
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
) => Record<string, unknown> | undefined {
  return (input, captured) =>
    typeof input["id"] === "string" && restored(captured, "status") === wasStatus
      ? { id: input["id"] }
      : undefined;
}

const suppress = (): ReversibilityEntry => ({
  captures: STATUS_CAPTURES,
  decl: {
    class: "reversible",
    inverse: "azure_advisor_recommendation_reactivate",
    fromBefore: ["status"],
    invert: invertWhenWas("New"),
  },
});

export const AZURE_COST_REVERSIBILITY: Readonly<Record<string, ReversibilityEntry>> = Object.freeze(
  {
    azure_budget_update: {
      captures: BUDGET_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "azure_budget_update",
        fromBefore: RESTORED_KEYS,
        invert: invertBudget,
      },
    },
    azure_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "a deleted budget takes its alerts and their history with it, and the alerts are not in what Nimbus reads, so it cannot be made again as it was",
      },
    },
    azure_advisor_recommendation_dismiss: suppress(),
    azure_advisor_recommendation_postpone: suppress(),
    azure_advisor_recommendation_reactivate: {
      captures: STATUS_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "azure_advisor_recommendation_dismiss",
        fromBefore: ["status"],
        invert: invertWhenWas("Dismissed"),
      },
    },
  },
);
