// packages/gateway/src/connectors/connector-writes/flexera-cost.ts
// The Flexera One writes (connectors 0.36.0): their rows, before-state readers and reversibility.
// Owner rulings 2026-12-23:
// - the three budget rows as CloudZero's: Wave 4 with a typed confirm, on the whole budget id for an
//   update or delete (read first by `flexera_budget_get`, and offered to the model) and on the name
//   for a create, which has no reader and is never offered;
// - the recommendation status as CloudZero's: Wave 3, read first by `flexera_recommendation_get`,
//   offered, and undone by the same tool with the status and snooze date read before. The connector
//   does not return the earlier reason, so an undo does not set it back.

import { ownValueOfAny } from "../../util/json-object.ts";
import {
  arrayAt,
  type BeforePicked,
  excerptHead,
  listAt,
  nonEmptyString,
  presentFields,
  shownHead,
  stringAt,
} from "./before-select.ts";
import { confirmedCostRow } from "./confirmed-cost-row.ts";
import {
  amountFields,
  type BudgetAmount,
  budgetUpdateUndo,
  leftOut,
  numberAt,
  type StoredAmounts,
} from "./cost-amounts.ts";
import { changedTo } from "./cost-budget-fields.ts";
import { budgetIdArgs, budgetReader, replyOf, UNCHANGED } from "./cost-budget-writes.ts";
import { type CostReversibilityEntry, keep, NONE, restored } from "./cost-captures.ts";
import { savingText } from "./cost-saving-text.ts";
import {
  type BeforeStateReader,
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withPreview,
} from "./types.ts";

// ---- Budgets -------------------------------------------------------------------------------------

/** Flexera knows an amount by its month and the segment's values, in the order of the dimensions. */
function amountOf(month: string, values: readonly unknown[], amount: number | undefined) {
  const of = values.map(String).join(", ");
  return {
    key: JSON.stringify([month, ...values]),
    label: of === "" ? month : `${month} (${of})`,
    amount,
  };
}

function givenAmount(entry: unknown): BudgetAmount | undefined {
  const month = stringAt(entry, ["month"]);
  const values = arrayAt(entry, ["dimensionValues"]);
  if (month === undefined || values === undefined) return undefined;
  return amountOf(month, values, numberAt(entry, "amount"));
}

/** Each segment's amounts stand in the order of the budget's `yearMonths`. */
function storedAmounts(reply: unknown): StoredAmounts {
  const months = arrayAt(reply, ["yearMonths"]);
  const segments = arrayAt(reply, ["segments"]);
  if (months === undefined || segments === undefined) {
    return { amounts: [], missing: "an unknown number not in the reply" };
  }
  const amounts = segments.flatMap((segment) => {
    const values = arrayAt(segment, ["dimensionValues"]) ?? [];
    const own = arrayAt(segment, ["budgetAmounts"]) ?? [];
    return months.map((month, i) => {
      const amount = own.length === months.length ? own[i] : undefined;
      return amountOf(String(month), values, typeof amount === "number" ? amount : undefined);
    });
  });
  return { amounts, missing: leftOut(reply, "segmentsLeftOut", "segments not shown") };
}

const BUDGET_READER = budgetReader("flexera_budget_get", {
  about: (j) => {
    const filter = ownValueOfAny(j, "filter");
    return [
      ["Cost compared", stringAt(j, ["metric"])],
      ["Split by", listAt(j, ["dimensions"])],
      [
        "Only the cost of",
        filter === undefined || filter === null ? undefined : JSON.stringify(filter),
      ],
      ["Months", listAt(j, ["yearMonths"])],
    ];
  },
  amounts: (j, picked) => amountFields(storedAmounts(j), picked["amounts"], givenAmount),
});

function hasControlChar(s: string): boolean {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || cp === 0x7f) return true;
  }
  return false;
}

// ---- Recommendations -----------------------------------------------------------------------------

const SNOOZED = "snoozed";
/** The statuses `flexera_recommendation_update` takes; `realized` is Flexera's own to set. */
const SETTABLE: ReadonlySet<string> = new Set(["active", SNOOZED, "rejected"]);

/** The snooze date shown: the stored one while snoozed, and the new one when the call snoozes. */
function snoozeText(j: unknown, picked: BeforePicked): string | undefined {
  const old =
    stringAt(j, ["status"]) === SNOOZED
      ? (stringAt(j, ["snoozedUntil"]) ?? "(no date)")
      : undefined;
  if (picked["status"] !== SNOOZED) return old;
  return `${old ?? "(not snoozed)"} -> ${stringAt(picked, ["snoozedUntil"]) ?? "(no date)"}`;
}

const RECOMMENDATION_READER: BeforeStateReader = {
  tool: "flexera_recommendation_get",
  argKeys: ["recommendationId", "status", "snoozedUntil"],
  args(input) {
    const recommendationId = nonEmptyString(input["recommendationId"]);
    return recommendationId === undefined ? undefined : { recommendationId };
  },
  select(reply, picked) {
    const id = picked["recommendationId"];
    const j = replyOf(reply, id, "recommendation");
    return [
      { label: "Recommendation", value: excerptHead(stringAt(j, ["description"]) ?? String(id)) },
      ...presentFields([
        ["Status", shownHead(changedTo(stringAt(j, ["status"]), picked["status"]))],
        ["Snoozed until", shownHead(snoozeText(j, picked))],
        ["Type", shownHead(stringAt(j, ["type"]))],
        ["Account", shownHead(stringAt(j, ["accountName"]) ?? stringAt(j, ["accountId"]))],
        ["Service", shownHead(stringAt(j, ["service"]))],
        ["Resource", shownHead(stringAt(j, ["resource"]))],
        ["Saving", shownHead(savingText(j))],
      ]),
    ];
  },
};

/** The calendar day a stored snooze date starts with, or undefined when it does not name one. */
function dayOf(date: string): string | undefined {
  const day = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(date)?.[1];
  if (day === undefined) return undefined;
  const time = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day) ? day : undefined;
}

/** The snooze day to set back: `null` for none, `undefined` for a date that names no day. */
function snoozedDay(status: string | undefined, date: unknown): string | null | undefined {
  if (status !== SNOOZED || date === null) return null;
  return dayOf(typeof date === "string" ? date : "");
}

/**
 * The status and snooze date to set back. A date counts only while snoozed (Flexera's tool refuses
 * one with any other status), `null` is snoozed with no date, and one that is there and names no day
 * leaves no undo.
 */
const STATUS_UNDO: CostReversibilityEntry = {
  captures: {
    keys: ["status", "snoozedUntil"],
    pick(reply, picked) {
      const j = replyOf(reply, picked["recommendationId"], "recommendation");
      const status = stringAt(j, ["status"]);
      const date = ownValueOfAny(j, "snoozedUntil") ?? null;
      const until = snoozedDay(status, date);
      return {
        status: status !== undefined && SETTABLE.has(status) ? keep(status) : NONE,
        snoozedUntil: keep(until),
      };
    },
  },
  decl: {
    class: "reversible",
    inverse: "flexera_recommendation_update",
    fromBefore: ["status", "snoozedUntil"],
    invert(input, captured) {
      const recommendationId = input["recommendationId"];
      const status = restored(captured, "status");
      const until = restored(captured, "snoozedUntil");
      if (typeof recommendationId !== "string" || typeof status !== "string") return undefined;
      if (until === undefined) return undefined;
      // Only the reason changed: the earlier one is not known, so there is nothing to set back.
      if (status === input["status"] && until === (input["snoozedUntil"] ?? null)) return undefined;
      return { recommendationId, status, ...(until === null ? {} : { snoozedUntil: until }) };
    },
  },
};

// ---- The rows ------------------------------------------------------------------------------------

export const FLEXERA_COST_ROWS: readonly ConnectorWriteRow[] = [
  confirmedCostRow(
    "flexera_budget_create",
    "flexera.budget.create",
    {
      target: "{name}",
      summary: "Create Flexera One budget {name}",
      fields: [
        textField("metric", "Cost compared", "(not set: cost_amortized_unblended_adj)"),
        textField("filters", "Only the cost of", "(not set: all of it)"),
        textField("dimensions", "Split by", "(not set: not split)"),
        textField("yearMonths", "Months"),
        textField(
          "segments",
          "Amounts (one per month, whole units of the organization's currency)",
        ),
      ],
    },
    "create budget {name}",
  ),
  confirmedCostRow(
    "flexera_budget_update",
    "flexera.budget.update",
    {
      target: "{budgetId}",
      summary: "Change Flexera One budget {budgetId}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField(
          "amounts",
          "Monthly amounts to set",
          "(not set: unchanged; if given, each replaces the stored one or is added, and every other stays)",
        ),
      ],
    },
    "update budget {budgetId}",
    { ...BUDGET_READER, args: budgetIdArgs, argKeys: ["budgetId", "name", "amounts"] },
  ),
  confirmedCostRow(
    "flexera_budget_delete",
    "flexera.budget.delete",
    {
      target: "{budgetId}",
      summary: "Delete Flexera One budget {budgetId}: Flexera cannot restore it",
      fields: [],
    },
    "delete budget {budgetId}",
    { ...BUDGET_READER, args: budgetIdArgs, argKeys: ["budgetId"] },
  ),
  withBefore(
    withPreview(row("flexera_recommendation_update", "flexera.recommendation.update", "mesh", 3), {
      target: "{recommendationId}",
      summary:
        "Set a Flexera One recommendation to {status}: the organization's status, seen by everyone in Flexera",
      fields: [
        textField("snoozedUntil", "Snoozed until", "(not set)"),
        textField(
          "reason",
          "Reason (replaces the earlier one, which cannot be shown or set back)",
          "(not set)",
        ),
      ],
    }),
    RECOMMENDATION_READER,
  ),
];

export const FLEXERA_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    flexera_budget_update: budgetUpdateUndo({
      toolId: "flexera_budget_update",
      listKey: "amounts",
      flags: [],
      nameOk: (name) => name.length >= 1 && name.length <= 70 && !hasControlChar(name),
      minAmount: 0,
      stored: storedAmounts,
      read: givenAmount,
    }),
    flexera_budget_delete: {
      decl: {
        class: "irreversible",
        reason: "Flexera cannot restore a deleted budget, and one made again gets a new id",
      },
    },
    flexera_recommendation_update: STATUS_UNDO,
  });
