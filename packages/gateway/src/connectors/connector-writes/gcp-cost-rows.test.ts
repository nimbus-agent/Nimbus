// The GCP cost writes (`@nimbus-dev/connectors` 0.30.0): their rows (waves, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The readers are tested in `gcp-cost-readers.test.ts`, the reversibility in
// `gcp-cost-reversibility.test.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { installedConnectorsPackageRoot } from "../testing/connector-write-registrations.ts";
import {
  ACCOUNT,
  BUDGET,
  BUDGET_CREATE,
  BUDGET_DELETE,
  BUDGET_UPDATE,
  BUDGETS,
  IDS,
  MARK_CLAIMED,
  MARK_DISMISSED,
  MARKS,
  OTHER_BUDGET,
  RECOMMENDATION,
  rowOf,
} from "../testing/gcp-cost-fixtures.ts";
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

const isBudget = (id: string): boolean => (BUDGETS as readonly string[]).includes(id);

describe("GCP cost writes: the rows", () => {
  test("the three budget rows are Wave 4 and the four marks Wave 3; mesh rows under frozen HITL types named by the connector's mutates", () => {
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(isBudget(id) ? 4 : 3);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("gcp");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      // The budget tools carry `mutates:` in their config; the marks through `markWrite("...")`.
      expect(installedRegistration(id, "gcp"), id).toMatch(
        new RegExp(`(?:mutates: |markWrite\\()"${r.actionType.replaceAll(".", "\\.")}"`),
      );
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the budget create has no reader and is never offered to the model; every other row is offered", () => {
    expect(rowOf(BUDGET_CREATE).before).toBeUndefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(BUDGET_CREATE)).toBe(true);
    expect(MODEL_NEVER_OFFERED_REASONS[BUDGET_CREATE]).toMatch(/nothing exists yet to read/);
    expect(isModelOfferableRow(rowOf(BUDGET_CREATE))).toBe(false);
    for (const id of [BUDGET_UPDATE, BUDGET_DELETE, ...MARKS]) {
      expect(rowOf(id).before, id).toBeDefined();
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("each budget row confirms on the whole resource name, or the create on its display name; the marks have no confirm", () => {
    expect(
      renderConfirmText(rowOf(BUDGET_CREATE), {
        billingAccountId: ACCOUNT,
        displayName: "team monthly",
      }),
    ).toEqual({ ok: true, text: "gcp/create budget team monthly" });
    expect(renderConfirmText(rowOf(BUDGET_UPDATE), { budget: BUDGET })).toEqual({
      ok: true,
      text: `gcp/update budget ${BUDGET}`,
    });
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budget: BUDGET })).toEqual({
      ok: true,
      text: `gcp/delete budget ${BUDGET}`,
    });
    // Two budgets differ only in their id's head: the whole name is typed, never a tail.
    expect(renderConfirmText(rowOf(BUDGET_DELETE), { budget: OTHER_BUDGET })).toEqual({
      ok: true,
      text: `gcp/delete budget ${OTHER_BUDGET}`,
    });
    for (const id of MARKS) expect(rowOf(id).confirm, id).toBeUndefined();
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    const costTools = stripComments(
      readFileSync(
        join(installedConnectorsPackageRoot(), "connectors", "gcp", "src", "cost-tools.ts"),
        "utf8",
      ),
    );
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const registration = installedRegistration(id, "gcp");
      // Three marks share one named schema; the others declare theirs in the call.
      const keys = registration.includes("withMetadata")
        ? objectKeysAt(costTools, "const withMetadata = z.object(")
        : objectKeysAt(registration, "z.object(");
      const named = [...previewTemplateKeys(t)];
      expect(keys.length, id).toBeGreaterThan(0);
      for (const k of keys) expect(named, `${id}.${k}`).toContain(k);
      // A shorthand key (`billingAccountId,`) has no colon; the registration names it in its schema.
      for (const k of named) expect(registration, `${id}.${k}`).toContain(k);
    }
    expect(objectKeysAt(costTools, "const withMetadata = z.object(")).toEqual([
      "recommendation",
      "stateMetadata",
    ]);
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("GCP cost writes: the typed previews", () => {
  test("golden lines: a budget create", () => {
    expect(
      previewLines(BUDGET_CREATE, {
        billingAccountId: ACCOUNT,
        displayName: "team monthly",
        amount: 500,
        currency: "USD",
        thresholds: [{ percent: 80 }],
      }),
    ).toEqual([
      "Service: gcp",
      "Credential: personal",
      `Target:  billingAccounts/${ACCOUNT}`,
      `Create GCP budget team monthly on billing account ${ACCOUNT}`,
      "",
      "  Limit: 500",
      '  Currency: "USD"',
      "  Limit is last period's spend: (not set)",
      "  Period: (not set: MONTH, unless a custom period is set)",
      "  Custom period: (not set)",
      "  Projects: (not set: every project on the account)",
      '  Alert thresholds: [{"percent":80}]',
      "  Notification channels: (not set)",
    ]);
  });

  test("golden lines: a budget update that sets only the amount", () => {
    expect(previewLines(BUDGET_UPDATE, { budget: BUDGET, amount: 750 })).toEqual([
      "Service: gcp",
      "Credential: personal",
      `Target:  ${BUDGET}`,
      `Change GCP budget ${BUDGET}`,
      "",
      "  New display name: (not set: unchanged)",
      "  New limit: 750",
      "  Currency of the new limit: (not set: the budget's)",
      "  New alert thresholds: (not set: unchanged; if given they replace all of the budget's thresholds)",
      "  New notification channels: (not set: unchanged; [] removes them)",
    ]);
  });

  test("golden lines: a claim with metadata, and a dismissal", () => {
    expect(
      previewLines(MARK_CLAIMED, {
        recommendation: RECOMMENDATION,
        stateMetadata: { ticket: "OPS-12" },
      }),
    ).toEqual([
      "Service: gcp",
      "Credential: personal",
      `Target:  ${RECOMMENDATION}`,
      `Mark GCP recommendation ${RECOMMENDATION} CLAIMED (you are acting on it); it cannot be set back to ACTIVE`,
      "",
      '  Stored with the state: {"ticket":"OPS-12"}',
    ]);
    expect(previewLines(MARK_DISMISSED, { recommendation: RECOMMENDATION })).toEqual([
      "Service: gcp",
      "Credential: personal",
      `Target:  ${RECOMMENDATION}`,
      `Mark GCP recommendation ${RECOMMENDATION} DISMISSED (it will not be acted on); it cannot be set back to ACTIVE`,
      "",
    ]);
  });
});
