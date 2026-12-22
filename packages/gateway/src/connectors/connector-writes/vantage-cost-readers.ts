// packages/gateway/src/connectors/connector-writes/vantage-cost-readers.ts
// The before-state reader of the Vantage budget writes (connectors 0.31.0): a budget through
// `vantage_budget_get`, by its token (`bdgt_…`). The reply is the connector's own projection: the
// cost kit's `Budget` (its `name` being the budget's display name, and `limit`, `startDate` and
// `endDate` describing the CURRENT period) plus Vantage's `token`, `costReportToken`,
// `workspaceToken`, every `periods` entry `{ startDate, endDate | null, amount | null }` and the
// `cadence`. The read is one GET by token, so it cannot miss its target. Imported BY
// `vantage-cost-rows.ts`, so it imports nothing from the row table.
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

/** `vantage_budget_get` input: the write's budget token. */
export function vantageBudgetReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const budgetToken = nonEmptyString(input["budgetToken"]);
  return budgetToken === undefined ? undefined : { budgetToken };
}

/**
 * A period list as one line, `<start> to <end>: <amount>` joined by `; `, an open end (null or
 * absent) read as `open` and a missing amount as `(none)`; `(none)` for an empty list. Undefined
 * when the value is not a list (the field is then left out or shown unchanged).
 */
export function periodsText(periods: readonly unknown[] | undefined): string | undefined {
  if (periods === undefined) return undefined;
  if (periods.length === 0) return "(none)";
  return periods
    .map((p) => {
      const start = stringAt(p, ["startDate"]) ?? "(unknown)";
      const end = stringAt(p, ["endDate"]) ?? "open";
      return `${start} to ${end}: ${stringAt(p, ["amount"]) ?? "(none)"}`;
    })
    .join("; ");
}

/**
 * `vantage_budget_get` (before-state) for a budget update or delete: the budget the write names
 * (another token throws), its name, cost report and periods (with the new values an update sets;
 * new periods replace the whole list), its workspace, and the shared budget fields: type, the
 * current period's limit, the cadence (`period`), the actual spend and the current period's dates.
 * Vantage budgets carry no currency or forecast, so neither is shown.
 */
export function selectVantageBudget(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const token = requiredStringAt(j, ["token"]);
  const record = typeof j === "object" && j !== null ? j : {};
  // The shared fields match the reply's `name` against the write's; a Vantage budget is named by
  // its token, and its `name` is a display name the update may change. The update cannot change
  // the cadence, so `cadence` is never a picked key and the period is shown as it is.
  const [budget, ...rest] = selectBudgetFields(
    { ...record, name: token },
    { name: picked["budgetToken"] },
    { periodKey: "cadence" },
  );
  const newPeriods = picked["periods"];
  return [
    ...(budget === undefined ? [] : [budget]),
    ...presentFields([
      ["Name", shownHead(changedTo(stringAt(j, ["name"]), picked["name"]))],
      ["Workspace", shownHead(stringAt(j, ["workspaceToken"]))],
      [
        "Cost report",
        shownHead(
          changedTo(stringAt(j, ["costReportToken"]) ?? "(none)", picked["costReportToken"]),
        ),
      ],
    ]),
    ...rest,
    ...presentFields([
      [
        "Periods",
        shownHead(
          changedTo(
            periodsText(arrayAt(j, ["periods"])),
            Array.isArray(newPeriods) ? periodsText(newPeriods) : undefined,
          ),
        ),
      ],
    ]),
  ];
}
