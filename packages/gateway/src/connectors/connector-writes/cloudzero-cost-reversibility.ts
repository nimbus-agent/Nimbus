// packages/gateway/src/connectors/connector-writes/cloudzero-cost-reversibility.ts
// The reversibility of the CloudZero writes (connectors 0.33.0, owner rulings 2026-12-22), used by
// the ONE table in `reversibility.ts`.
//
// Budgets, as Vantage and Kubecost: an update is undone by the same tool with the values its before
// reader captured, each JSON or `none` when the update's schema would not take it back. The update
// lays the months and alert percents it is given over the stored ones and never removes one, so its
// inverse sets back the OLD value of each month and percent the call gave, and there is none when
// the call added a month or percent the budget did not have (nothing can remove it), when an old
// amount is not a whole number from 1 to 1e12 (the update takes only those), or when the old values
// overflow a capture. The create has no entry (unknown, like `kubecost_budget_create`): it has no
// before reader. The delete is irreversible.
//
// Status (owner ruling 2026-12-22, as the Azure Advisor and GCP recommendation rows are read first):
// an insight or recommendation status change is undone by the same tool with the status the reader
// saw, when that status is one the tool takes. A recommendation's `reason` is CloudZero's activity
// log, which keeps every entry, so the inverse sends none.
import { arrayAt, beforeReplyJson, stringAt } from "./before-select.ts";
import { type CostReversibilityEntry, keep, NONE, restored, same } from "./cost-captures.ts";
import type { BeforeCaptures } from "./types.ts";

// ---- Budgets -------------------------------------------------------------------------------------

/** The fields `cloudzero_budget_update` can set back from what `cloudzero_budget_get` reads. */
const RESTORED_KEYS = ["name", "viewId", "monthlyLimits", "alerts"] as const;

/** The connector's `idArg` (`client.ts` `ID`), and its refusal of `.` and `..`. */
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** The connector's `monthlyLimitsArg` amount bound: a whole number from 1 to 1e12. */
const MAX_AMOUNT = 1e12;

const own = (j: unknown, key: string): unknown =>
  typeof j === "object" && j !== null && Object.hasOwn(j, key) ? Reflect.get(j, key) : undefined;

/** The keys `keyOf` of the list the write gives, as strings; undefined when it gives none. */
function givenKeys(given: unknown, keyOf: string): string[] | undefined {
  if (!Array.isArray(given)) return undefined;
  const keys: string[] = [];
  for (const e of given) {
    const k = stringAt(e, [keyOf]);
    if (k !== undefined) keys.push(k);
  }
  return keys;
}

/** The stored `{ month, amount }` of each month the write gives, or undefined when one cannot be set back. */
function oldMonths(
  reply: unknown,
  given: unknown,
): { month: string; amount: number }[] | undefined {
  const months = givenKeys(given, "month");
  if (months === undefined) return undefined;
  const stored = arrayAt(reply, ["monthlyLimits"]) ?? [];
  const out: { month: string; amount: number }[] = [];
  for (const month of months) {
    const hit = stored.find((e) => stringAt(e, ["month"]) === month);
    const amount = own(hit, "amount");
    if (
      typeof amount !== "number" ||
      !Number.isInteger(amount) ||
      amount < 1 ||
      amount > MAX_AMOUNT
    )
      return undefined;
    out.push({ month, amount });
  }
  return out;
}

/** The stored `{ percent, enabled }` of each percent the write gives, or undefined when one is new. */
function oldAlerts(
  reply: unknown,
  given: unknown,
): { percent: number; enabled: boolean }[] | undefined {
  const percents = givenKeys(given, "percent");
  if (percents === undefined) return undefined;
  const stored = arrayAt(reply, ["alerts"]) ?? [];
  const out: { percent: number; enabled: boolean }[] = [];
  for (const p of percents) {
    const hit = stored.find((e) => stringAt(e, ["percent"]) === p);
    const enabled = own(hit, "enabled");
    if (typeof enabled !== "boolean") return undefined;
    out.push({ percent: Number(p), enabled });
  }
  return out;
}

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: [...RESTORED_KEYS],
  pick(reply, picked) {
    const j = beforeReplyJson(reply);
    const name = stringAt(j, ["name"])?.trim();
    const viewId = stringAt(j, ["viewId"]);
    const months = oldMonths(j, picked["monthlyLimits"]);
    const alerts = oldAlerts(j, picked["alerts"]);
    return {
      name: name !== undefined && name.length >= 1 && name.length <= 255 ? keep(name) : NONE,
      viewId:
        viewId !== undefined && ID.test(viewId) && viewId !== "." && viewId !== ".."
          ? keep(viewId)
          : NONE,
      monthlyLimits: months === undefined ? NONE : keep(months),
      alerts: alerts === undefined ? NONE : keep(alerts),
    };
  },
};

/** The entries of `was` whose value the call changed (compared on `keyOf`/`valueKey`). */
function changedEntries(was: unknown, given: unknown, keyOf: string, valueKey: string): unknown[] {
  if (!Array.isArray(was) || !Array.isArray(given)) return [];
  return was.filter((w) => {
    const g = given.find((x) => stringAt(x, [keyOf]) === stringAt(w, [keyOf]));
    return !same(own(g, valueKey), own(w, valueKey));
  });
}

/**
 * A budget update's inverse: the old name and view when the call changed them, and the old value of
 * each month and percent it changed. None when the call changed nothing, or set a field whose old
 * value cannot be written back.
 */
function invertBudget(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const budgetId = input["budgetId"];
  if (typeof budgetId !== "string") return undefined;
  const back: Record<string, unknown> = {};
  for (const key of ["name", "viewId"] as const) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    // The connector trims a name before it sends it.
    const v = input[key];
    if (!same(was, key === "name" && typeof v === "string" ? v.trim() : v)) back[key] = was;
  }
  for (const [key, keyOf, valueKey] of [
    ["monthlyLimits", "month", "amount"],
    ["alerts", "percent", "enabled"],
  ] as const) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    const changed = changedEntries(was, input[key], keyOf, valueKey);
    if (changed.length > 0) back[key] = changed;
  }
  return Object.keys(back).length === 0 ? undefined : { budgetId, ...back };
}

// ---- Status --------------------------------------------------------------------------------------

/** The statuses `cloudzero_insight_update` takes (`insight.ts` `INSIGHT_STATUSES`). */
const INSIGHT_STATUSES: ReadonlySet<string> = new Set([
  "new",
  "in_progress",
  "on_hold",
  "addressed",
  "ignored",
]);
/** The statuses `cloudzero_recommendation_update` takes (`recommendation.ts` `RECOMMENDATION_STATUSES`). */
const RECOMMENDATION_STATUSES: ReadonlySet<string> = new Set([
  "not_started",
  "in_progress",
  "addressed",
  "ignored",
]);

/** The status the reader saw, kept only when the tool can set it again. */
function statusCaptures(statuses: ReadonlySet<string>): BeforeCaptures {
  return {
    keys: ["status"],
    pick(reply) {
      const status = stringAt(beforeReplyJson(reply), ["status"]);
      return { status: status !== undefined && statuses.has(status) ? keep(status) : NONE };
    },
  };
}

/** A status entry: the same tool, with the id under `idKey` and the status read before. */
function statusEntry(
  toolId: string,
  idKey: string,
  statuses: ReadonlySet<string>,
): CostReversibilityEntry {
  return {
    captures: statusCaptures(statuses),
    decl: {
      class: "reversible",
      inverse: toolId,
      fromBefore: ["status"],
      invert(input, captured) {
        const id = input[idKey];
        const was = restored(captured, "status");
        if (typeof id !== "string" || typeof was !== "string" || was === input["status"]) {
          return undefined;
        }
        return { [idKey]: id, status: was };
      },
    },
  };
}

export const CLOUDZERO_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    cloudzero_budget_update: {
      captures: BUDGET_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "cloudzero_budget_update",
        fromBefore: [...RESTORED_KEYS],
        invert: invertBudget,
      },
    },
    cloudzero_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "CloudZero cannot restore a deleted budget, and one made again gets a new id, so a deleted budget cannot be made again as it was",
      },
    },
    cloudzero_insight_update: statusEntry(
      "cloudzero_insight_update",
      "insightId",
      INSIGHT_STATUSES,
    ),
    cloudzero_recommendation_update: statusEntry(
      "cloudzero_recommendation_update",
      "recommendationId",
      RECOMMENDATION_STATUSES,
    ),
  });
