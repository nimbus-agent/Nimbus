import { describe, expect, test } from "bun:test";
import {
  inverse,
  SUBSCRIPTION,
  subscriptionItem,
  subscriptions,
  TOPIC,
} from "../testing/aws-cost-fixtures.ts";
import { AWS_COST_REVERSIBILITY, thresholdInputs } from "./aws-cost-reversibility.ts";

const leaf = (value: unknown, match: readonly string[] = ["GREATER_THAN_OR_EQUAL"]) => ({
  Dimensions: { Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE", MatchOptions: match, Values: [value] },
});

function invert(
  toolId: string,
  input: Record<string, unknown>,
  captured: Record<string, string>,
): Record<string, unknown> | undefined {
  const decl = AWS_COST_REVERSIBILITY[toolId]?.decl;
  if (decl?.class !== "reversible") throw new Error(`${toolId} is not reversible`);
  return decl.invert(input, captured);
}

describe("thresholdInputs: shapes the tool cannot write back", () => {
  test("no expression, an empty or oversized And, another match, a value that is not a size", () => {
    for (const expr of [
      null,
      undefined,
      { And: [] },
      { And: [leaf("1"), leaf("2"), leaf("3")] },
      leaf("1", ["EQUALS"]),
      leaf("1", ["GREATER_THAN_OR_EQUAL", "EQUALS"]),
      leaf(1),
      leaf("-1"),
      leaf("many"),
    ]) {
      expect(thresholdInputs(expr), JSON.stringify(expr)).toBeUndefined();
    }
  });
});

describe("a subscription's subscribers", () => {
  const id = "aws_cost_anomaly_subscription_update";
  const input = { subscriptionArn: "arn:sub", emails: ["new@example.com"] };

  test("a topic captured alone is restored as the topic", () => {
    expect(invert(id, input, { emails: "none", snsTopicArn: '"arn:topic"' })).toEqual({
      subscriptionArn: "arn:sub",
      snsTopicArn: "arn:topic",
    });
  });

  test("subscribers that were not captured block the whole inverse", () => {
    expect(invert(id, input, { emails: "none", snsTopicArn: "none" })).toBeUndefined();
  });
});

describe("cost-allocation tags", () => {
  const id = "aws_cost_allocation_tag_update";
  const input = { tags: [{ key: "team", status: "Active" }] };

  test("the old status comes back only when it was captured and differs", () => {
    expect(invert(id, input, { statuses: '{"team":"Inactive"}' })).toEqual({
      tags: [{ key: "team", status: "Inactive" }],
    });
    expect(invert(id, input, { statuses: '{"team":"Active"}' })).toBeUndefined();
  });

  test("a capture that is not a status map, or lacks the tag, has no inverse", () => {
    for (const statuses of ["none", "null", "7", "{}", '{"team":"Paused"}']) {
      expect(invert(id, input, { statuses }), statuses).toBeUndefined();
    }
  });
});

describe("subscribers the tool cannot write back", () => {
  const id = "aws_cost_anomaly_subscription_update";
  const input = { subscriptionArn: SUBSCRIPTION, emails: ["new@example.com"] };
  const email = { address: "a@example.com", type: "EMAIL" };
  const topic = { address: TOPIC, type: "SNS" };
  const undo = (subscribers: unknown) =>
    inverse(id, input, subscriptions(subscriptionItem({ subscribers })));

  test("only emails, or only one topic, come back", () => {
    const second = { address: "b@example.com", type: "EMAIL" };
    expect(undo([email, second])).toEqual({
      subscriptionArn: SUBSCRIPTION,
      emails: ["a@example.com", "b@example.com"],
    });
    expect(undo([topic])).toEqual({ subscriptionArn: SUBSCRIPTION, snsTopicArn: TOPIC });
  });

  test.each([
    ["an email and a topic", [email, topic]],
    ["two topics", [topic, { address: `${TOPIC}-2`, type: "SNS" }]],
    ["another kind beside an email", [email, { address: "x", type: "SMS" }]],
    ["an email with no address", [email, { type: "EMAIL" }]],
    ["none", []],
  ])("%s: no undo, rather than one that drops a subscriber", (_name, subscribers) => {
    expect(undo(subscribers)).toBeUndefined();
  });
});
