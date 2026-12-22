// The before-state reader of the Kubecost budget writes (connectors 0.32.0): the args it sends, and
// what it shows the owner from a recorded reply in the connector's own projection.
import { describe, expect, test } from "bun:test";

import {
  BUDGET,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  budgetReply,
  OTHER_BUDGET,
  readArgs,
  readerOf,
  shown,
} from "../testing/kubecost-cost-fixtures.ts";
import { actionsText, valuesText } from "./kubecost-cost-readers.ts";

const lines = (fields: readonly { label: string; value: string }[]) =>
  fields.map((f) => `${f.label}: ${f.value}`);

describe("Kubecost budget reader", () => {
  test("reads the budget the write names, by its id, and nothing else", () => {
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(readerOf(id).tool, id).toBe("kubecost_budget_get");
      expect(readArgs(id, { budgetId: BUDGET, name: "x", spendLimit: 5 }), id).toEqual({
        budgetId: BUDGET,
      });
      expect(readArgs(id, {}), id).toBeUndefined();
      expect(readArgs(id, { budgetId: "" }), id).toBeUndefined();
    }
  });

  test("an update shows each field it changes, the new workloads replacing the old", () => {
    expect(
      lines(
        shown(
          BUDGET_UPDATE,
          {
            budgetId: BUDGET,
            name: "payments",
            values: { namespace: ["payments"] },
            interval: "weekly",
            intervalDay: 0,
            spendLimit: 100,
          },
          budgetReply(),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: payments monthly -> payments",
      "Covers: namespace: payments, checkout; cluster: prod -> namespace: payments",
      "Type: allocations",
      "Limit: 400 -> 100",
      "Period: monthly -> weekly",
      "Actual spend: 123.45",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Reset day: 1 -> 0",
      "Kind: soft",
      "Alert actions: at 80%: 2 emails, 1 Slack webhook, 0 Teams webhooks",
    ]);
  });

  test("a delete shows the budget as it is; no reset day and no actions say so", () => {
    expect(
      lines(
        shown(
          BUDGET_DELETE,
          { budgetId: BUDGET },
          budgetReply({ intervalDay: null, actions: [], actualSpend: null, kind: null }),
        ),
      ),
    ).toEqual([
      `Budget: ${BUDGET}`,
      "Name: payments monthly",
      "Covers: namespace: payments, checkout; cluster: prod",
      "Type: allocations",
      "Limit: 400",
      "Period: monthly",
      "Starts: 2027-01-01",
      "Ends: 2027-01-31",
      "Reset day: (none)",
      "Alert actions: (none)",
    ]);
  });

  test("a reply for another budget is refused, not shown; so is one with no id", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ id: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
    expect(() => shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ id: null }))).toThrow(
      /no id/,
    );
  });

  test("a reply named like the write's budget is not mistaken for it: the id is compared", () => {
    expect(() =>
      shown(BUDGET_DELETE, { budgetId: BUDGET }, budgetReply({ name: BUDGET, id: OTHER_BUDGET })),
    ).toThrow(/not the budget the write names/);
  });

  test("the workloads and actions text: empty, unreadable and singular", () => {
    expect(valuesText({})).toBe("(none)");
    expect(valuesText(null)).toBeUndefined();
    expect(valuesText(["namespace"])).toBeUndefined();
    expect(valuesText({ namespace: "x", cluster: ["a", 3, "b"] })).toBe("cluster: a, b");
    expect(actionsText(undefined)).toBeUndefined();
    expect(actionsText([])).toBe("(none)");
    expect(
      actionsText([
        { percentage: null, emailCount: 1, slackWebhookCount: 0, msTeamsWebhookCount: 1 },
        { percentage: 100 },
      ]),
    ).toBe(
      "at (unknown): 1 email, 0 Slack webhooks, 1 Teams webhook; at 100%: ? emails, ? Slack webhooks, ? Teams webhooks",
    );
  });

  test("a recipient the reply somehow carries never reaches the prompt: only counts are read", () => {
    const text = lines(
      shown(
        BUDGET_DELETE,
        { budgetId: BUDGET },
        budgetReply({
          actions: [
            {
              percentage: 50,
              emailCount: 1,
              slackWebhookCount: 1,
              msTeamsWebhookCount: 0,
              emails: ["alice@example.com"],
              slackWebhooks: ["https://hooks.slack.com/services/T0/B0/x"],
            },
          ],
        }),
      ),
    ).join("\n");
    expect(text).not.toContain("alice@example.com");
    expect(text).not.toContain("hooks.slack.com");
  });
});
