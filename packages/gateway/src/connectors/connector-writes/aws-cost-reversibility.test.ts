// The AWS cost writes' reversibility (connectors 0.28.0): each inverse built from a recorded reply,
// the deletes irreversible, the creates unknown.
import { describe, expect, test } from "bun:test";

import {
  BUDGET_REPLY,
  CREATES,
  capture,
  inverse,
  leaf,
  MONITOR,
  MONITORS_REPLY,
  monitorItem,
  rowOf,
  SUBSCRIPTION,
  subscriptionItem,
  subscriptions,
  TAGS,
  TAGS_REPLY,
  TOPIC,
} from "../testing/aws-cost-fixtures.ts";
import { thresholdInputs } from "./aws-cost-reversibility.ts";
import { REVERSIBILITY_TABLE, reversibilityClassOf } from "./reversibility.ts";

describe("AWS cost writes: reversibility", () => {
  test("updates and the tag update are reversible through themselves; deletes irreversible; creates unknown", () => {
    for (const id of [
      "aws_budget_update",
      "aws_cost_anomaly_monitor_update",
      "aws_cost_anomaly_subscription_update",
      TAGS,
    ]) {
      const d = REVERSIBILITY_TABLE[id]?.decl;
      expect(d?.class === "reversible" && d.inverse, id).toBe(id);
    }
    for (const id of [
      "aws_budget_delete",
      "aws_cost_anomaly_monitor_delete",
      "aws_cost_anomaly_subscription_delete",
    ]) {
      expect(reversibilityClassOf(rowOf(id)), id).toBe("irreversible");
    }
    for (const id of CREATES) {
      expect(REVERSIBILITY_TABLE[id], id).toBeUndefined();
      expect(reversibilityClassOf(rowOf(id)), id).toBe("unknown");
    }
  });

  test("a budget update is undone with the old amount and period; an unchanged call has no inverse", () => {
    expect(
      inverse(
        "aws_budget_update",
        { name: "team-monthly", amount: 750, timeUnit: "QUARTERLY" },
        BUDGET_REPLY,
      ),
    ).toEqual({ name: "team-monthly", amount: 500, timeUnit: "MONTHLY" });
    expect(
      inverse("aws_budget_update", { name: "team-monthly", amount: 750 }, BUDGET_REPLY),
    ).toEqual({
      name: "team-monthly",
      amount: 500,
    });
    expect(
      inverse("aws_budget_update", { name: "team-monthly", amount: 500 }, BUDGET_REPLY),
    ).toBeUndefined();
    // A planned budget (no single limit) or a CUSTOM period cannot be set back.
    expect(
      inverse(
        "aws_budget_update",
        { name: "team-monthly", amount: 750 },
        { ...BUDGET_REPLY, limit: null },
      ),
    ).toBeUndefined();
    expect(
      inverse(
        "aws_budget_update",
        { name: "team-monthly", timeUnit: "MONTHLY" },
        { ...BUDGET_REPLY, period: "CUSTOM" },
      ),
    ).toBeUndefined();
  });

  test("a monitor rename is undone with the old name, also a name that reads 'none'", () => {
    expect(
      inverse(
        "aws_cost_anomaly_monitor_update",
        { monitorArn: MONITOR, name: "per-service" },
        MONITORS_REPLY,
      ),
    ).toEqual({ monitorArn: MONITOR, name: "services" });
    const named = {
      ...MONITORS_REPLY,
      items: [monitorItem(MONITOR, "none")],
    };
    expect(
      inverse("aws_cost_anomaly_monitor_update", { monitorArn: MONITOR, name: "x" }, named),
    ).toEqual({ monitorArn: MONITOR, name: "none" });
  });

  test("a subscription update restores what it changed: name, frequency with subscribers, threshold", () => {
    const reply = subscriptions(subscriptionItem());
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, name: "renamed" },
        reply,
      ),
    ).toEqual({ subscriptionArn: SUBSCRIPTION, name: "daily-digest" });
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, frequency: "IMMEDIATE", snsTopicArn: TOPIC },
        reply,
      ),
    ).toEqual({
      subscriptionArn: SUBSCRIPTION,
      frequency: "DAILY",
      emails: ["a@example.com", "b@example.com"],
    });
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, thresholdPercent: 20 },
        reply,
      ),
    ).toEqual({ subscriptionArn: SUBSCRIPTION, thresholdAbsolute: 100 });
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, thresholdAbsolute: 100 },
        reply,
      ),
    ).toBeUndefined();
  });

  test("a subscription whose threshold or subscribers the tool cannot write back has no inverse for them", () => {
    const or = subscriptions(
      subscriptionItem({
        thresholdExpression: {
          Or: [
            leaf("ANOMALY_TOTAL_IMPACT_ABSOLUTE", "1"),
            leaf("ANOMALY_TOTAL_IMPACT_PERCENTAGE", "2"),
          ],
        },
      }),
    );
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, thresholdAbsolute: 5 },
        or,
      ),
    ).toBeUndefined();
    // The name is still restorable from the same capture.
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, name: "x" },
        or,
      ),
    ).toEqual({ subscriptionArn: SUBSCRIPTION, name: "daily-digest" });
    const mixed = subscriptions(
      subscriptionItem({
        subscribers: [
          { address: "a@example.com", type: "EMAIL", status: "CONFIRMED" },
          { address: TOPIC, type: "SNS", status: "CONFIRMED" },
        ],
      }),
    );
    expect(
      inverse(
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION, emails: ["c@example.com"] },
        mixed,
      ),
    ).toBeUndefined();
  });

  test("thresholdInputs reads one leaf or an And of one of each, and nothing else", () => {
    expect(thresholdInputs(leaf("ANOMALY_TOTAL_IMPACT_PERCENTAGE", "15"))).toEqual({
      thresholdPercent: 15,
    });
    expect(
      thresholdInputs({
        And: [
          leaf("ANOMALY_TOTAL_IMPACT_ABSOLUTE", "100"),
          leaf("ANOMALY_TOTAL_IMPACT_PERCENTAGE", "15"),
        ],
      }),
    ).toEqual({ thresholdAbsolute: 100, thresholdPercent: 15 });
    expect(
      thresholdInputs({
        And: [
          leaf("ANOMALY_TOTAL_IMPACT_ABSOLUTE", "1"),
          leaf("ANOMALY_TOTAL_IMPACT_ABSOLUTE", "2"),
        ],
      }),
    ).toBeUndefined();
    expect(thresholdInputs(leaf("SOMETHING_ELSE", "1"))).toBeUndefined();
    expect(
      thresholdInputs({
        Dimensions: {
          Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE",
          MatchOptions: ["LESS_THAN"],
          Values: ["1"],
        },
      }),
    ).toBeUndefined();
    expect(thresholdInputs(null)).toBeUndefined();
  });

  test("a tag update is undone key by key to each old status; keys it did not change are left out", () => {
    expect(
      inverse(
        TAGS,
        {
          tags: [
            { key: "team", status: "Active" },
            { key: "env", status: "Active" },
          ],
        },
        TAGS_REPLY,
      ),
    ).toEqual({ tags: [{ key: "team", status: "Inactive" }] });
    expect(inverse(TAGS, { tags: [{ key: "env", status: "Active" }] }, TAGS_REPLY)).toBeUndefined();
  });

  test("a capture too long to keep records none, and the inverse needing it is not built", () => {
    const long = "n".repeat(600);
    expect(
      capture(
        "aws_cost_anomaly_monitor_update",
        { monitorArn: MONITOR, name: "x" },
        {
          ...MONITORS_REPLY,
          items: [monitorItem(MONITOR, long)],
        },
      ),
    ).toEqual({ name: "none" });
  });
});
