// packages/gateway/src/connectors/connector-writes/aws-cost-readers.ts
// The before-state readers of the AWS cost writes (connectors 0.28.0): a budget through
// `aws_budget_get`, an anomaly monitor or subscription through its list read, and cost-allocation tag
// keys through `aws_cost_allocation_tag_list`. The replies are the connector's own projections
// (`{name, type, period, limit, ...}` for a budget; `{items, nextCursor, skipped}` for a list). A list
// read has no ARN or key filter, so the target is picked out of its FIRST page of 100: one not on it
// throws, and the write is refused rather than shown another's state. The list reads are Cost
// Explorer requests, which AWS bills (USD 0.01 each). Imported BY `aws-cost-rows.ts`, so it imports
// nothing from the row table.
import {
  arrayAt,
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  excerptHead,
  listAt,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "./before-select.ts";
import type { BeforeStateField, BeforeStateGuard } from "./types.ts";

/** The most records a list read returns (the connector's `limit` maximum): the first page only. */
export const AWS_COST_LIST_PAGE = 100;

/** `aws_budget_get` input: the write's budget name. */
export function awsBudgetReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const name = nonEmptyString(input["name"]);
  return name === undefined ? undefined : { name };
}

/** A list read's input for a write naming its target by `key`: one first page, the key checked. */
export function awsCostListReadArgs(
  key: string,
): (input: BeforeInput) => Record<string, unknown> | undefined {
  return (input) =>
    nonEmptyString(input[key]) === undefined ? undefined : { limit: AWS_COST_LIST_PAGE };
}

/** `aws_cost_allocation_tag_list` input for a tag update: one first page, when the call names keys. */
export function awsTagListReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const tags = input["tags"];
  return Array.isArray(tags) && tags.length > 0 ? { limit: AWS_COST_LIST_PAGE } : undefined;
}

/** `now -> next` when the call sets a new value, else the current value. */
function change(now: string | undefined, next: unknown): string | undefined {
  if (next === undefined || next === null) return now;
  return `${now ?? "(unknown)"} -> ${String(next)}`;
}

/** The record of a list reply whose `arn` is `want`; throws when it is not on the page. */
export function itemWithArn(reply: unknown, want: unknown, what: string): unknown {
  const items = arrayAt(beforeReplyJson(reply), ["items"]);
  if (items === undefined) throw new Error("before reply: no items");
  const found = items.find((e) => typeof want === "string" && stringAt(e, ["arn"]) === want);
  if (found === undefined) {
    throw new Error(`before reply: the ${what} is not in the first ${String(AWS_COST_LIST_PAGE)}`);
  }
  return found;
}

/**
 * `aws_budget_get` (before-state) for a budget update or delete: the budget the write names (another
 * name throws), its limit and period (with the new values an update sets), spend and dates.
 */
export function selectAwsBudget(reply: unknown, picked: BeforePicked): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const name = requiredStringAt(j, ["name"]);
  if (name !== picked["name"]) throw new Error("before reply: not the budget the write names");
  const unit = stringAt(j, ["unit"]) ?? "";
  const limit = stringAt(j, ["limit"]);
  const spend = (key: string) => {
    const v = stringAt(j, [key]);
    return v === undefined ? undefined : `${v} ${unit}`.trim();
  };
  return [
    { label: "Budget", value: excerptHead(name) },
    ...presentFields([
      ["Type", shownHead(stringAt(j, ["type"]))],
      [
        "Limit",
        shownHead(
          change(limit === undefined ? undefined : `${limit} ${unit}`.trim(), picked["amount"]),
        ),
      ],
      ["Period", shownHead(change(stringAt(j, ["period"]), picked["timeUnit"]))],
      ["Actual spend", shownHead(spend("actualSpend"))],
      ["Forecast spend", shownHead(spend("forecastedSpend"))],
      ["Starts", shownHead(stringAt(j, ["startDate"]))],
      ["Ends", shownHead(stringAt(j, ["endDate"]))],
    ]),
  ];
}

/** `aws_cost_anomaly_monitor_list` (before-state) for a rename or delete: the monitor the ARN names. */
export function selectAwsAnomalyMonitor(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const m = itemWithArn(reply, picked["monitorArn"], "monitor");
  return [
    { label: "Monitor", value: excerptHead(requiredStringAt(m, ["arn"])) },
    ...presentFields([
      ["Name", shownHead(change(stringAt(m, ["name"]), picked["name"]))],
      ["Type", shownHead(stringAt(m, ["type"]))],
      ["Dimension", shownHead(stringAt(m, ["dimension"]))],
      ["Created", shownHead(stringAt(m, ["createdAt"]))],
      ["Last evaluated", shownHead(stringAt(m, ["lastEvaluatedAt"]))],
    ]),
  ];
}

/** `aws_cost_anomaly_subscription_list` (before-state) for an update or delete: the subscription the ARN names. */
export function selectAwsAnomalySubscription(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const s = itemWithArn(reply, picked["subscriptionArn"], "subscription");
  const threshold = (s as { thresholdExpression?: unknown }).thresholdExpression;
  return [
    { label: "Subscription", value: excerptHead(requiredStringAt(s, ["arn"])) },
    ...presentFields([
      ["Name", shownHead(change(stringAt(s, ["name"]), picked["name"]))],
      ["Frequency", shownHead(change(stringAt(s, ["frequency"]), picked["frequency"]))],
      ["Monitors", shownHead(listAt(s, ["monitorArns"]))],
      ["Subscribers", shownHead(listAt(s, ["subscribers"], "address"))],
      [
        "Threshold",
        shownHead(
          threshold === null || threshold === undefined ? undefined : JSON.stringify(threshold),
        ),
      ],
    ]),
  ];
}

/** The `{key, status}` pairs of a tag update's input; malformed entries are left out. */
export function tagChanges(tags: unknown): { key: string; status: string }[] {
  if (!Array.isArray(tags)) return [];
  return tags.flatMap((t) => {
    const key = stringAt(t, ["key"]);
    const status = stringAt(t, ["status"]);
    return key === undefined || status === undefined ? [] : [{ key, status }];
  });
}

/** The current status of each key a tag update names; throws when a key is not on the first page. */
export function currentTagStatuses(reply: unknown, tags: unknown): Map<string, string> {
  const items = arrayAt(beforeReplyJson(reply), ["items"]);
  if (items === undefined) throw new Error("before reply: no items");
  const out = new Map<string, string>();
  for (const { key } of tagChanges(tags)) {
    const item = items.find((e) => stringAt(e, ["key"]) === key);
    const status = item === undefined ? undefined : stringAt(item, ["status"]);
    if (status === undefined) {
      throw new Error(
        `before reply: a tag key is not in the first ${String(AWS_COST_LIST_PAGE)} cost-allocation tags`,
      );
    }
    out.set(key, status);
  }
  return out;
}

/** `aws_cost_allocation_tag_list` (before-state) for a tag update: each key's status, now -> new. */
export function selectAwsTagStatuses(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const now = currentTagStatuses(reply, picked["tags"]);
  return tagChanges(picked["tags"]).map(({ key, status }) => ({
    label: excerptHead(`Tag ${key}`, 80),
    // `currentTagStatuses` threw for any key it has no status for, so each key has one here.
    value: excerptHead(`${String(now.get(key))} -> ${status}`),
  }));
}

/**
 * The tag update's guard. A Wave 3 row is still prompted when its reader fails (the prompt shows the
 * state as unavailable), so a key not on the first page would be approved blind. The guard refuses
 * it before the prompt instead, as it refuses a reply it cannot read.
 */
export const AWS_TAG_GUARD: BeforeStateGuard = {
  reason: `a cost-allocation tag key is not in the first ${String(AWS_COST_LIST_PAGE)} the account lists, so its current status cannot be shown`,
  appliesTo: () => true,
  allows(reply, picked) {
    try {
      currentTagStatuses(reply, picked["tags"]);
      return true;
    } catch {
      return false;
    }
  },
};
