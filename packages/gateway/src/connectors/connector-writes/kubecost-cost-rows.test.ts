// The Kubecost budget writes (`@nimbus-dev/connectors` 0.32.0): their rows (wave, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The reader is tested in `kubecost-cost-readers.test.ts`, the reversibility in
// `kubecost-cost-reversibility.test.ts`.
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
} from "../testing/kubecost-cost-fixtures.ts";
import { renderConfirmText } from "./confirm.ts";
import { isCredentialLikePlaceholder } from "./confirm-template.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import {
  installedRegistration,
  installedToolsSource,
  objectKeysAt,
} from "./installed-schema-keys.test-helpers.ts";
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

describe("Kubecost budget writes: the rows", () => {
  test("the three rows are Wave 4 mesh rows under frozen HITL types named by the connector's mutates", () => {
    expect(CONNECTOR_WRITE_ROWS.filter((r) => serviceOf(r.actionType) === "kubecost")).toHaveLength(
      3,
    );
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(4);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("kubecost");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      expect(installedRegistration(id, "kubecost"), id).toContain(`mutates: "${r.actionType}"`);
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the create has no reader and is never offered to the model; the update and delete are offered", () => {
    expect(rowOf(BUDGET_CREATE).before).toBeUndefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(BUDGET_CREATE)).toBe(true);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/nothing exists yet to read/);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/connectors 0\.32\.0 ruling/);
    expect(isModelOfferableRow(rowOf(BUDGET_CREATE))).toBe(false);
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE]) {
      expect(rowOf(id).before?.tool, id).toBe("kubecost_budget_get");
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("the update and delete confirm on the whole budget id, the create on its name", () => {
    expect(renderConfirmText(rowOf(BUDGET_CREATE), { name: "payments monthly" })).toEqual({
      ok: true,
      text: "kubecost/create budget payments monthly",
    });
    expect(renderConfirmText(rowOf(BUDGET_UPDATE), { budgetId: BUDGET })).toEqual({
      ok: true,
      text: `kubecost/update budget ${BUDGET}`,
    });
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetId: BUDGET })).toEqual({
      ok: true,
      text: `kubecost/delete budget ${BUDGET}`,
    });
    // Two ids differ only in their head: the whole id is typed, never a tail.
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetId: OTHER_BUDGET })).toEqual({
      ok: true,
      text: `kubecost/delete budget ${OTHER_BUDGET}`,
    });
  });

  test("no confirm placeholder needs a credential-name exemption, and the id is schema-bounded", () => {
    for (const id of IDS) {
      for (const name of ["name", "budgetId"]) {
        expect(isCredentialLikePlaceholder(id, name), `${id}.${name}`).toBe(false);
      }
    }
    // The id reaches the confirm text and the reader; the connector takes it only in this form.
    expect(installedToolsSource("kubecost")).toContain("BUDGET_ID = /^[A-Za-z0-9_-]{1,128}$/");
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const registration = installedRegistration(id, "kubecost");
      const keys = objectKeysAt(registration, "z.object(");
      const named = [...previewTemplateKeys(t)];
      expect(keys.length, id).toBeGreaterThan(0);
      for (const k of keys) expect(named, `${id}.${k}`).toContain(k);
      for (const k of named) expect(keys, `${id}.${k}`).toContain(k);
    }
    expect(objectKeysAt(installedRegistration(BUDGET_UPDATE, "kubecost"), "z.object(")).toEqual([
      "budgetId",
      "name",
      "values",
      "interval",
      "intervalDay",
      "spendLimit",
    ]);
  });

  test("the update reader reads every key the update can change", () => {
    expect(rowOf(BUDGET_UPDATE).before?.argKeys).toEqual([
      "budgetId",
      "name",
      "values",
      "interval",
      "intervalDay",
      "spendLimit",
    ]);
    expect(rowOf(BUDGET_DELETE).before?.argKeys).toEqual(["budgetId"]);
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("Kubecost budget writes: the typed previews", () => {
  test("golden lines: a create", () => {
    expect(
      previewLines(BUDGET_CREATE, {
        name: "payments monthly",
        budgetType: "allocations",
        values: { namespace: ["payments"] },
        interval: "monthly",
        intervalDay: 1,
        spendLimit: 400,
      }),
    ).toEqual([
      "Service: kubecost",
      "Credential: personal",
      "Target:  payments monthly",
      "Create Kubecost budget payments monthly",
      "",
      '  Type: "allocations"',
      '  Covers: {"namespace":["payments"]}',
      '  Resets: "monthly"',
      "  Reset day: 1",
      "  Spend limit: 400",
    ]);
  });

  test("golden lines: an update that sets only the spend limit", () => {
    expect(previewLines(BUDGET_UPDATE, { budgetId: BUDGET, spendLimit: 600 })).toEqual([
      "Service: kubecost",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Change Kubecost budget ${BUDGET}`,
      "",
      "  New name: (not set: unchanged)",
      "  New coverage: (not set: unchanged; if given it replaces everything the budget covers)",
      "  New interval: (not set: unchanged)",
      "  New reset day: (not set: unchanged)",
      "  New spend limit: 600",
    ]);
  });

  test("golden lines: a delete", () => {
    expect(previewLines(BUDGET_DELETE, { budgetId: BUDGET })).toEqual([
      "Service: kubecost",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Delete Kubecost budget ${BUDGET}, with its alert actions`,
      "",
    ]);
  });
});
