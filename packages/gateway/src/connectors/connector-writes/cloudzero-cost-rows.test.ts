// The CloudZero writes (`@nimbus-dev/connectors` 0.33.0): their rows (wave, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The readers are tested in `cloudzero-cost-readers.test.ts`, the reversibility in
// `cloudzero-cost-reversibility.test.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_IDS,
  BUDGET_UPDATE,
  IDS,
  INSIGHT,
  INSIGHT_UPDATE,
  OTHER_BUDGET,
  RECOMMENDATION,
  RECOMMENDATION_UPDATE,
  rowOf,
  STATUS_IDS,
  VIEW,
} from "../testing/cloudzero-cost-fixtures.ts";
import { installedConnectorsPackageRoot } from "../testing/connector-write-registrations.ts";
import { renderConfirmText } from "./confirm.ts";
import { isCredentialLikePlaceholder } from "./confirm-template.ts";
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

/** The installed connector's `client.ts`, where its id form is declared. */
const installedClientSource = (): string =>
  readFileSync(
    join(installedConnectorsPackageRoot(), "connectors", "cloudzero", "src", "client.ts"),
    "utf8",
  );

describe("CloudZero writes: the rows", () => {
  test("five mesh rows under frozen HITL types named by the connector's mutates: the budgets Wave 4, the statuses Wave 3", () => {
    expect(
      CONNECTOR_WRITE_ROWS.filter((r) => serviceOf(r.actionType) === "cloudzero").map(
        (r) => r.toolId,
      ),
    ).toEqual([...IDS]);
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe((BUDGET_IDS as readonly string[]).includes(id) ? 4 : 3);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("cloudzero");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      expect(installedRegistration(id, "cloudzero"), id).toContain(`mutates: "${r.actionType}"`);
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the budget create has no reader and is never offered to the model; every other row is offered", () => {
    expect(rowOf(BUDGET_CREATE).before).toBeUndefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(BUDGET_CREATE)).toBe(true);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/nothing exists yet to read/);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/connectors 0\.33\.0 ruling/);
    expect(isModelOfferableRow(rowOf(BUDGET_CREATE))).toBe(false);
    const readers: Record<string, string> = {
      [BUDGET_UPDATE]: "cloudzero_budget_get",
      [BUDGET_DELETE]: "cloudzero_budget_get",
      [INSIGHT_UPDATE]: "cloudzero_insight_get",
      [RECOMMENDATION_UPDATE]: "cloudzero_recommendation_get",
    };
    for (const [id, tool] of Object.entries(readers)) {
      expect(rowOf(id).before?.tool, id).toBe(tool);
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("the budget update and delete confirm on the whole budget id, the create on its name; the statuses have no confirm", () => {
    expect(renderConfirmText(rowOf(BUDGET_CREATE), { name: "payments monthly" })).toEqual({
      ok: true,
      text: "cloudzero/create budget payments monthly",
    });
    expect(renderConfirmText(rowOf(BUDGET_UPDATE), { budgetId: BUDGET })).toEqual({
      ok: true,
      text: `cloudzero/update budget ${BUDGET}`,
    });
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetId: BUDGET })).toEqual({
      ok: true,
      text: `cloudzero/delete budget ${BUDGET}`,
    });
    // Two ids differ only in their head: the whole id is typed, never a tail.
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetId: OTHER_BUDGET })).toEqual({
      ok: true,
      text: `cloudzero/delete budget ${OTHER_BUDGET}`,
    });
    // The connector's id form allows `.` and `:`; such an id is typed whole too.
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budgetId: "bdg:2027.q1" })).toEqual({
      ok: true,
      text: "cloudzero/delete budget bdg:2027.q1",
    });
    for (const id of STATUS_IDS) expect(rowOf(id).confirm, id).toBeUndefined();
  });

  test("no confirm placeholder needs a credential-name exemption, and the id is schema-bounded", () => {
    for (const id of BUDGET_IDS) {
      for (const name of ["name", "budgetId"]) {
        expect(isCredentialLikePlaceholder(id, name), `${id}.${name}`).toBe(false);
      }
    }
    // The id reaches the confirm text and the readers; the connector takes it only in this form.
    expect(installedClientSource()).toContain("export const ID = /^[A-Za-z0-9_.:-]{1,128}$/;");
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const keys = objectKeysAt(installedRegistration(id, "cloudzero"), "z.object(");
      const named = [...previewTemplateKeys(t)];
      expect(keys.length, id).toBeGreaterThan(0);
      for (const k of keys) expect(named, `${id}.${k}`).toContain(k);
      for (const k of named) expect(keys, `${id}.${k}`).toContain(k);
    }
    expect(objectKeysAt(installedRegistration(BUDGET_UPDATE, "cloudzero"), "z.object(")).toEqual([
      "budgetId",
      "name",
      "viewId",
      "monthlyLimits",
      "alerts",
    ]);
  });

  test("each reader reads the id and every key whose new value it shows", () => {
    expect(rowOf(BUDGET_UPDATE).before?.argKeys).toEqual([
      "budgetId",
      "name",
      "viewId",
      "monthlyLimits",
      "alerts",
    ]);
    expect(rowOf(BUDGET_DELETE).before?.argKeys).toEqual(["budgetId"]);
    expect(rowOf(INSIGHT_UPDATE).before?.argKeys).toEqual(["insightId", "status"]);
    expect(rowOf(RECOMMENDATION_UPDATE).before?.argKeys).toEqual(["recommendationId", "status"]);
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("CloudZero writes: the typed previews", () => {
  test("golden lines: a budget create", () => {
    expect(
      previewLines(BUDGET_CREATE, {
        name: "payments monthly",
        viewId: VIEW,
        monthlyLimits: [{ month: "2027-01", amount: 1000 }],
        alerts: [{ percent: 80, enabled: true }],
      }),
    ).toEqual([
      "Service: cloudzero",
      "Credential: personal",
      "Target:  payments monthly",
      `Create CloudZero budget payments monthly on view ${VIEW}`,
      "",
      '  Monthly limits (whole units of the billing currency): [{"month":"2027-01","amount":1000}]',
      `  Alerts (an enabled alert emails and messages the view's alert recipients at that percent of the month's limit): [{"percent":80,"enabled":true}]`,
    ]);
  });

  test("golden lines: a budget update that sets only one month", () => {
    expect(
      previewLines(BUDGET_UPDATE, {
        budgetId: BUDGET,
        monthlyLimits: [{ month: "2027-02", amount: 1500 }],
      }),
    ).toEqual([
      "Service: cloudzero",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Change CloudZero budget ${BUDGET}`,
      "",
      "  New name: (not set: unchanged)",
      "  Move to view (its recipients then get the alerts): (not set: unchanged)",
      '  Monthly limits to set: [{"month":"2027-02","amount":1500}]',
      "  Alerts to set: (not set: unchanged; if given, each percent replaces the stored one and every other stays)",
    ]);
  });

  test("golden lines: a budget delete", () => {
    expect(previewLines(BUDGET_DELETE, { budgetId: BUDGET })).toEqual([
      "Service: cloudzero",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Delete CloudZero budget ${BUDGET}: CloudZero cannot restore it`,
      "",
    ]);
  });

  test("golden lines: the two status writes", () => {
    expect(previewLines(INSIGHT_UPDATE, { insightId: INSIGHT, status: "addressed" })).toEqual([
      "Service: cloudzero",
      "Credential: personal",
      `Target:  ${INSIGHT}`,
      `Set CloudZero insight ${INSIGHT} to addressed: the organization's status, seen by everyone in CloudZero`,
      "",
    ]);
    expect(
      previewLines(RECOMMENDATION_UPDATE, {
        recommendationId: RECOMMENDATION,
        status: "ignored",
        reason: "reserved capacity",
      }),
    ).toEqual([
      "Service: cloudzero",
      "Credential: personal",
      `Target:  ${RECOMMENDATION}`,
      `Set CloudZero recommendation ${RECOMMENDATION} to ignored: the organization's status, seen by everyone in CloudZero`,
      "",
      '  Reason (kept in CloudZero\'s activity log): "reserved capacity"',
    ]);
  });
});
