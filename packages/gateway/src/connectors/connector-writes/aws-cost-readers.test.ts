// The AWS cost writes' before-state readers (connectors 0.28.0): a budget by name, a monitor or a
// subscription picked out of one first page by its ARN, and each tag key's status, now -> new.
import { describe, expect, test } from "bun:test";

import {
  BUDGET_REPLY,
  MONITOR,
  MONITORS_REPLY,
  monitorItem,
  OTHER_MONITOR,
  picked,
  readArgs,
  readerOf,
  SUBSCRIPTION,
  shown,
  subscriptionItem,
  subscriptions,
  TAGS,
  TAGS_REPLY,
} from "../testing/aws-cost-fixtures.ts";
import {
  AWS_COST_LIST_PAGE,
  currentTagStatuses,
  itemWithArn,
  tagChanges,
} from "./aws-cost-readers.ts";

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

  test("a reply naming the budget in another letter case is refused: AWS budget names keep case", () => {
    expect(() =>
      shown(
        "aws_budget_delete",
        { name: "team-monthly" },
        { ...BUDGET_REPLY, name: "Team-Monthly" },
      ),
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

  test("a list write without its ARN, or a tag update whose tags are not a list, reads nothing", () => {
    expect(readArgs("aws_cost_anomaly_monitor_delete", {})).toBeUndefined();
    expect(
      readArgs("aws_cost_anomaly_subscription_update", { subscriptionArn: "" }),
    ).toBeUndefined();
    expect(readArgs(TAGS, { tags: "team" })).toBeUndefined();
  });

  test("a budget with no limit, unit or spend shows only what it has; a new limit over no limit reads (unknown)", () => {
    const bare = { name: "team-monthly", type: "USAGE", period: "MONTHLY" };
    expect(shown("aws_budget_update", { name: "team-monthly", amount: 750 }, bare)).toEqual([
      { label: "Budget", value: "team-monthly" },
      { label: "Type", value: "USAGE" },
      { label: "Limit", value: "(unknown) -> 750" },
      { label: "Period", value: "MONTHLY" },
    ]);
    // A usage budget's unit is not a currency, and a missing unit leaves the bare amount.
    expect(
      shown("aws_budget_delete", { name: "team-monthly" }, { ...bare, limit: 40, actualSpend: 3 }),
    ).toContainEqual({ label: "Limit", value: "40" });
  });

  test("a reply that is not a list, or an ARN that is not text, is refused", () => {
    expect(() => itemWithArn({ nothing: true }, MONITOR, "monitor")).toThrow(/no items/);
    expect(() => itemWithArn(MONITORS_REPLY, undefined, "monitor")).toThrow(/not in the first 100/);
    expect(() =>
      currentTagStatuses({ nothing: true }, [{ key: "team", status: "Active" }]),
    ).toThrow(/no items/);
  });

  test("a subscription with no threshold shows none, and an update shows the new name and frequency", () => {
    const fields = shown(
      "aws_cost_anomaly_subscription_update",
      { subscriptionArn: SUBSCRIPTION, name: "weekly-digest", frequency: "WEEKLY" },
      subscriptions(subscriptionItem({ thresholdExpression: null })),
    );
    expect(fields.map((f) => f.label)).not.toContain("Threshold");
    expect(fields).toContainEqual({ label: "Name", value: "daily-digest -> weekly-digest" });
    expect(fields).toContainEqual({ label: "Frequency", value: "DAILY -> WEEKLY" });
  });

  test("tag changes keep only well-formed entries; a listed key with no status is refused", () => {
    expect(tagChanges("team")).toEqual([]);
    expect(
      tagChanges([{ key: "team" }, { status: "Active" }, { key: "env", status: "Inactive" }]),
    ).toEqual([{ key: "env", status: "Inactive" }]);
    expect(() =>
      currentTagStatuses({ items: [{ key: "team", type: "UserDefined" }] }, [
        { key: "team", status: "Active" },
      ]),
    ).toThrow(/not in the first 100/);
  });

  test("a tag update naming a key not on the first page is refused before the prompt (a guard), not shown as unavailable", () => {
    const guard = readerOf(TAGS).guard;
    if (guard === undefined) throw new Error("the tag update has no guard");
    const on = { tags: [{ key: "team", status: "Active" }] };
    const off = {
      tags: [
        { key: "team", status: "Active" },
        { key: "nope", status: "Active" },
      ],
    };
    expect(guard.appliesTo(picked(TAGS, on), undefined)).toBe(true);
    expect(guard.allows(TAGS_REPLY, picked(TAGS, on), undefined, undefined)).toBe(true);
    expect(guard.allows(TAGS_REPLY, picked(TAGS, off), undefined, undefined)).toBe(false);
    expect(guard.allows({ nothing: true }, picked(TAGS, on), undefined, undefined)).toBe(false);
    expect(guard.reason).toMatch(/first 100/);
  });
});
