// The AWS cost writes (`@nimbus-dev/connectors` 0.28.0): their rows (waves, HITL types, offer,
// confirm), their drift keys against the installed connector's schemas and their typed previews.
// The readers are tested in `aws-cost-readers.test.ts`, the reversibility in
// `aws-cost-reversibility.test.ts`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  CHANGES,
  CREATES,
  IDS,
  MONITOR,
  OTHER_MONITOR,
  rowOf,
  SUBSCRIPTION,
  TAGS,
} from "../testing/aws-cost-fixtures.ts";
import { installedConnectorsPackageRoot } from "../testing/connector-write-registrations.ts";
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

const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => a.localeCompare(b));

describe("AWS cost writes: the rows", () => {
  test("nine Wave 4 rows and the tag update at Wave 3; mesh rows under frozen HITL types named by the connector's mutates", () => {
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(id === TAGS ? 3 : 4);
      expect(r.transport, id).toBe("mesh");
      expect(serviceOf(r.actionType), id).toBe("aws");
      expect(HITL_REQUIRED.has(r.actionType), id).toBe(true);
      expect(installedRegistration(id, "aws"), id).toContain(`mutates: "${r.actionType}"`);
      expect(r.bound, id).toBeUndefined();
    }
  });

  test("the creates have no reader and are never offered to the model; every other row is offered", () => {
    for (const id of CREATES) {
      expect(rowOf(id).before, id).toBeUndefined();
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(true);
      expect(MODEL_NEVER_OFFERED_REASONS[id], id).toMatch(/nothing exists yet to read/);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(false);
    }
    for (const id of [...CHANGES, TAGS]) {
      expect(rowOf(id).before, id).toBeDefined();
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(false);
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("each Wave 4 row confirms on the whole name or ARN; the tag update has no confirm", () => {
    const cases: readonly [string, Record<string, unknown>, string][] = [
      ["aws_budget_create", { name: "team-monthly" }, "aws/create budget team-monthly"],
      ["aws_budget_update", { name: "team-monthly" }, "aws/update budget team-monthly"],
      ["aws_budget_delete", { name: "team-monthly" }, "aws/delete budget team-monthly"],
      ["aws_cost_anomaly_monitor_create", { name: "services" }, "aws/create monitor services"],
      [
        "aws_cost_anomaly_monitor_update",
        { monitorArn: MONITOR, name: "x" },
        `aws/rename monitor ${MONITOR}`,
      ],
      ["aws_cost_anomaly_monitor_delete", { monitorArn: MONITOR }, `aws/delete monitor ${MONITOR}`],
      ["aws_cost_anomaly_subscription_create", { name: "digest" }, "aws/subscribe digest"],
      [
        "aws_cost_anomaly_subscription_update",
        { subscriptionArn: SUBSCRIPTION },
        `aws/update subscription ${SUBSCRIPTION}`,
      ],
      [
        "aws_cost_anomaly_subscription_delete",
        { subscriptionArn: SUBSCRIPTION },
        `aws/delete subscription ${SUBSCRIPTION}`,
      ],
    ];
    expect(cases.map(([id]) => id).sort()).toEqual([...CREATES, ...CHANGES].sort());
    for (const [id, input, text] of cases) {
      expect(renderConfirmText(rowOf(id), input), id).toEqual({ ok: true, text });
    }
    expect(rowOf(TAGS).confirm).toBeUndefined();
    // Two monitors differ only in their ARN's tail: the whole ARN is typed, never a tail.
    expect(
      renderConfirmText(rowOf("aws_cost_anomaly_monitor_delete"), { monitorArn: OTHER_MONITOR }),
    ).toEqual({
      ok: true,
      text: `aws/delete monitor ${OTHER_MONITOR}`,
    });
  });

  test("each template's keys are exactly the installed connector's schema keys", () => {
    const costTools = stripComments(
      readFileSync(
        join(installedConnectorsPackageRoot(), "connectors", "aws", "src", "cost-tools.ts"),
        "utf8",
      ),
    );
    for (const id of IDS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      const keys =
        id === "aws_cost_anomaly_subscription_update"
          ? objectKeysAt(costTools, "const subscriptionChange = z.object(")
          : objectKeysAt(installedRegistration(id, "aws"), "z.object(");
      // A shorthand key (`monitorArn,`) has no colon; the registration names it in its schema.
      const named = sorted(previewTemplateKeys(t));
      for (const k of keys) expect(named, id).toContain(k);
      for (const k of named) expect(installedRegistration(id, "aws"), `${id}.${k}`).toContain(k);
    }
    expect(objectKeysAt(costTools, "const subscriptionChange = z.object(")).toContain(
      "thresholdPercent",
    );
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of IDS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});

describe("AWS cost writes: the typed previews", () => {
  test("golden lines: a budget create with no alerts", () => {
    expect(
      previewLines("aws_budget_create", {
        name: "team-monthly",
        amount: 500,
        currency: "USD",
        timeUnit: "MONTHLY",
      }),
    ).toEqual([
      "Service: aws",
      "Credential: personal",
      "Target:  team-monthly",
      "Create AWS budget team-monthly: a limit of 500 USD",
      "",
      "  Limit: 500",
      '  Currency: "USD"',
      '  Period: "MONTHLY"',
      "  Alerts: (not set: no alerts)",
    ]);
  });

  test("golden lines: a subscription update that sets only a threshold", () => {
    expect(
      previewLines("aws_cost_anomaly_subscription_update", {
        subscriptionArn: SUBSCRIPTION,
        thresholdPercent: 20,
      }),
    ).toEqual([
      "Service: aws",
      "Credential: personal",
      `Target:  ${SUBSCRIPTION}`,
      `Change Cost Explorer anomaly subscription ${SUBSCRIPTION}`,
      "",
      "  New name: (not set: unchanged)",
      "  New frequency: (not set: unchanged)",
      "  New monitors: (not set: unchanged)",
      "  New emails: (not set: unchanged)",
      "  New SNS topic: (not set: unchanged)",
      "  New threshold (amount): (not set: unchanged if neither threshold part is given, else removed: a new threshold replaces the old one whole)",
      "  New threshold (% of expected): 20",
    ]);
  });

  test("golden lines: a tag update", () => {
    expect(
      previewLines(TAGS, {
        tags: [
          { key: "team", status: "Active" },
          { key: "env", status: "Inactive" },
        ],
      }),
    ).toEqual([
      "Service: aws",
      "Credential: personal",
      "Target:  cost-allocation tags",
      "Set the status of AWS cost-allocation tag keys",
      "",
      '  Keys and their new status: [{"key":"team","status":"Active"},{"key":"env","status":"Inactive"}]',
    ]);
  });
});
