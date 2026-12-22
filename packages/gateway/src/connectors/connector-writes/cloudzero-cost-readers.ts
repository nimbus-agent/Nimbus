// packages/gateway/src/connectors/connector-writes/cloudzero-cost-readers.ts
// The before-state readers of the CloudZero writes (connectors 0.33.0): a budget through
// `cloudzero_budget_get`, an insight through `cloudzero_insight_get` and a recommendation through
// `cloudzero_recommendation_get`, each ONE GET by the id the write names. The replies are the
// connector's own projections: a budget is the cost kit's `Budget` (its `limit` and `actualSpend`
// this UTC month's) plus CloudZero's `id`, `viewId`, `monthlyLimits` (`{ month, amount }`) and
// `alerts` (`{ percent, enabled }`), and holds no recipients (a view's are counted, and the budget
// reply names only the view's id); an insight is `{ id, title, status, effort, category,
// costImpact, ... }`; a recommendation is the cost kit's recommendation plus `effort`. Every reader
// compares the reply's `id` with the write's, so a reply for another object is refused. Imported BY
// `cloudzero-cost-rows.ts`, so it imports nothing from the row table.
import {
  arrayAt,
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

/** A reader's args: the write's id under `key`, or undefined when it has none. */
function idArgs(key: string): (input: BeforeInput) => Record<string, unknown> | undefined {
  return (input) => {
    const id = nonEmptyString(input[key]);
    return id === undefined ? undefined : { [key]: id };
  };
}

/** `cloudzero_budget_get` input: the write's budget id. */
export const cloudzeroBudgetReadArgs = idArgs("budgetId");
/** `cloudzero_insight_get` input: the write's insight id. */
export const cloudzeroInsightReadArgs = idArgs("insightId");
/** `cloudzero_recommendation_get` input: the write's recommendation id. */
export const cloudzeroRecommendationReadArgs = idArgs("recommendationId");

/** The reply's `id`, which must be the one the write names (another throws). */
function sameId(j: unknown, want: unknown, what: string): string {
  const id = requiredStringAt(j, ["id"]);
  if (id !== want) throw new Error(`before reply: not the ${what} the write names`);
  return id;
}

/** `[key, value]` entries keyed by `keyOf`, read from a list of objects; unreadable ones skipped. */
function entries(list: readonly unknown[] | undefined, keyOf: string, valueKey: string) {
  const out = new Map<string, unknown>();
  for (const e of list ?? []) {
    const key = stringAt(e, [keyOf]);
    if (key !== undefined && typeof e === "object" && e !== null && Object.hasOwn(e, valueKey)) {
      out.set(key, Reflect.get(e, valueKey));
    }
  }
  return out;
}

/** The given entries laid over the stored ones, as the connector's update does, sorted by key. */
function laidOver(
  stored: ReadonlyMap<string, unknown>,
  given: readonly unknown[] | undefined,
  keyOf: string,
  valueKey: string,
): Map<string, unknown> {
  const out = new Map(stored);
  for (const [k, v] of entries(given, keyOf, valueKey)) out.set(k, v);
  return out;
}

/** `2027-01: 1000, 2027-02: 1200`, or `(none)`; an amount the reply lacks reads `(unknown)`. */
export function monthsText(months: ReadonlyMap<string, unknown>): string {
  if (months.size === 0) return "(none)";
  return [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([m, a]) => `${m}: ${typeof a === "number" && Number.isFinite(a) ? a : "(unknown)"}`)
    .join(", ");
}

/** An alert's switch; a reply that does not say reads `(unknown)`. */
function switchText(on: unknown): string {
  if (on === true) return "on";
  return on === false ? "off" : "(unknown)";
}

/** `50% on, 100% off`, or `(none)`. */
export function alertsText(alerts: ReadonlyMap<string, unknown>): string {
  if (alerts.size === 0) return "(none)";
  return [...alerts.entries()]
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([p, on]) => `${p}% ${switchText(on)}`)
    .join(", ");
}

/** `old -> new` when the call gives entries, else the stored text. */
function mapField(
  stored: ReadonlyMap<string, unknown>,
  given: unknown,
  keyOf: string,
  valueKey: string,
  text: (m: ReadonlyMap<string, unknown>) => string,
): string {
  if (!Array.isArray(given)) return text(stored);
  return `${text(stored)} -> ${text(laidOver(stored, given, keyOf, valueKey))}`;
}

/**
 * `cloudzero_budget_get` (before-state) for a budget update or delete: the budget the write names
 * (another id throws), its name and view (with the new ones an update sets), this month's limit,
 * spend and window, its monthly limits and alerts (with the months and percents an update gives
 * laid over them, as the connector lays them), and its cost type and granularity. CloudZero names
 * no currency and gives no forecast, so none is shown.
 */
export function selectCloudzeroBudget(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const id = sameId(j, picked["budgetId"], "budget");
  const record = typeof j === "object" && j !== null ? j : {};
  // The shared fields match the reply's `name` against the write's; a CloudZero budget is named by
  // its id (checked above), and its `name` is a display name the update may change.
  const [budget, ...rest] = selectBudgetFields(
    { ...record, name: id },
    { name: id },
    {
      periodKey: "period",
    },
  );
  const months = entries(arrayAt(j, ["monthlyLimits"]), "month", "amount");
  const alerts = entries(arrayAt(j, ["alerts"]), "percent", "enabled");
  return [
    ...(budget === undefined ? [] : [budget]),
    ...presentFields([
      ["Name", shownHead(changedTo(stringAt(j, ["name"]), picked["name"]))],
      ["View", shownHead(changedTo(stringAt(j, ["viewId"]), picked["viewId"]))],
    ]),
    ...rest,
    {
      label: "Monthly limits",
      value: excerptHead(mapField(months, picked["monthlyLimits"], "month", "amount", monthsText)),
    },
    {
      label: "Alerts",
      value: excerptHead(mapField(alerts, picked["alerts"], "percent", "enabled", alertsText)),
    },
  ];
}

/**
 * `cloudzero_insight_get` (before-state) for a status change: the insight the write names (another
 * id throws), its title, its status with the one the write sets, its effort, category and cost
 * impact. Its description is left out: the title names it.
 */
export function selectCloudzeroInsight(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const id = sameId(j, picked["insightId"], "insight");
  return [
    { label: "Insight", value: excerptHead(stringAt(j, ["title"]) ?? id) },
    ...presentFields([
      ["Status", shownHead(changedTo(stringAt(j, ["status"]), picked["status"]))],
      ["Effort", shownHead(stringAt(j, ["effort"]))],
      ["Category", shownHead(stringAt(j, ["category"]))],
      ["Cost impact", shownHead(stringAt(j, ["costImpact"]))],
    ]),
  ];
}

/**
 * `cloudzero_recommendation_get` (before-state) for a status change: the recommendation the write
 * names (another id throws), its title, its status with the one the write sets, its type, service,
 * resource, effort and saving (the last 30 days' cost impact, in the billing currency CloudZero
 * does not name).
 */
export function selectCloudzeroRecommendation(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const id = sameId(j, picked["recommendationId"], "recommendation");
  return [
    { label: "Recommendation", value: excerptHead(stringAt(j, ["description"]) ?? id) },
    ...presentFields([
      ["Status", shownHead(changedTo(stringAt(j, ["status"]), picked["status"]))],
      ["Type", shownHead(stringAt(j, ["type"]))],
      ["Service", shownHead(stringAt(j, ["service"]))],
      ["Resource", shownHead(stringAt(j, ["resource"]))],
      ["Effort", shownHead(stringAt(j, ["effort"]))],
      ["Saving", shownHead(savingText(j))],
    ]),
  ];
}
