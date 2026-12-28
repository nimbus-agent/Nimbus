// packages/gateway/src/connectors/connector-writes/cloudhealth-cost.ts
// The CloudHealth writes (connectors 0.36.0): their rows, before-state readers and reversibility.
// Owner rulings 2026-12-23:
// - the three budget rows as CloudZero's: Wave 4 with a typed confirm, on the whole budget CRN for an
//   update or delete (read first by `cloudhealth_budget_get`, and offered to the model) and on the
//   name for a create, which has no reader and is never offered;
// - the anomaly feedback Wave 3, read first by `cloudhealth_cost_anomaly_get`, irreversible and never
//   offered: the answer is the owner's judgement and CloudHealth documents no way to take it back.
import {
  arrayAt,
  boolAt,
  excerptHead,
  nonEmptyString,
  presentFields,
  shownHead,
  stringAt,
  yesNo,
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
import type { CostReversibilityEntry } from "./cost-captures.ts";
import {
  type BeforeStateReader,
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withPreview,
} from "./types.ts";

/** An entry, stored or given: CloudHealth knows one by its month and perspective group. */
function cloudhealthAmount(entry: unknown): BudgetAmount | undefined {
  const month = stringAt(entry, ["month"]);
  if (month === undefined) return undefined;
  const perspective = stringAt(entry, ["perspectiveId"]);
  const group = stringAt(entry, ["perspectiveGroupId"]);
  return {
    // A budget that is not split has null ids in a reply and none in a call: the same entry.
    key: JSON.stringify([month, perspective ?? null, group ?? null]),
    label: group === undefined ? month : `${month} (group ${group})`,
    amount: numberAt(entry, "amount"),
  };
}

function storedAmounts(reply: unknown): StoredAmounts {
  const entries = arrayAt(reply, ["entries"]);
  if (entries === undefined) return { amounts: [], missing: "an unknown number not in the reply" };
  return {
    amounts: entries.map(cloudhealthAmount).filter((a) => a !== undefined),
    missing: leftOut(reply, "entriesSkipped", "with no month that could be read"),
  };
}

const flag = (j: unknown, picked: Readonly<Record<string, unknown>>, key: string) =>
  changedTo(yesNo(boolAt(j, [key])), yesNo(boolAt(picked, [key])));

const BUDGET_READER = budgetReader("cloudhealth_budget_get", {
  about: (j, picked) => [
    ["Cloud", stringAt(j, ["cloud"])],
    ["Active", yesNo(boolAt(j, ["isActive"]))],
    ["Amortized cost", flag(j, picked, "useAmortization")],
    ["Unspent amounts roll over", flag(j, picked, "useRollover")],
  ],
  amounts: (j, picked) => amountFields(storedAmounts(j), picked["entries"], cloudhealthAmount),
});

/** `NO (2027-01-05), YES`, or `(none)`: what was answered before, without who. */
function feedbackText(reply: unknown): string {
  const answers = arrayAt(reply, ["feedback"]);
  if (answers === undefined) return "(unknown)";
  if (answers.length === 0) return "(none)";
  return answers
    .map((a) => {
      const at = stringAt(a, ["createdAt"]);
      const when = at === undefined ? "" : ` (${at})`;
      return `${stringAt(a, ["feedback"]) ?? "(unknown)"}${when}`;
    })
    .join(", ");
}

const ANOMALY_READER: BeforeStateReader = {
  tool: "cloudhealth_cost_anomaly_get",
  argKeys: ["anomalyId"],
  args(input) {
    const anomalyId = nonEmptyString(input["anomalyId"]);
    return anomalyId === undefined ? undefined : { anomalyId };
  },
  select(reply, picked) {
    const j = replyOf(reply, picked["anomalyId"], "cost anomaly");
    const where = (arrayAt(j, ["dimensions"]) ?? [])
      .map((d) => `${stringAt(d, ["name"]) ?? "?"}: ${stringAt(d, ["value"]) ?? "?"}`)
      .join(", ");
    return [
      ...presentFields([
        ["Account", shownHead(stringAt(j, ["accountName"]) ?? stringAt(j, ["accountId"]))],
        ["Cloud", shownHead(stringAt(j, ["cloud"]))],
        ["Found in", where === "" ? undefined : excerptHead(where)],
        ["Starts", shownHead(stringAt(j, ["startDate"]))],
        ["Ends", shownHead(stringAt(j, ["endDate"]))],
        ["Status", shownHead(stringAt(j, ["status"]))],
        ["Cost", shownHead(stringAt(j, ["cost"]))],
        ["Cost due to the anomaly", shownHead(stringAt(j, ["costImpact"]))],
      ]),
      { label: "Feedback so far", value: excerptHead(feedbackText(j)) },
    ];
  },
};

export const CLOUDHEALTH_COST_ROWS: readonly ConnectorWriteRow[] = [
  confirmedCostRow(
    "cloudhealth_budget_create",
    "cloudhealth.budget.create",
    {
      target: "{name}",
      summary: "Create CloudHealth budget {name} for {cloud}, the 12 months from {fiscalStart}",
      fields: [
        textField(
          "entries",
          "Monthly amounts (whole units of the currency CloudHealth reports in)",
        ),
        textField("useAmortization", "Amortized cost", "(not set: no)"),
        textField("useRollover", "Unspent amounts roll over", "(not set: no)"),
      ],
    },
    "create budget {name}",
  ),
  confirmedCostRow(
    "cloudhealth_budget_update",
    "cloudhealth.budget.update",
    {
      target: "{budgetId}",
      summary: "Change CloudHealth budget {budgetId}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField("useAmortization", "Amortized cost", UNCHANGED),
        textField("useRollover", "Unspent amounts roll over", UNCHANGED),
        textField(
          "entries",
          "Monthly amounts to set",
          "(not set: unchanged; if given, each replaces the stored one or is added, and every other stays)",
        ),
      ],
    },
    "update budget {budgetId}",
    {
      ...BUDGET_READER,
      args: budgetIdArgs,
      argKeys: ["budgetId", "name", "useAmortization", "useRollover", "entries"],
    },
  ),
  confirmedCostRow(
    "cloudhealth_budget_delete",
    "cloudhealth.budget.delete",
    {
      target: "{budgetId}",
      summary: "Delete CloudHealth budget {budgetId}: CloudHealth cannot restore it",
      fields: [],
    },
    "delete budget {budgetId}",
    { ...BUDGET_READER, args: budgetIdArgs, argKeys: ["budgetId"] },
  ),
  withBefore(
    withPreview(
      row("cloudhealth_cost_anomaly_feedback_update", "cloudhealth.anomaly.update", "mesh", 3),
      {
        target: "{anomalyId}",
        summary: "Give feedback on a CloudHealth cost anomaly: it cannot be taken back",
        fields: [
          textField(
            "feedback",
            'Answer (in CloudHealth\'s words YES is "the anomaly was expected", NO "this was an unexpected anomaly", EXPECTED "no, this was an expected anomaly")',
          ),
        ],
      },
    ),
    ANOMALY_READER,
  ),
];

export const CLOUDHEALTH_COST_REVERSIBILITY: Readonly<Record<string, CostReversibilityEntry>> =
  Object.freeze({
    cloudhealth_budget_update: budgetUpdateUndo({
      toolId: "cloudhealth_budget_update",
      listKey: "entries",
      flags: ["useAmortization", "useRollover"],
      nameOk: (name) => name.length >= 1 && name.length <= 255,
      minAmount: 1,
      stored: storedAmounts,
      read: cloudhealthAmount,
    }),
    cloudhealth_budget_delete: {
      decl: {
        class: "irreversible",
        reason: "CloudHealth cannot restore a deleted budget, and one made again gets a new id",
      },
    },
    cloudhealth_cost_anomaly_feedback_update: {
      decl: {
        class: "irreversible",
        reason: "CloudHealth documents no way to take feedback on a cost anomaly back",
      },
    },
  });
