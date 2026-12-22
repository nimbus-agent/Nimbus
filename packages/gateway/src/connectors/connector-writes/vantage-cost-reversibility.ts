// packages/gateway/src/connectors/connector-writes/vantage-cost-reversibility.ts
// The reversibility of the Vantage budget writes (connectors 0.31.0, owner rulings 2026-12-22), used
// by the ONE table in `reversibility.ts`. A budget update is undone by the same tool with the name,
// cost report and periods its before reader captured; each captured value is JSON, or `none` when
// it cannot be restored through the tool: a budget with no cost report (the update cannot clear
// one), a period with no amount, or a period list longer than a capture holds. A read's open period
// end is `null`, and 0.31.0's update takes a null end back as open, so it is passed through as read.
// The budget create has no entry (unknown, like `gcp_budget_create`): it has no before reader. The
// delete is irreversible.
import { arrayAt, beforeReplyJson, stringAt } from "./before-select.ts";
import { type CostReversibilityEntry, keep, NONE, restored, same } from "./cost-captures.ts";
import type { BeforeCaptures } from "./types.ts";

/** The fields `vantage_budget_update` can set back from what `vantage_budget_get` reads. */
const RESTORED_KEYS = ["name", "costReportToken", "periods"] as const;

/** A Vantage token as the connector's schema takes it (`tokenArg`). */
const TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
/** A `YYYY-MM-DD` day, as the connector's period schema takes it. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The most periods one write may carry (the connector's `MAX_PERIODS`). */
const MAX_PERIODS = 60;

type Period = { startDate: string; endDate: string | null; amount: number };

/** One period as the update takes it back, or undefined when it cannot be written as read. */
function periodOf(p: unknown): Period | undefined {
  const startDate = stringAt(p, ["startDate"]);
  const rawEnd = typeof p === "object" && p !== null ? (p as { endDate?: unknown }).endDate : null;
  const amount = typeof p === "object" && p !== null ? (p as { amount?: unknown }).amount : null;
  if (startDate === undefined || !DAY.test(startDate)) return undefined;
  if (
    rawEnd !== null &&
    rawEnd !== undefined &&
    (typeof rawEnd !== "string" || !DAY.test(rawEnd))
  ) {
    return undefined;
  }
  if (typeof amount !== "number" || !(amount > 0) || amount > 1e12) return undefined;
  return { startDate, endDate: typeof rawEnd === "string" ? rawEnd : null, amount };
}

/** The read's period list as the update takes it, or undefined when any entry cannot be. */
function periodsOf(list: readonly unknown[] | undefined): Period[] | undefined {
  if (list === undefined || list.length === 0 || list.length > MAX_PERIODS) return undefined;
  const out: Period[] = [];
  for (const p of list) {
    const period = periodOf(p);
    if (period === undefined) return undefined;
    out.push(period);
  }
  return out;
}

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: [...RESTORED_KEYS],
  pick(reply) {
    const j = beforeReplyJson(reply);
    const name = stringAt(j, ["name"])?.trim();
    const costReportToken = stringAt(j, ["costReportToken"]);
    const periods = periodsOf(arrayAt(j, ["periods"]));
    return {
      name: name !== undefined && name.length >= 1 && name.length <= 255 ? keep(name) : NONE,
      costReportToken:
        costReportToken !== undefined && TOKEN.test(costReportToken) ? keep(costReportToken) : NONE,
      periods: periods === undefined ? NONE : keep(periods),
    };
  },
};

/** A write's value in the form a capture holds, so an unchanged field is seen as unchanged. */
function comparable(key: string, v: unknown): unknown {
  // The connector trims a name before it sends it.
  if (key === "name" && typeof v === "string") return v.trim();
  if (key !== "periods" || !Array.isArray(v)) return v;
  return v.map((p: unknown) =>
    typeof p === "object" && p !== null
      ? {
          startDate: (p as { startDate?: unknown }).startDate,
          endDate: (p as { endDate?: unknown }).endDate ?? null,
          amount: (p as { amount?: unknown }).amount,
        }
      : p,
  );
}

/**
 * A budget update's inverse: the old value of each field the call set and changed. None when the
 * call changed nothing, or set a field whose old value cannot be written back.
 */
function invertBudget(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const budgetToken = input["budgetToken"];
  if (typeof budgetToken !== "string") return undefined;
  const back: Record<string, unknown> = {};
  for (const key of RESTORED_KEYS) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return undefined;
    if (!same(was, comparable(key, input[key]))) back[key] = was;
  }
  return Object.keys(back).length === 0 ? undefined : { budgetToken, ...back };
}

export const VANTAGE_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    vantage_budget_update: {
      captures: BUDGET_CAPTURES,
      decl: {
        class: "reversible",
        inverse: "vantage_budget_update",
        fromBefore: [...RESTORED_KEYS],
        invert: invertBudget,
      },
    },
    vantage_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "a budget made again gets a new token and starts with no performance history, so a deleted budget cannot be made again as it was",
      },
    },
  });
