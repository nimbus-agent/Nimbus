// The Vantage budget writes (`@nimbus-dev/connectors` 0.31.0): their rows (wave, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The reader is tested in `vantage-cost-readers.test.ts`, the reversibility in
// `vantage-cost-reversibility.test.ts`.
import { describe, expect, test } from "bun:test";

import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  IDS,
  OTHER_BUDGET,
  rowOf,
  WORKSPACE,
} from "../testing/vantage-cost-fixtures.ts";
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

describe("Vantage budget writes: the rows", () => {
  test("the three rows are Wave 4 mesh rows under frozen HITL types named by the connector's mutates", () => {
    expect(CONNECTOR_WRITE_ROWS.filter((r) => serviceOf(r.actionType) === "vantage")).toHaveLength(
      3,
    );
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(4);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("vantage");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      expect(installedRegistration(id, "vantage"), id).toContain(`mutates: "${r.actionType}"`);
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the create has no reader and is never offered to the model; the update and delete are offered", () => {
    expect(rowOf(BUDGET_CREATE).before).toBeUndefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(BUDGET_CREATE)).toBe(true);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/nothing exists yet to read/);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/connectors 0\.31\.0 ruling/);
    expect(isModelOfferableRow(rowOf(BUDGET_CREATE))).toBe(false);
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(rowOf(id).before?.tool, id).toBe("vantage_budget_get");
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("the update and delete confirm on the whole budget token, the create on its name", () => {
    expect(renderConfirmText(rowOf(BUDGET_CREATE), { name: "team monthly", periods: [] })).toEqual({
      ok: true,
      text: "vantage/create budget team monthly",
    });
    expect(renderConfirmText(rowOf(BUDGET_UPDATE), { budgetToken: BUDGET })).toEqual({
      ok: true,
      text: `vantage/update budget ${BUDGET}`,
    });
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetToken: BUDGET })).toEqual({
      ok: true,
      text: `vantage/delete budget ${BUDGET}`,
    });
    // Two tokens differ only in their head: the whole token is typed, never a tail.
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetToken: OTHER_BUDGET })).toEqual({
      ok: true,
      text: `vantage/delete budget ${OTHER_BUDGET}`,
    });
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const registration = installedRegistration(id, "vantage");
      const keys = objectKeysAt(registration, "z.object(");
      const named = [...previewTemplateKeys(t)];
      expect(keys.length, id).toBeGreaterThan(0);
      for (const k of keys) expect(named, `${id}.${k}`).toContain(k);
      for (const k of named) expect(keys, `${id}.${k}`).toContain(k);
    }
    expect(objectKeysAt(installedRegistration(BUDGET_UPDATE, "vantage"), "z.object(")).toEqual([
      "budgetToken",
      "name",
      "costReportToken",
      "periods",
    ]);
  });

  test("the update reader reads every key the update can change", () => {
    expect(rowOf(BUDGET_UPDATE).before?.argKeys).toEqual([
      "budgetToken",
      "name",
      "costReportToken",
      "periods",
    ]);
    expect(rowOf(BUDGET_DELETE).before?.argKeys).toEqual(["budgetToken"]);
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("Vantage budget writes: the typed previews", () => {
  test("golden lines: a create", () => {
    expect(
      previewLines(BUDGET_CREATE, {
        name: "team monthly",
        workspaceToken: WORKSPACE,
        periods: [{ startDate: "2027-01-01", amount: 500 }],
      }),
    ).toEqual([
      "Service: vantage",
      "Credential: personal",
      "Target:  team monthly",
      "Create Vantage budget team monthly",
      "",
      `  Workspace: "${WORKSPACE}"`,
      "  Cost report: (not set)",
      "  Type: (not set: cost)",
      "  Usage unit: (not set)",
      '  Periods: [{"startDate":"2027-01-01","amount":500}]',
      "  Repeats: (not set: the periods do not repeat)",
    ]);
  });

  test("golden lines: an update that sets only the periods", () => {
    expect(
      previewLines(BUDGET_UPDATE, {
        budgetToken: BUDGET,
        periods: [{ startDate: "2027-01-01", endDate: null, amount: 750 }],
      }),
    ).toEqual([
      "Service: vantage",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Change Vantage budget ${BUDGET}`,
      "",
      "  New name: (not set: unchanged)",
      "  New cost report: (not set: unchanged)",
      '  New periods: [{"startDate":"2027-01-01","endDate":null,"amount":750}]',
    ]);
  });

  test("golden lines: a delete", () => {
    expect(previewLines(BUDGET_DELETE, { budgetToken: BUDGET })).toEqual([
      "Service: vantage",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Delete Vantage budget ${BUDGET}, with its periods and performance history`,
      "",
    ]);
  });
});
