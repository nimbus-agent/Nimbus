// The Azure cost writes (`@nimbus-dev/connectors` 0.29.0): their rows (waves, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The readers are tested in `azure-cost-readers.test.ts`, the reversibility in
// `azure-cost-reversibility.test.ts`.
import { describe, expect, test } from "bun:test";

import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  ADVISOR,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  BUDGETS,
  DISMISS,
  IDS,
  POSTPONE,
  REACTIVATE,
  RECOMMENDATION,
  rowOf,
  SCOPE,
} from "../testing/azure-cost-fixtures.ts";
import { renderConfirmText } from "./confirm.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { installedRegistration, objectKeysAt } from "./installed-schema-keys.test-helpers.ts";
import {
  isModelOfferableRow,
  MODEL_NEVER_OFFERED_REASONS,
  MODEL_NEVER_OFFERED_TOOL_IDS,
} from "./model-offerable.ts";
import { buildConnectorWritePreviewFrom, renderConnectorWritePreviewLines } from "./preview.ts";
import { previewTemplateKeys } from "./types.ts";

function previewLines(id: string, input: Record<string, unknown>): readonly string[] {
  const r = rowOf(id);
  const p = buildConnectorWritePreviewFrom(
    {
      type: r.actionType,
      origin: "model",
      payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), id), input },
    },
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${id}`);
  return renderConnectorWritePreviewLines(p);
}

describe("Azure cost writes: the rows", () => {
  test("the three budget rows are Wave 4 and the three Advisor rows Wave 3; mesh rows under frozen HITL types named by the connector's mutates", () => {
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(BUDGETS.includes(id as (typeof BUDGETS)[number]) ? 4 : 3);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("azure");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      // The budget tools carry `mutates:` in their config; the Advisor tools through `advisorWrite("...")`.
      expect(installedRegistration(id, "azure"), id).toMatch(
        new RegExp(`(?:mutates: |advisorWrite\\(arm, )"${r.actionType.replaceAll(".", "\\.")}"`),
      );
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the budget create has no reader and is never offered to the model; every other row is offered", () => {
    expect(rowOf(BUDGET_CREATE).before).toBeUndefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(BUDGET_CREATE)).toBe(true);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/nothing exists yet to read/);
    expect(isModelOfferableRow(rowOf(BUDGET_CREATE))).toBe(false);
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE, ...ADVISOR]) {
      expect(rowOf(id).before, id).toBeDefined();
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("each budget row confirms on the whole name; the Advisor rows have no confirm", () => {
    const cases: readonly [string, string][] = [
      [BUDGET_CREATE, "azure/create budget team-monthly"],
      [BUDGET_UPDATE, "azure/update budget team-monthly"],
      [BUDGET_DELETE, "azure/delete budget team-monthly"],
    ];
    for (const [id, text] of cases) {
      expect(renderConfirmText(rowOf(id), { scope: SCOPE, name: "team-monthly" }), id).toEqual({
        ok: true,
        text,
      });
    }
    for (const id of ADVISOR) expect(rowOf(id).confirm, id).toBeUndefined();
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const registration = installedRegistration(id, "azure");
      const keys = objectKeysAt(registration, "z.object(");
      const named = [...previewTemplateKeys(t)];
      for (const k of keys) expect(named, `${id}.${k}`).toContain(k);
      for (const k of named) expect(registration, `${id}.${k}`).toContain(k);
    }
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("Azure cost writes: the typed previews", () => {
  test("golden lines: a budget create", () => {
    expect(
      previewLines(BUDGET_CREATE, {
        scope: SCOPE,
        name: "team-monthly",
        amount: 500,
        startDate: "2026-12-01",
        alerts: [{ threshold: 80, contactEmails: ["ops@example.com"] }],
      }),
    ).toEqual([
      "Service: azure",
      "Credential: personal",
      `Target:  ${SCOPE}/team-monthly`,
      `Create Azure budget team-monthly at ${SCOPE}: a limit of 500`,
      "",
      "  Limit (in the billing currency): 500",
      "  Period: (not set: Monthly)",
      '  Starts: "2026-12-01"',
      "  Ends: (not set: ten years after the start)",
      '  Alerts: [{"threshold":80,"contactEmails":["ops@example.com"]}]',
    ]);
  });

  test("golden lines: a budget update that sets only the amount", () => {
    expect(
      previewLines(BUDGET_UPDATE, { scope: SCOPE, name: "team-monthly", amount: 750 }),
    ).toEqual([
      "Service: azure",
      "Credential: personal",
      `Target:  ${SCOPE}/team-monthly`,
      `Change Azure budget team-monthly at ${SCOPE}`,
      "",
      "  New limit (in the billing currency): 750",
      "  New period: (not set: unchanged)",
      "  New end date: (not set: unchanged)",
      "  New alerts: (not set: unchanged; if given they replace all of the budget's alerts)",
    ]);
  });

  test("golden lines: a postponement and a dismissal", () => {
    expect(previewLines(POSTPONE, { id: RECOMMENDATION, days: 30 })).toEqual([
      "Service: azure",
      "Credential: personal",
      `Target:  ${RECOMMENDATION}`,
      `Postpone Azure Advisor recommendation ${RECOMMENDATION} for 30 days: Advisor hides it until then`,
      "",
      "  Days: 30",
    ]);
    expect(previewLines(DISMISS, { id: RECOMMENDATION })).toEqual([
      "Service: azure",
      "Credential: personal",
      `Target:  ${RECOMMENDATION}`,
      `Dismiss Azure Advisor recommendation ${RECOMMENDATION} until it is reactivated`,
      "",
    ]);
    expect(previewLines(REACTIVATE, { id: RECOMMENDATION })[3]).toBe(
      `Reactivate Azure Advisor recommendation ${RECOMMENDATION}: every postponement and dismissal of it is removed`,
    );
  });
});
