// packages/gateway/src/connectors/connector-writes/cost-budget-fields.ts
// What a cost budget's before-state shows, shared by the AWS (connectors 0.28.0) and Azure (0.29.0)
// budget readers: both connectors project a budget to the same `{name, type, period, limit, unit,
// actualSpend, forecastedSpend, startDate, endDate}` shape. Imports nothing from the row table.
import {
  type BeforePicked,
  beforeReplyJson,
  excerptHead,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "./before-select.ts";
import type { BeforeStateField } from "./types.ts";

/** `now -> next` when the call sets a new value, else the current value. */
export function changedTo(now: string | undefined, next: unknown): string | undefined {
  if (next === undefined || next === null) return now;
  const shown = typeof next === "string" ? next : JSON.stringify(next);
  return `${now ?? "(unknown)"} -> ${shown}`;
}

export interface BudgetFieldOptions {
  /** The write's input key that sets a new period (`timeUnit` on AWS, `timeGrain` on Azure). */
  readonly periodKey: string;
  /** The write's input key that sets a new end date, when the write can set one. */
  readonly endKey?: string;
  /** Where the budget lives, already cut for display; absent when the cloud has no scope. */
  readonly scope?: string | undefined;
  /**
   * Whether the cloud's budget names ignore letter case: Azure resource names do, and Azure may
   * return a name in another case than the call gave; AWS budget names do not.
   */
  readonly caseInsensitiveName?: boolean;
}

/**
 * The budget the write names (another name throws), where it lives when the cloud has scopes, its
 * limit, period and end date (with the new values an update sets), spend and start.
 */
export function selectBudgetFields(
  reply: unknown,
  picked: BeforePicked,
  opts: BudgetFieldOptions,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = requiredStringAt(j, ["name"]);
  const wanted = picked["name"];
  const same =
    opts.caseInsensitiveName === true && typeof wanted === "string"
      ? name.toLowerCase() === wanted.toLowerCase()
      : name === wanted;
  if (!same) throw new Error("before reply: not the budget the write names");
  const unit = stringAt(j, ["unit"]) ?? "";
  const limit = stringAt(j, ["limit"]);
  const spend = (key: string) => {
    const v = stringAt(j, [key]);
    return v === undefined ? undefined : `${v} ${unit}`.trim();
  };
  const newEnd = opts.endKey === undefined ? undefined : picked[opts.endKey];
  return [
    { label: "Budget", value: excerptHead(name) },
    ...presentFields([
      ["Scope", opts.scope],
      ["Type", shownHead(stringAt(j, ["type"]))],
      [
        "Limit",
        shownHead(
          changedTo(limit === undefined ? undefined : `${limit} ${unit}`.trim(), picked["amount"]),
        ),
      ],
      ["Period", shownHead(changedTo(stringAt(j, ["period"]), picked[opts.periodKey]))],
      ["Actual spend", shownHead(spend("actualSpend"))],
      ["Forecast spend", shownHead(spend("forecastedSpend"))],
      ["Starts", shownHead(stringAt(j, ["startDate"]))],
      ["Ends", shownHead(changedTo(stringAt(j, ["endDate"]), newEnd))],
    ]),
  ];
}
