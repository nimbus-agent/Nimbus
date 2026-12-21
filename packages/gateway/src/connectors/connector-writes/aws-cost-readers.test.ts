// The AWS cost writes' before-state readers (connectors 0.28.0): a budget by name, a monitor or a
// subscription picked out of one first page by its ARN, and each tag key's status, now -> new.
import { describe, expect, test } from "bun:test";

import {
  BUDGET_REPLY,
  MONITOR,
  MONITORS_REPLY,
  monitorItem,
  OTHER_MONITOR,
  readArgs,
  SUBSCRIPTION,
  shown,
  subscriptionItem,
  subscriptions,
  TAGS,
  TAGS_REPLY,
} from "../testing/aws-cost-fixtures.ts";
import { AWS_COST_LIST_PAGE } from "./aws-cost-readers.ts";

describe("AWS cost writes: the before-state readers", () => {
  test("a budget is read by its name, and an update shows the limit and period it changes", () => {
    const input = { name: "team-monthly", amount: 750 };
    expect(readArgs("aws_budget_update", input)).toEqual({ name: "team-monthly" });
    expect(readArgs("aws_budget_update", { name: "" })).toBeUndefined();
    expect(shown("aws_budget_update", input, BUDGET_REPLY)).toEqual([
      { label: "Budget", value: "team-monthly" },
      { label: "Type", value: "COST" },
      { label: "Limit", value: "500 USD -> 750" },
      { label: "Period", value: "MONTHLY" },
      { label: "Actual spend", value: "123.45 USD" },
      { label: "Forecast spend", value: "410 USD" },
      { label: "Starts", value: "2026-12-01" },
    ]);
  });

  test("a reply naming another budget is refused, never shown as this one's", () => {
    expect(() =>
      shown("aws_budget_delete", { name: "team-monthly" }, { ...BUDGET_REPLY, name: "other" }),
    ).toThrow(/not the budget the write names/);
  });

  test("a monitor is picked out of one first page by its ARN, with the rename shown", () => {
    const input = { monitorArn: MONITOR, name: "per-service" };
    expect(readArgs("aws_cost_anomaly_monitor_update", input)).toEqual({
      limit: AWS_COST_LIST_PAGE,
    });
    expect(AWS_COST_LIST_PAGE).toBe(100);
    const fields = shown("aws_cost_anomaly_monitor_update", input, MONITORS_REPLY);
    expect(fields[0]).toEqual({ label: "Monitor", value: MONITOR });
    expect(fields).toContainEqual({ label: "Name", value: "services -> per-service" });
    expect(() =>
      shown(
        "aws_cost_anomaly_monitor_delete",
        { monitorArn: MONITOR },
        { items: [monitorItem(OTHER_MONITOR, "other")], nextCursor: "t", skipped: 0 },
      ),
    ).toThrow(/not in the first 100/);
  });

  test("a subscription shows its monitors, subscribers and threshold", () => {
    const fields = shown(
      "aws_cost_anomaly_subscription_delete",
      { subscriptionArn: SUBSCRIPTION },
      subscriptions(subscriptionItem()),
    );
    expect(fields).toContainEqual({ label: "Monitors", value: MONITOR });
    expect(fields).toContainEqual({ label: "Subscribers", value: "a@example.com, b@example.com" });
    expect(fields.find((f) => f.label === "Threshold")?.value).toContain(
      "ANOMALY_TOTAL_IMPACT_ABSOLUTE",
    );
  });

  test("a tag update shows each key's status, now -> new; a key not on the first page is refused", () => {
    const input = { tags: [{ key: "team", status: "Active" }] };
    expect(readArgs(TAGS, input)).toEqual({ limit: AWS_COST_LIST_PAGE });
    expect(readArgs(TAGS, { tags: [] })).toBeUndefined();
    expect(shown(TAGS, input, TAGS_REPLY)).toEqual([
      { label: "Tag team", value: "Inactive -> Active" },
    ]);
    expect(() => shown(TAGS, { tags: [{ key: "nope", status: "Active" }] }, TAGS_REPLY)).toThrow(
      /not in the first 100/,
    );
  });
});
