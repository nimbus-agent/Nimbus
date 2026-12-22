// packages/gateway/src/connectors/connector-writes/kubecost-cost-reversibility.ts
// The reversibility of the Kubecost budget writes (connectors 0.32.0, owner rulings 2026-12-22, the
// same as Vantage), used by the ONE table in `reversibility.ts`. A budget update is undone by the
// same tool with the name, workloads (`values`), interval (the read's `period`), reset day
// (`intervalDay`) and spend limit (the read's `limit`) its before reader captured; each captured
// value is JSON, or `none` when the update's schema would not take it back: no name, no workloads
// or too many, an interval other than weekly or monthly, a reset day that is absent or does not fit
// the interval, a limit that is null or not a positive whole number, or a value longer than a
// capture holds. The budget's type and its alert actions are never part of the undo: the update
// cannot change the one and never touches the other. The create has no entry (unknown, like
// `vantage_budget_create`): it has no before reader. The delete is irreversible.
import { beforeReplyJson, stringAt } from "./before-select.ts";
import { type CostReversibilityEntry, keep, NONE, restored, same } from "./cost-captures.ts";
import type { BeforeCaptures } from "./types.ts";

/** The fields `kubecost_budget_update` can set back from what `kubecost_budget_get` reads. */
const RESTORED_KEYS = ["name", "values", "interval", "intervalDay", "spendLimit"] as const;

/** A workload category as the connector's schema takes it (`CATEGORY`). */
const CATEGORY = /^[A-Za-z][A-Za-z0-9_.:/-]{0,252}$/;
/** The connector's `valuesArg` bounds: 1 to 20 categories, each 1 to 50 names of 1 to 253 characters. */
const MAX_CATEGORIES = 20;
const MAX_NAMES = 50;
const MAX_NAME = 253;
/** The connector's `spendLimitArg` bound. */
const MAX_LIMIT = 1e12;

/** Whether `s` holds a C0 control character or DEL (the connector refuses such a name). */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

const own = (j: unknown, key: string): unknown =>
  typeof j === "object" && j !== null && Object.hasOwn(j, key) ? Reflect.get(j, key) : undefined;

/** The read's workloads as the update takes them, or undefined when the schema would refuse them. */
function valuesOf(v: unknown): Record<string, string[]> | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const entries = Object.entries(v);
  if (entries.length < 1 || entries.length > MAX_CATEGORIES) return undefined;
  const out: Record<string, string[]> = {};
  for (const [category, names] of entries) {
    if (!CATEGORY.test(category) || !Array.isArray(names)) return undefined;
    if (names.length < 1 || names.length > MAX_NAMES) return undefined;
    const list: string[] = [];
    for (const n of names) {
      if (typeof n !== "string" || n.length < 1 || n.length > MAX_NAME || hasControlChar(n)) {
        return undefined;
      }
      list.push(n);
    }
    out[category] = list;
  }
  return out;
}

/** The reset day the update would take with `interval`: weekly 0 to 6, monthly 1 to 31. */
function dayOf(v: unknown, interval: string | undefined): number | undefined {
  if (typeof v !== "number" || !Number.isInteger(v)) return undefined;
  if (interval === "weekly") return v >= 0 && v <= 6 ? v : undefined;
  if (interval === "monthly") return v >= 1 && v <= 31 ? v : undefined;
  return undefined;
}

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: [...RESTORED_KEYS],
  pick(reply) {
    const j = beforeReplyJson(reply);
    const name = stringAt(j, ["name"])?.trim();
    const values = valuesOf(own(j, "values"));
    const period = own(j, "period");
    const interval = period === "weekly" || period === "monthly" ? period : undefined;
    const intervalDay = dayOf(own(j, "intervalDay"), interval);
    const limit = own(j, "limit");
    return {
      name: name !== undefined && name.length >= 1 && name.length <= 255 ? keep(name) : NONE,
      values: values === undefined ? NONE : keep(values),
      interval: interval === undefined ? NONE : keep(interval),
      intervalDay: intervalDay === undefined ? NONE : keep(intervalDay),
      spendLimit:
        typeof limit === "number" && Number.isInteger(limit) && limit > 0 && limit <= MAX_LIMIT
          ? keep(limit)
          : NONE,
    };
  },
};

/** A write's value in the form a capture holds, so an unchanged field is seen as unchanged. */
function comparable(key: string, v: unknown): unknown {
  // The connector trims a name before it sends it.
  return key === "name" && typeof v === "string" ? v.trim() : v;
}

/**
 * A budget update's inverse: the old value of each field the call set and changed, and with an old
 * interval also the old reset day (the update takes no interval without one). None when the call
 * changed nothing, or set a field whose old value cannot be written back.
 */
function invertBudget(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const budgetId = input["budgetId"];
  if (typeof budgetId !== "string") return undefined;
  const back: Record<string, unknown> = {};
  for (const key of RESTORED_KEYS) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    if (!same(was, comparable(key, input[key]))) back[key] = was;
  }
  if (back["interval"] !== undefined && back["intervalDay"] === undefined) {
    const day = restored(captured, "intervalDay");
    if (day === undefined) return undefined;
    back["intervalDay"] = day;
  }
  return Object.keys(back).length === 0 ? undefined : { budgetId, ...back };
}

export const KUBECOST_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    kubecost_budget_update: {
      captures: BUDGET_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "kubecost_budget_update",
        fromBefore: [...RESTORED_KEYS],
        invert: invertBudget,
      },
    },
    kubecost_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "a budget made again gets a new id and none of its alert actions, so a deleted budget cannot be made again as it was",
      },
    },
  });
