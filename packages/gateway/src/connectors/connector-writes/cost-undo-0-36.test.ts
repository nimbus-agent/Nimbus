// The undo of the Datadog, CloudHealth and Flexera updates (connectors 0.36.0), against the installed
// connectors: read, change, undo, and the vendor's object is what it was. An undo the connector would
// refuse makes these throw.
import { describe, expect, test } from "bun:test";

import {
  CLOUDHEALTH_BUDGET,
  capture,
  cloudhealthRaw,
  cloudhealthSplitRaw,
  DATADOG_BUDGET,
  datadogRaw,
  FLEXERA_BUDGET,
  flexeraRaw,
  inverse,
  RECOMMENDATION,
  recommendationRaw,
} from "../testing/cost-0-36-fixtures.ts";
import {
  type InstalledCost,
  installedCloudhealth,
  installedDatadog,
  installedFlexeraBudget,
  installedFlexeraRecommendation,
} from "../testing/installed-cost-connectors.ts";
import { REVERSIBILITY_TABLE } from "./reversibility.ts";

type Input = Record<string, unknown>;

/** Changes the object and undoes it; returns the undo, after checking that it set everything back. */
async function undone(on: InstalledCost, tool: string, input: Input) {
  const before = structuredClone(on.stored());
  const undo = inverse(tool, input, on.reply());
  await on.write(tool, input);
  expect(on.stored()).not.toEqual(before);
  if (undo === undefined) throw new Error("no undo");
  await on.write(tool, undo);
  expect(on.stored()).toEqual(before);
  return undo;
}

/** The change is one the connector makes, and there is no undo for it. */
async function notUndone(on: InstalledCost, tool: string, input: Input) {
  const undo = inverse(tool, input, on.reply());
  await on.write(tool, input);
  expect(undo).toBeUndefined();
}

describe("Datadog budget update", () => {
  const TOOL = "datadog_budget_update";
  const budgetId = DATADOG_BUDGET;

  test("sets back the name and exactly the amounts the call changed", async () => {
    const undo = await undone(await installedDatadog(datadogRaw()), TOOL, {
      budgetId,
      name: " payments and ledger ",
      entries: [
        { month: "2027-02", amount: 1500, tags: { service: "ec2" } },
        { month: "2027-01", amount: 500, tags: { service: "s3" } },
      ],
    });
    expect(undo).toEqual({
      budgetId,
      name: "payments",
      entries: [{ month: "2027-02", amount: 1200, tags: { service: "ec2" } }],
    });
  });

  test("knows an entry by its tags in any order, and one of a budget that is not split by none", async () => {
    const two = [
      { tag_key: "service", tag_value: "ec2" },
      { tag_key: "env", tag_value: "prod" },
    ];
    const split = datadogRaw({ entries: [{ month: 202701, amount: 7, tag_filters: two }] });
    expect(
      inverse(
        TOOL,
        {
          budgetId,
          entries: [{ month: "2027-01", amount: 9, tags: { env: "prod", service: "ec2" } }],
        },
        (await installedDatadog(split)).reply(),
      ),
    ).toEqual({
      budgetId,
      entries: [{ month: "2027-01", amount: 7, tags: { env: "prod", service: "ec2" } }],
    });
    const whole = datadogRaw({ entries: [{ month: 202701, amount: 7 }], end_month: 202701 });
    const on = await installedDatadog(whole);
    expect(
      inverse(TOOL, { budgetId, entries: [{ month: "2027-01", amount: 9 }] }, on.reply()),
    ).toEqual({ budgetId, entries: [{ month: "2027-01", amount: 7 }] });
  });

  test("has none for an added entry, or an old amount the tool would not take", async () => {
    const added = { month: "2027-03", amount: 5, tags: { service: "ec2" } };
    await notUndone(await installedDatadog(datadogRaw()), TOOL, { budgetId, entries: [added] });
    for (const amount of [0, 10.5]) {
      const raw = datadogRaw({ entries: [{ month: 202701, amount }] });
      await notUndone(await installedDatadog(raw), TOOL, {
        budgetId,
        entries: [{ month: "2027-01", amount: 5 }],
      });
    }
  });

  test("is never partial: a name comes back only with every amount", async () => {
    await notUndone(await installedDatadog(datadogRaw()), TOOL, {
      budgetId,
      name: "other",
      entries: [
        { month: "2027-01", amount: 5, tags: { service: "ec2" } },
        { month: "2027-03", amount: 5, tags: { service: "ec2" } },
      ],
    });
  });
});

describe("CloudHealth budget update", () => {
  const TOOL = "cloudhealth_budget_update";
  const budgetId = CLOUDHEALTH_BUDGET;

  test("sets back the name, both settings and the amounts", async () => {
    const undo = await undone(await installedCloudhealth(cloudhealthRaw()), TOOL, {
      budgetId,
      name: "platform",
      useAmortization: true,
      useRollover: true,
      entries: [{ month: "2027-03", amount: 5 }],
    });
    expect(undo).toEqual({
      budgetId,
      name: "platform 2027",
      useAmortization: false,
      useRollover: false,
      entries: [{ month: "2027-03", amount: 1002 }],
    });
  });

  test("knows an entry of a split budget by its group", async () => {
    const entry = { month: "2027-03", perspectiveId: "p9", perspectiveGroupId: "g2" };
    const undo = await undone(await installedCloudhealth(cloudhealthSplitRaw()), TOOL, {
      budgetId,
      entries: [{ ...entry, amount: 5 }],
    });
    expect(undo).toEqual({ budgetId, entries: [{ ...entry, amount: 202 }] });
  });

  test("has none for an added group, or a setting CloudHealth has no value for", async () => {
    const group = Array.from({ length: 12 }, (_, i) => ({
      month: `2027-${String(i + 1).padStart(2, "0")}`,
      amount: 1,
      perspectiveId: "p9",
      perspectiveGroupId: "g3",
    }));
    await notUndone(await installedCloudhealth(cloudhealthSplitRaw()), TOOL, {
      budgetId,
      entries: group,
    });
    const unset = cloudhealthRaw({ useAmortization: null });
    await notUndone(await installedCloudhealth(unset), TOOL, { budgetId, useAmortization: true });
  });
});

describe("Flexera budget update", () => {
  const TOOL = "flexera_budget_update";
  const budgetId = FLEXERA_BUDGET;
  const s3 = { dimensionValues: ["AWS", "AmazonS3"], month: "2027-02" };

  test("sets back the name and the amounts, a stored 0 too", async () => {
    const ec2 = { dimensionValues: ["AWS", "AmazonEC2"], month: "2027-02" };
    const undo = await undone(await installedFlexeraBudget(flexeraRaw()), TOOL, {
      budgetId,
      name: "data",
      amounts: [
        { ...s3, amount: 1 },
        { ...ec2, amount: 70 },
      ],
    });
    expect(undo).toEqual({
      budgetId,
      name: "data platform",
      amounts: [
        { ...s3, amount: 350 },
        { ...ec2, amount: 0 },
      ],
    });
  });

  test("has none for an added segment, or one past the 200 the reply shows", async () => {
    const added = ["2027-01", "2027-02"].map((month) => ({
      dimensionValues: ["Azure", "VM"],
      month,
      amount: 1,
    }));
    await notUndone(await installedFlexeraBudget(flexeraRaw()), TOOL, { budgetId, amounts: added });
    const many = Array.from({ length: 201 }, (_, i) => ({
      dimensionValues: ["AWS", `s${String(i)}`],
      budgetAmounts: [i, i],
    }));
    await notUndone(await installedFlexeraBudget(flexeraRaw({ segments: many })), TOOL, {
      budgetId,
      amounts: [{ dimensionValues: ["AWS", "s200"], month: "2027-01", amount: 1 }],
    });
  });

  test("has none for a stored name the tool would not take", async () => {
    for (const name of ["x".repeat(71), "a\tb"]) {
      await notUndone(await installedFlexeraBudget(flexeraRaw({ name })), TOOL, {
        budgetId,
        name: "data",
      });
    }
  });
});

describe("Flexera recommendation status", () => {
  const TOOL = "flexera_recommendation_update";
  const recommendationId = RECOMMENDATION;
  const on = (over: Input = {}) => installedFlexeraRecommendation(recommendationRaw(over));

  test("sets back the status, and the snooze date only of a snoozed one", async () => {
    expect(await undone(await on(), TOOL, { recommendationId, status: "rejected" })).toEqual({
      recommendationId,
      status: "active",
    });
    expect(
      await undone(await on({ status: "snoozed", snoozedTargetDate: "2027-03-01" }), TOOL, {
        recommendationId,
        status: "active",
      }),
    ).toEqual({ recommendationId, status: "snoozed", snoozedUntil: "2027-03-01" });
    // A date left on an active one: Flexera's tool refuses a date with that status.
    const left = await on({ snoozedTargetDate: "2026-03-01" });
    const undo = inverse(TOOL, { recommendationId, status: "rejected" }, left.reply());
    expect(undo).toEqual({ recommendationId, status: "active" });
    await left.write(TOOL, undo);
  });

  test("sets back a date given with a time, no date, and a date that alone changed", () => {
    const from = (over: Input, input: Input) =>
      on(over).then((o) => inverse(TOOL, { recommendationId, ...input }, o.reply()));
    const snoozed = { status: "snoozed", snoozedTargetDate: "2027-03-01T00:00:00Z" };
    return Promise.all([
      expect(from(snoozed, { status: "snoozed", snoozedUntil: "2027-05-01" })).resolves.toEqual({
        recommendationId,
        status: "snoozed",
        snoozedUntil: "2027-03-01",
      }),
      expect(from({ status: "snoozed" }, { status: "active" })).resolves.toEqual({
        recommendationId,
        status: "snoozed",
      }),
    ]);
  });

  test("has none when only the reason changed, or the earlier state cannot be set", async () => {
    const reason = { recommendationId, status: "active", reason: "agreed" };
    await notUndone(await on(), TOOL, reason);
    const badDate = await on({ status: "snoozed", snoozedTargetDate: "2027-02-30" });
    await notUndone(badDate, TOOL, { recommendationId, status: "active" });
    const realized = await on({ status: "realized" });
    const input = { recommendationId, status: "active" };
    expect(inverse(TOOL, input, realized.reply())).toBeUndefined();
  });
});

describe("what a capture holds", () => {
  test("only the old amounts, so dozens of entries fit; more than fit leave no undo", async () => {
    const months = (n: number) =>
      Array.from({ length: n }, (_, i) => {
        const year = 2027 + Math.floor(i / 12);
        return { year, month: (i % 12) + 1 };
      });
    const undoOf = async (n: number) => {
      const entries = months(n).map(({ year, month }) => ({
        month: year * 100 + month,
        amount: 100_000,
      }));
      const reply = (await installedDatadog(datadogRaw({ entries }))).reply();
      const given = months(n).map(({ year, month }) => ({
        month: `${String(year)}-${String(month).padStart(2, "0")}`,
        amount: 5,
      }));
      return inverse("datadog_budget_update", { budgetId: DATADOG_BUDGET, entries: given }, reply);
    };
    expect((await undoOf(60))?.["entries"]).toHaveLength(60);
    expect(await undoOf(90)).toBeUndefined();
  });

  test("a reply for another recommendation is refused", async () => {
    const reply = (await installedFlexeraRecommendation(recommendationRaw())).reply();
    const input = { recommendationId: "rec-other", status: "active" };
    expect(() => capture("flexera_recommendation_update", input, reply)).toThrow(/not the/);
  });
});

test("the deletes and the anomaly feedback are irreversible; the creates have no entry", () => {
  for (const vendor of ["datadog", "cloudhealth", "flexera"]) {
    expect(REVERSIBILITY_TABLE[`${vendor}_budget_delete`]?.decl.class).toBe("irreversible");
    expect(REVERSIBILITY_TABLE[`${vendor}_budget_create`]).toBeUndefined();
  }
  expect(REVERSIBILITY_TABLE["cloudhealth_cost_anomaly_feedback_update"]?.decl.class).toBe(
    "irreversible",
  );
});
