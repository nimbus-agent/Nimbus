// The Datadog, CloudHealth and Flexera writes (connectors 0.36.0): their rows (wave, HITL types,
// offer, confirm), their drift keys against the installed connectors' schemas, and what the owner is
// shown before each. The undo is tested in `cost-undo-0-36.test.ts`.
import { describe, expect, test } from "bun:test";

import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  ANOMALY,
  anomalyRaw,
  CLOUDHEALTH_BUDGET,
  cloudhealthRaw,
  cloudhealthSplitRaw,
  DATADOG_BUDGET,
  datadogRaw,
  FLEXERA_BUDGET,
  flexeraRaw,
  RECOMMENDATION,
  readArgs,
  readerOf,
  recommendationRaw,
  rowOf,
  shown,
} from "../testing/cost-0-36-fixtures.ts";
import {
  installedAnomalyReply,
  installedCloudhealth,
  installedDatadog,
  installedFlexeraBudget,
  installedFlexeraRecommendation,
} from "../testing/installed-cost-connectors.ts";
import { renderConfirmText } from "./confirm.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { installedRegistration, objectKeysAt } from "./installed-schema-keys.test-helpers.ts";
import { isModelOfferableRow, MODEL_NEVER_OFFERED_REASONS } from "./model-offerable.ts";
import { buildConnectorWritePreviewFrom, renderConnectorWritePreviewLines } from "./preview.ts";
import { previewTemplateKeys } from "./types.ts";

const FEEDBACK = "cloudhealth_cost_anomaly_feedback_update";
const STATUS = "flexera_recommendation_update";
const VENDORS = ["datadog", "cloudhealth", "flexera"] as const;
const BUDGET_IDS = {
  datadog: DATADOG_BUDGET,
  cloudhealth: CLOUDHEALTH_BUDGET,
  flexera: FLEXERA_BUDGET,
} as const;
const WAVE4 = VENDORS.flatMap((v) =>
  ["create", "update", "delete"].map((op) => `${v}_budget_${op}`),
);
const ALL = [...WAVE4, FEEDBACK, STATUS];

function previewLines(id: string, input: Record<string, unknown>): string {
  const { actionType } = rowOf(id);
  const mcpToolId = mcpClientToolKey(serviceOf(actionType), id);
  const p = buildConnectorWritePreviewFrom(
    { type: actionType, origin: "model", payload: { mcpToolId, input } },
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${id}`);
  return renderConnectorWritePreviewLines(p).join("\n");
}

const lines = (id: string, input: Record<string, unknown>, reply: unknown) =>
  shown(id, input, reply).map((f) => `${f.label}: ${f.value}`);

describe("the rows", () => {
  test("eleven mesh rows, under frozen HITL types named by each connector's mutates", () => {
    const mine = CONNECTOR_WRITE_ROWS.filter((r) =>
      (VENDORS as readonly string[]).includes(serviceOf(r.actionType)),
    );
    expect(mine.map((r) => r.toolId).sort()).toEqual([...ALL].sort());
    for (const r of mine) {
      expect(r.wave, r.toolId).toBe(WAVE4.includes(r.toolId) ? 4 : 3);
      expect(r.transport, r.toolId).toBe("mesh");
      expect(HITL_REQUIRED.has(r.actionType), r.toolId).toBe(true);
      expect(installedRegistration(r.toolId, serviceOf(r.actionType)), r.toolId).toContain(
        `mutates: "${r.actionType}"`,
      );
    }
  });

  test("the creates and the anomaly feedback are never offered; every other one is, read first", () => {
    const never = [...VENDORS.map((v) => `${v}_budget_create`), FEEDBACK];
    for (const id of ALL) {
      expect(isModelOfferableRow(rowOf(id)), id).toBe(!never.includes(id));
      expect(id in MODEL_NEVER_OFFERED_REASONS, id).toBe(never.includes(id));
      expect(rowOf(id).before === undefined, id).toBe(id.endsWith("_create"));
    }
  });

  test("a budget is confirmed on its whole id, a new one on its name; the other two are not typed", () => {
    for (const v of VENDORS) {
      const budgetId = BUDGET_IDS[v];
      for (const op of ["update", "delete"]) {
        expect(renderConfirmText(rowOf(`${v}_budget_${op}`), { budgetId })).toEqual({
          ok: true,
          text: `${v}/${op} budget ${budgetId}`,
        });
      }
      expect(renderConfirmText(rowOf(`${v}_budget_create`), { name: "payments" })).toEqual({
        ok: true,
        text: `${v}/create budget payments`,
      });
    }
    expect(rowOf(FEEDBACK).confirm).toBeUndefined();
    expect(rowOf(STATUS).confirm).toBeUndefined();
  });

  test("each preview shows exactly what the installed connector's schema takes", () => {
    for (const id of ALL) {
      const r = rowOf(id);
      const keys = objectKeysAt(installedRegistration(id, serviceOf(r.actionType)), "z.object(");
      expect(keys.length, id).toBeGreaterThan(0);
      if (r.preview === undefined) throw new Error(id);
      expect([...previewTemplateKeys(r.preview)].sort(), id).toEqual([...keys].sort());
      for (const f of r.preview.fields) expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("the previews", () => {
  test("a delete says what cannot be restored", () => {
    expect(previewLines("datadog_budget_delete", { budgetId: DATADOG_BUDGET })).toContain(
      "and any custom forecast on it: Datadog cannot restore them",
    );
    for (const [v, name] of [
      ["cloudhealth", "CloudHealth"],
      ["flexera", "Flexera"],
    ] as const) {
      expect(previewLines(`${v}_budget_delete`, { budgetId: BUDGET_IDS[v] })).toContain(
        `${name} cannot restore it`,
      );
    }
  });

  test("the feedback gives CloudHealth's own words for each answer, and says it stays", () => {
    const text = previewLines(FEEDBACK, { anomalyId: ANOMALY, feedback: "YES" });
    expect(text).toContain("it cannot be taken back");
    expect(text).toContain('YES is "the anomaly was expected"');
    expect(text).toContain(ANOMALY);
    expect(text).toMatch(/: "?YES"?$/m);
  });

  test("a status change shows the new status, and that the earlier reason is lost", () => {
    const text = previewLines(STATUS, {
      recommendationId: RECOMMENDATION,
      status: "rejected",
      reason: "reserved",
    });
    expect(text).toContain("to rejected: the organization's status");
    expect(text).toContain("replaces the earlier one, which cannot be shown or set back");
  });
});

describe("the readers", () => {
  test("each reads its own object by id, and nothing else", () => {
    for (const v of VENDORS) {
      for (const op of ["update", "delete"]) {
        const id = `${v}_budget_${op}`;
        expect(readerOf(id).tool, id).toBe(`${v}_budget_get`);
        expect(readArgs(id, { budgetId: "b1", name: "x" }), id).toEqual({ budgetId: "b1" });
        expect(readArgs(id, {}), id).toBeUndefined();
      }
    }
    expect(readerOf(FEEDBACK).tool).toBe("cloudhealth_cost_anomaly_get");
    expect(readArgs(FEEDBACK, { anomalyId: ANOMALY })).toEqual({ anomalyId: ANOMALY });
    expect(readArgs(FEEDBACK, {})).toBeUndefined();
    expect(readerOf(STATUS).tool).toBe("flexera_recommendation_get");
    expect(readArgs(STATUS, { recommendationId: "r", status: "active" })).toEqual({
      recommendationId: "r",
    });
    expect(readArgs(STATUS, {})).toBeUndefined();
  });

  test("a reply for another object is refused", async () => {
    const replies: Record<string, unknown> = {
      datadog: (await installedDatadog(datadogRaw())).reply(),
      cloudhealth: (await installedCloudhealth(cloudhealthRaw())).reply(),
      flexera: (await installedFlexeraBudget(flexeraRaw())).reply(),
    };
    for (const v of VENDORS) {
      expect(() => shown(`${v}_budget_delete`, { budgetId: "other" }, replies[v]), v).toThrow(
        /not the budget the write names/,
      );
    }
    const anomaly = await installedAnomalyReply(anomalyRaw());
    expect(() => shown(FEEDBACK, { anomalyId: "other" }, anomaly)).toThrow(/not the cost anomaly/);
  });

  test("Datadog: each amount a call sets, old and new, and how many it leaves alone", async () => {
    const reply = (await installedDatadog(datadogRaw())).reply();
    const input = {
      budgetId: DATADOG_BUDGET,
      name: "ledger",
      entries: [
        { month: "2027-02", amount: 1500, tags: { service: "ec2" } },
        { month: "2027-03", amount: 9, tags: { service: "ec2" } },
      ],
    };
    const text = lines("datadog_budget_update", input, reply);
    expect(text).toContain("Name: payments -> ledger");
    expect(text).toContain("Cost covered: sum:aws.cost.amortized{team:payments} by {service}");
    expect(text.slice(-2)).toEqual([
      "Amounts to set: 2027-02 (service: ec2): 1200 -> 1500, 2027-03 (service: ec2): (new) -> 9",
      "Other amounts, unchanged: 3",
    ]);
    expect(lines("datadog_budget_delete", { budgetId: DATADOG_BUDGET }, reply).at(-1)).toBe(
      "Amounts stored: 4",
    );
  });

  test("CloudHealth: the settings, and an amount of a split budget by its group", async () => {
    const reply = (await installedCloudhealth(cloudhealthSplitRaw())).reply();
    const entry = { month: "2027-03", perspectiveId: "p9", perspectiveGroupId: "g2", amount: 5 };
    const input = { budgetId: CLOUDHEALTH_BUDGET, useRollover: true, entries: [entry] };
    const text = lines("cloudhealth_budget_update", input, reply);
    expect(text).toContain("Amortized cost: no");
    expect(text).toContain("Unspent amounts roll over: no -> yes");
    expect(text.slice(-2)).toEqual([
      "Amounts to set: 2027-03 (group g2): 202 -> 5",
      "Other amounts, unchanged: 23",
    ]);
  });

  test("Flexera: an amount by its month and segment, with the organization's currency", async () => {
    const reply = (await installedFlexeraBudget(flexeraRaw())).reply();
    const amount = { dimensionValues: ["AWS", "AmazonS3"], month: "2027-02", amount: 1 };
    const input = { budgetId: FLEXERA_BUDGET, amounts: [amount] };
    const text = lines("flexera_budget_update", input, reply);
    expect(text).toContain("Limit: 1300 USD");
    expect(text).toContain("Split by: vendor, service");
    expect(text.slice(-2)).toEqual([
      "Amounts to set: 2027-02 (AWS, AmazonS3): 350 -> 1",
      "Other amounts, unchanged: 3",
    ]);
  });

  test("an amount is never called new when the reply leaves some out", async () => {
    const unknown = "(unknown: not all stored amounts were read)";
    const many = Array.from({ length: 201 }, (_, i) => ({
      dimensionValues: ["AWS", `s${String(i)}`],
      budgetAmounts: [i, i],
    }));
    const past = { dimensionValues: ["AWS", "s200"], month: "2027-01", amount: 1 };
    const flexera = (await installedFlexeraBudget(flexeraRaw({ segments: many }))).reply();
    const input = { budgetId: FLEXERA_BUDGET, amounts: [past] };
    expect(lines("flexera_budget_update", input, flexera).slice(-2)).toEqual([
      `Amounts to set: 2027-01 (AWS, s200): ${unknown} -> 1`,
      "Other amounts, unchanged: 400 (and 1 segments not shown)",
    ]);
    const bad = [
      [{ month: 202701, amount: 5, tag_filters: "?" }, "1 whose tags could not be read"],
      [{ month: 2027, amount: 5 }, "1 with no month that could be read"],
    ] as const;
    for (const [entry, why] of bad) {
      const reply = (await installedDatadog(datadogRaw({ entries: [entry] }))).reply();
      const given = { budgetId: DATADOG_BUDGET, entries: [{ month: "2027-01", amount: 1 }] };
      expect(lines("datadog_budget_update", given, reply).slice(-2)).toEqual([
        `Amounts to set: 2027-01: ${unknown} -> 1`,
        `Other amounts, unchanged: 0 (and ${why})`,
      ]);
    }
    const silent = { ...(flexera as object), segmentsLeftOut: undefined };
    expect(lines("flexera_budget_update", input, silent).at(-1)).toContain("an unknown number");
  });

  test("the anomaly, with the answers given before", async () => {
    const input = { anomalyId: ANOMALY, feedback: "YES" };
    expect(lines(FEEDBACK, input, await installedAnomalyReply(anomalyRaw()))).toEqual([
      "Account: prod",
      "Cloud: aws",
      "Found in: Service: AmazonEC2",
      "Starts: 2027-01-04",
      "Status: active",
      "Cost: 900.5",
      "Cost due to the anomaly: 412.25",
      "Feedback so far: NO (2027-01-05T10:00:00Z)",
    ]);
    const none = await installedAnomalyReply(anomalyRaw({ costAnomalyFeedback: [] }));
    expect(lines(FEEDBACK, input, none).at(-1)).toBe("Feedback so far: (none)");
  });

  test("CloudHealth: what a sparse reply leaves out is said, never guessed", () => {
    const input = { anomalyId: ANOMALY, feedback: "YES" };
    expect(lines(FEEDBACK, input, { id: ANOMALY, accountId: "123" })).toEqual([
      "Account: 123",
      "Feedback so far: (unknown)",
    ]);
    const sparse = {
      id: ANOMALY,
      dimensions: [{ name: "Region" }, { value: "x" }],
      feedback: [{}, { feedback: "NO" }],
    };
    expect(lines(FEEDBACK, input, sparse)).toEqual([
      "Found in: Region: ?, ?: x",
      "Feedback so far: (unknown), NO",
    ]);
    const budget = { budgetId: CLOUDHEALTH_BUDGET, entries: [{ month: "2027-01", amount: 1 }] };
    const amounts = (entries: unknown) =>
      lines("cloudhealth_budget_update", budget, { id: CLOUDHEALTH_BUDGET, entries }).slice(-2);
    const unread = "Amounts to set: 2027-01: (unknown: not all stored amounts were read) -> 1";
    expect(amounts(undefined)).toEqual([
      unread,
      "Other amounts, unchanged: 0 (and an unknown number not in the reply)",
    ]);
    expect(amounts([{ amount: 5 }])[0]).toBe(unread);
  });

  test("the recommendation, with its status and snooze date, old and new", async () => {
    const at = async (over: Record<string, unknown>, input: Record<string, unknown>) =>
      lines(
        STATUS,
        { recommendationId: RECOMMENDATION, ...input },
        (await installedFlexeraRecommendation(recommendationRaw(over))).reply(),
      );
    const snooze = await at({}, { status: "snoozed", snoozedUntil: "2027-03-01" });
    expect(snooze.slice(0, 3)).toEqual([
      "Recommendation: Resize an underused instance",
      "Status: active -> snoozed",
      "Snoozed until: (not snoozed) -> 2027-03-01",
    ]);
    const old = { status: "snoozed", snoozedTargetDate: "2027-02-01" };
    expect(await at(old, { status: "rejected" })).toContain("Snoozed until: 2027-02-01");
    // A date left on one that is not snoozed says nothing.
    const left = await at({ snoozedTargetDate: "2026-02-01" }, { status: "rejected" });
    expect(left.join("\n")).not.toContain("Snoozed until");
  });
});
