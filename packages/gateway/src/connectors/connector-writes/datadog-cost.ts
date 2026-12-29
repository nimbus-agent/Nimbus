// packages/gateway/src/connectors/connector-writes/datadog-cost.ts
// The Datadog Cloud Cost budget writes (connectors 0.36.0): their rows, before-state reader and
// reversibility. Owner ruling 2026-12-23, as CloudZero's: Wave 4 with a typed confirm, on the whole
// budget id for an update or delete (read first by `datadog_budget_get`, and offered to the model)
// and on the name for a create, which has no reader and is never offered (`model-offerable.ts`).
// An update is undone by the same tool; Datadog cannot restore a deleted budget.
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { ownValueOfAny } from "../../util/json-object.ts";
import { arrayAt, stringAt } from "./before-select.ts";
import { confirmedCostRow } from "./confirmed-cost-row.ts";
import {
  amountFields,
  type BudgetAmount,
  budgetUpdateUndo,
  leftOut,
  numberAt,
  type StoredAmounts,
} from "./cost-amounts.ts";
import { budgetIdArgs, budgetReader, UNCHANGED } from "./cost-budget-writes.ts";
import type { CostReversibilityEntry } from "./cost-captures.ts";
import { type ConnectorWriteRow, textField } from "./types.ts";

/** The tags of an entry in one order, or undefined when they are not text. None is the same as `{}`. */
function tagPairs(entry: unknown): readonly (readonly [string, string])[] | undefined {
  const tags = ownValueOfAny(entry, "tags") === undefined ? {} : ownValueOfAny(entry, "tags");
  if (typeof tags !== "object" || tags === null || Array.isArray(tags)) return undefined;
  const pairs: [string, string][] = [];
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value !== "string") return undefined;
    pairs.push([key, value]);
  }
  return pairs.sort(([a], [b]) => codeUnitCompare(a, b));
}

/** An entry, stored or given: Datadog knows one by its month and its tags. */
function datadogAmount(entry: unknown): BudgetAmount | undefined {
  const month = stringAt(entry, ["month"]);
  const tags = tagPairs(entry);
  if (month === undefined || tags === undefined) return undefined;
  const of = tags.map(([key, value]) => `${key}: ${value}`).join(", ");
  return {
    key: JSON.stringify([month, tags]),
    label: of === "" ? month : `${month} (${of})`,
    amount: numberAt(entry, "amount"),
  };
}

function storedAmounts(reply: unknown): StoredAmounts {
  const entries = arrayAt(reply, ["entries"]);
  const amounts = (entries ?? []).map(datadogAmount);
  const read = amounts.filter((a) => a !== undefined);
  const unreadable = amounts.length - read.length;
  const missing = [
    leftOut(reply, "entriesSkipped", "with no month that could be read"),
    unreadable === 0 ? undefined : `${String(unreadable)} whose tags could not be read`,
  ].filter((text) => text !== undefined);
  if (entries === undefined) return { amounts: [], missing: "an unknown number not in the reply" };
  return { amounts: read, missing: missing.length === 0 ? undefined : missing.join(" and ") };
}

const READER = budgetReader("datadog_budget_get", {
  about: (j) => [
    ["Cost covered", stringAt(j, ["metricsQuery"])],
    ["Spend not read", stringAt(j, ["costError"])],
  ],
  amounts: (j, picked) => amountFields(storedAmounts(j), picked["entries"], datadogAmount),
});

export const DATADOG_COST_ROWS: readonly ConnectorWriteRow[] = [
  confirmedCostRow(
    "datadog_budget_create",
    "datadog.budget.create",
    {
      target: "{name}",
      summary: "Create Datadog Cloud Cost budget {name} on {metric}",
      fields: [
        textField("filters", "Only the cost of", "(not set: all of it)"),
        textField("groupBy", "Split by", "(not set: not split)"),
        textField("entries", "Monthly amounts (whole units of the billing currency)"),
      ],
    },
    "create budget {name}",
  ),
  confirmedCostRow(
    "datadog_budget_update",
    "datadog.budget.update",
    {
      target: "{budgetId}",
      summary: "Change Datadog Cloud Cost budget {budgetId}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField(
          "entries",
          "Monthly amounts to set",
          "(not set: unchanged; if given, each replaces the stored one or is added, and every other stays)",
        ),
      ],
    },
    "update budget {budgetId}",
    { ...READER, args: budgetIdArgs, argKeys: ["budgetId", "name", "entries"] },
  ),
  confirmedCostRow(
    "datadog_budget_delete",
    "datadog.budget.delete",
    {
      target: "{budgetId}",
      summary:
        "Delete Datadog Cloud Cost budget {budgetId}, and any custom forecast on it: Datadog cannot restore them",
      fields: [],
    },
    "delete budget {budgetId}",
    { ...READER, args: budgetIdArgs, argKeys: ["budgetId"] },
  ),
];

export const DATADOG_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    datadog_budget_update: budgetUpdateUndo({
      toolId: "datadog_budget_update",
      listKey: "entries",
      flags: [],
      nameOk: (name) => name.length >= 1 && name.length <= 255,
      minAmount: 1,
      stored: storedAmounts,
      read: datadogAmount,
    }),
    datadog_budget_delete: {
      decl: {
        class: "irreversible",
        reason:
          "Datadog cannot restore a deleted budget or its custom forecast, and one made again gets a new id",
      },
    },
  });
