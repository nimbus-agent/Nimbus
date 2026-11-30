import { describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { consentDetailsLines } from "./executor/consent-details.ts";
import { consentDisplayPayload, NO_POLICY_OVERLAY, ToolExecutor } from "./executor.ts";
import type { PlannedAction } from "./types.ts";

/**
 * `extension.install` with a dependency plan: the rendered plan (`planText`) is the prompt body,
 * printed after the Details line and never inside it, and it never reaches the audit row.
 */

const PLAN_TEXT = [
  "This install adds 2 packages:",
  "  com.example.dep@1.2.0 (com.example.tool needs ^1.0.0) — registry main",
  "All packages together: network: none · read: none · write: none",
].join("\n");

const BASE_PAYLOAD = { id: "com.example.tool", version: "1.0.0", sourceRegistry: "main" };

function capture(): {
  prompts: string[];
  details: Array<Record<string, unknown> | undefined>;
  auditJson: string[];
  exec: ToolExecutor;
} {
  const prompts: string[] = [];
  const details: Array<Record<string, unknown> | undefined> = [];
  const auditJson: string[] = [];
  const exec = new ToolExecutor(
    {
      requestApproval: async (prompt: string, d?: Record<string, unknown>) => {
        prompts.push(prompt);
        details.push(d);
        return { approved: false, answerSource: "human" as const };
      },
    },
    { recordAudit: (row: { actionJson: string }) => auditJson.push(row.actionJson) },
    { dispatch: async () => ({}) },
    undefined,
    NULL_EGRESS_SINK,
    NO_POLICY_OVERLAY,
  );
  return { prompts, details, auditJson, exec };
}

describe("extension.install consent with a plan", () => {
  test("planText is printed after Details and not inside it", async () => {
    const h = capture();
    const action: PlannedAction = {
      type: "extension.install",
      payload: { ...BASE_PAYLOAD, planText: PLAN_TEXT },
    };
    await h.exec.execute(action);
    expect(h.prompts[0]).toBe(
      `Action requires your approval\n\nType: extension.install\n\n${consentDetailsLines(BASE_PAYLOAD).join("\n")}\n\n${PLAN_TEXT}`,
    );
    expect(JSON.stringify(h.details[0])).not.toContain("planText");
    expect(consentDisplayPayload(action)).toEqual(BASE_PAYLOAD);
    expect(h.auditJson).toHaveLength(1);
    expect(h.auditJson[0]).not.toContain("planText");
    expect(h.auditJson[0]).not.toContain("This install adds");
    expect(h.auditJson[0]).toContain("com.example.tool");
  });

  test("a request without planText prints exactly as before", async () => {
    const h = capture();
    await h.exec.execute({ type: "extension.install", payload: BASE_PAYLOAD });
    expect(h.prompts[0]).toBe(
      `Action requires your approval\n\nType: extension.install\n\n${consentDetailsLines(BASE_PAYLOAD).join("\n")}`,
    );
  });

  test("a non-string planText stays in the Details line", async () => {
    const h = capture();
    await h.exec.execute({ type: "extension.install", payload: { ...BASE_PAYLOAD, planText: 5 } });
    expect(h.prompts[0]).toContain("planText: 5");
  });
});

describe("extension.install consent with a Needs block", () => {
  const REQS = [
    {
      connector: "github",
      state: "not_connected",
      owner: { kind: "bundled" },
      fix: ["nimbus connector auth github --token <token>"],
      interactive: false,
      requiredBy: ["com.example.tool"],
    },
  ];
  const NEEDS =
    "Needs:\n  github: not connected — run: nimbus connector auth github --token <token>";

  test("connectorRequirements is shown once, as the Needs block, and kept in the audit row", async () => {
    const h = capture();
    const action: PlannedAction = {
      type: "extension.install",
      payload: { ...BASE_PAYLOAD, connectorRequirements: REQS, planText: NEEDS },
    };
    await h.exec.execute(action);
    expect(consentDisplayPayload(action)).toEqual(BASE_PAYLOAD);
    expect(h.prompts[0]).toBe(
      `Action requires your approval\n\nType: extension.install\n\n${consentDetailsLines(BASE_PAYLOAD).join("\n")}\n\n${NEEDS}`,
    );
    expect(JSON.stringify(h.details[0])).not.toContain("connectorRequirements");
    expect(h.auditJson).toHaveLength(1);
    expect(h.auditJson[0]).toContain('"connectorRequirements"');
    expect(h.auditJson[0]).not.toContain("planText");
  });

  test("without planText, connectorRequirements stays in the Details line", async () => {
    const h = capture();
    await h.exec.execute({
      type: "extension.install",
      payload: { ...BASE_PAYLOAD, connectorRequirements: [] },
    });
    expect(h.prompts[0]).toContain("connectorRequirements: []");
  });
});
