/**
 * Phase 28 AD4 (Tasks 1 and 2): an outside agent's action names the door and the proposer in BOTH
 * ledgers. The audit row's projection comes first and survives the 4 KiB cap; the before-state
 * read, the prepare read and the change-set discard of the same run name the same capture; the
 * egress row's `source_id` is `agent:<captureId>` and the client's label never enters a hashed
 * field; a malformed capture id throws before EITHER row is written; and a non-agent action
 * writes byte-identical rows to what it wrote before this change.
 */
import { describe, expect, test } from "bun:test";
import {
  agentAction,
  INPUT,
  prefixOf,
  proposerOf,
  setupExecutorAgentProofTests,
} from "./testing/executor.agent-proof.test-helpers.ts";

const { rig, auditRows, egressRows } = setupExecutorAgentProofTests();

describe("Task 1 - the audit row's proposer projection", () => {
  test("the row holds door, captureId, label and labelSource, in that order, before the payload", async () => {
    const { exec } = rig();
    expect((await exec.execute(agentAction())).status).toBe("ok");
    const [row] = auditRows();
    expect(
      row?.action_json.startsWith(prefixOf("jira.issue.create", proposerOf("claude-desktop"))),
    ).toBe(true);
    const parsed = JSON.parse(row?.action_json ?? "{}") as { action: Record<string, unknown> };
    expect(Object.keys(parsed.action)).toEqual(["type", "proposer", "origin", "payload"]);
    expect(Object.keys(parsed.action["proposer"] as object)).toEqual([
      "door",
      "captureId",
      "label",
      "labelSource",
    ]);
    // The agent's summary stays out of the chain; only the label joined the projection.
    expect(row?.action_json).not.toContain("SUMMARY-MARKER");
  });

  test("a null label is recorded as null (never the word 'unlabelled')", async () => {
    const { exec } = rig();
    await exec.execute(agentAction("jira.issue.create", "jira_issue_create", INPUT, null));
    expect(auditRows()[0]?.action_json).toContain('"label":null,"labelSource":"declared"');
  });

  test("a 100-unit label of quotes, backslashes and astral characters plus a 5,000-unit input still leaves the capture id and label readable in the cut row", async () => {
    const astral = String.fromCodePoint(0x1f600);
    const label = `${'"\\'.repeat(20)}${astral.repeat(30)}`;
    expect(label).toHaveLength(100);
    const { exec } = rig();
    await exec.execute(
      agentAction(
        "jira.issue.create",
        "jira_issue_create",
        { ...INPUT, body: "y".repeat(5000) },
        label,
      ),
    );
    const json = auditRows()[0]?.action_json ?? "";
    expect(json.endsWith("…[truncated]")).toBe(true);
    expect(json.startsWith(prefixOf("jira.issue.create", proposerOf(label)))).toBe(true);
  });

  test("a model-origin action and an owner action write the same rows as before this change", async () => {
    for (const origin of [undefined, "model"] as const) {
      const { exec } = rig();
      await exec.execute({
        type: "jira.issue.create",
        ...(origin === undefined ? {} : { origin }),
        payload: { mcpToolId: "jira_issue_create", input: INPUT },
      });
    }
    const input = '"input":{"projectKey":"[REDACTED]","summary":"Fix login"}';
    const payload = `"payload":{"mcpToolId":"jira_issue_create",${input}}`;
    expect(auditRows().map((r) => r.action_json)).toEqual([
      `{"action":{"type":"jira.issue.create",${payload}},"answerSource":"human"}`,
      `{"action":{"type":"jira.issue.create","origin":"model",${payload}},"answerSource":"human"}`,
    ]);
    expect(auditRows().every((r) => r.session_id === null)).toBe(true);
    const summary = `{"mcpToolId":"jira_issue_create",${input}}`;
    expect(egressRows()).toEqual([
      {
        source_type: "task",
        source_id: null,
        method: "jira.issue.create",
        payload_summary: summary,
        hitl_status: "approved",
        result_status: "authorized",
      },
      {
        source_type: "task",
        source_id: null,
        method: "jira.issue.create",
        payload_summary: summary,
        hitl_status: "approved",
        result_status: "authorized",
      },
    ]);
  });
});
