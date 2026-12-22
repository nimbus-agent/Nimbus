// packages/gateway/src/connectors/connector-writes/kubecost-cost-readers.ts
// The before-state reader of the Kubecost budget writes (connectors 0.32.0): a budget through
// `kubecost_budget_get`, by its id. The reply is the connector's own projection: the cost kit's
// `Budget` (its `name` being the budget's display name, `period` the interval, `limit` the spend
// limit, and `startDate` and `endDate` the CURRENT window) plus Kubecost's `id`, `values` (the
// workload categories it covers), `intervalDay`, `kind` and `actions`, each action's recipients
// COUNTED, never listed. The connector reads the whole budget list and returns the one entry with
// that id, so the read cannot return another budget. Imported BY `kubecost-cost-rows.ts`, so it
// imports nothing from the row table.
import {
  arrayAt,
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "./before-select.ts";
import { changedTo, selectBudgetFields } from "./cost-budget-fields.ts";
import type { BeforeStateField } from "./types.ts";

/** `kubecost_budget_get` input: the write's budget id. */
export function kubecostBudgetReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const budgetId = nonEmptyString(input["budgetId"]);
  return budgetId === undefined ? undefined : { budgetId };
}

/**
 * The workloads a budget covers as one line, `<category>: <name>, <name>` joined by `; `;
 * `(none)` for an empty record. Undefined when the value is not an object (the field is then left
 * out or shown unchanged); an entry that is not a list of strings is skipped.
 */
export function valuesText(values: unknown): string | undefined {
  if (typeof values !== "object" || values === null || Array.isArray(values)) return undefined;
  const parts: string[] = [];
  for (const [category, names] of Object.entries(values)) {
    if (!Array.isArray(names)) continue;
    const shown = names.filter((n): n is string => typeof n === "string");
    parts.push(`${category}: ${shown.join(", ")}`);
  }
  return parts.length === 0 ? "(none)" : parts.join("; ");
}

/** A count with its noun, `1 email` or `2 emails`. */
function counted(n: string | undefined, noun: string): string {
  const k = n ?? "?";
  return `${k} ${noun}${k === "1" ? "" : "s"}`;
}

/**
 * A budget's alert actions as one line, `at <percentage>%: <n> emails, <n> Slack webhooks, <n>
 * Teams webhooks` joined by `; `; `(none)` for an empty list. Undefined when the value is not a
 * list. The connector only ever returns counts, so no recipient can reach the prompt.
 */
export function actionsText(actions: readonly unknown[] | undefined): string | undefined {
  if (actions === undefined) return undefined;
  if (actions.length === 0) return "(none)";
  return actions
    .map((a) => {
      const at = stringAt(a, ["percentage"]);
      const threshold = at === undefined ? "(unknown)" : `${at}%`;
      const recipients = [
        counted(stringAt(a, ["emailCount"]), "email"),
        counted(stringAt(a, ["slackWebhookCount"]), "Slack webhook"),
        counted(stringAt(a, ["msTeamsWebhookCount"]), "Teams webhook"),
      ].join(", ");
      return `at ${threshold}: ${recipients}`;
    })
    .join("; ");
}

/**
 * `kubecost_budget_get` (before-state) for a budget update or delete: the budget the write names
 * (another id throws), its name, the workloads it covers and its reset day (with the new values an
 * update sets), its kind and alert actions, and the shared budget fields: type, spend limit, the
 * interval (`period`), the actual spend and the current window's dates. Kubecost reports no unit,
 * currency or forecast, so none is shown.
 */
export function selectKubecostBudget(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const id = requiredStringAt(j, ["id"]);
  const record = typeof j === "object" && j !== null ? j : {};
  // The shared fields match the reply's `name` against the write's; a Kubecost budget is named by
  // its id, and its `name` is a display name the update may change. Its spend limit is the shared
  // `limit` and its interval the shared `period`.
  const [budget, ...rest] = selectBudgetFields(
    { ...record, name: id },
    { name: picked["budgetId"], amount: picked["spendLimit"], interval: picked["interval"] },
    { periodKey: "interval" },
  );
  const newValues = picked["values"];
  return [
    ...(budget === undefined ? [] : [budget]),
    ...presentFields([
      ["Name", shownHead(changedTo(stringAt(j, ["name"]), picked["name"]))],
      [
        "Covers",
        shownHead(
          changedTo(
            valuesText(Object.hasOwn(record, "values") ? Reflect.get(record, "values") : undefined),
            newValues === undefined ? undefined : valuesText(newValues),
          ),
        ),
      ],
    ]),
    ...rest,
    ...presentFields([
      [
        "Reset day",
        shownHead(changedTo(stringAt(j, ["intervalDay"]) ?? "(none)", picked["intervalDay"])),
      ],
      ["Kind", shownHead(stringAt(j, ["kind"]))],
      ["Alert actions", shownHead(actionsText(arrayAt(j, ["actions"])))],
    ]),
  ];
}
