/**
 * Customer-data guard (I67): a stand-in coming back through the executor. An outside-origin action
 * (the model, I53, or an outside agent through the door, I58, which also covers user-MCP `mcp_*`
 * calls, I42) whose payload carries `<customer-…-N>` is refused FIRST in the ordered gate checks,
 * through both `gate()` and `execute()`: no prompt, no dispatch, an audited rejection and a
 * blocked egress row. The owner's own actions are not refused by this check.
 */
import { describe, expect, test } from "bun:test";

import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import type { EgressEntry } from "../egress/egress-record.ts";
import { STAND_IN_REFUSAL } from "../guard/stand-ins.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "./executor.ts";
import type {
  AgentProposer,
  AuditSink,
  ConnectorDispatcher,
  ConsentChannel,
  PlannedAction,
} from "./types.ts";

const PROPOSER: AgentProposer = {
  door: "agent",
  captureId: "cap_0123456789abcdef0123456789abcdef",
  label: "agent",
  labelSource: "declared",
  summary: "reply to the customer",
  createdAt: 0,
  expiresAt: 60_000,
};

/** A real write row (Slack post), carrying a stand-in the agent was shown. */
const POST: PlannedAction = {
  type: "slack.message.post",
  origin: "agent",
  proposer: PROPOSER,
  payload: {
    mcpToolId: "slack_message_post",
    input: { channel: "C123", text: "to <customer-email-1>" },
  },
};

interface Harness {
  readonly exec: ToolExecutor;
  readonly prompts: string[];
  readonly audits: { actionType: string; hitlStatus: string; actionJson: string }[];
  readonly egress: EgressEntry[];
  readonly dispatched: PlannedAction[];
}

function harness(): Harness {
  const prompts: string[] = [];
  const audits: Harness["audits"] = [];
  const egress: EgressEntry[] = [];
  const dispatched: PlannedAction[] = [];
  const consent: ConsentChannel = {
    requestApproval: async (prompt) => {
      prompts.push(prompt);
      return { approved: true, answerSource: "human" as const };
    },
  };
  const audit: AuditSink = {
    recordAudit: (e) =>
      audits.push({ actionType: e.actionType, hitlStatus: e.hitlStatus, actionJson: e.actionJson }),
  };
  const connectors: ConnectorDispatcher = {
    dispatch: async (a) => {
      dispatched.push(a);
      return { ok: true };
    },
  };
  const exec = new ToolExecutor(
    consent,
    audit,
    connectors,
    undefined,
    { append: (e) => egress.push(e) },
    NO_POLICY_OVERLAY,
    () => "team",
  );
  return { exec, prompts, audits, egress, dispatched };
}

function expectRefused(h: Harness, result: unknown): void {
  expect(result).toEqual({ status: "rejected", reason: STAND_IN_REFUSAL });
  expect(h.dispatched).toHaveLength(0);
  expect(h.prompts).toHaveLength(0);
  expect(h.audits).toHaveLength(1);
  expect(h.audits[0]?.actionType).toBe("slack.message.post");
  expect(h.audits[0]?.hitlStatus).toBe("rejected");
  expect(h.audits[0]?.actionJson).toContain(STAND_IN_REFUSAL);
  expect(h.egress).toHaveLength(1);
  expect(h.egress[0]?.resultStatus).toBe("blocked");
}

describe("executor — a stand-in coming back (I67)", () => {
  test("the fixture is a real connector write row", () => {
    const row = CONNECTOR_WRITE_ROWS.find((r) => r.toolId === "slack_message_post");
    expect(row?.actionType).toBe("slack.message.post");
  });

  test("an agent-origin action carrying a stand-in is refused through gate()", async () => {
    const h = harness();
    expectRefused(h, await h.exec.gate(POST));
  });

  test("an agent-origin action carrying a stand-in is refused through execute()", async () => {
    const h = harness();
    expectRefused(h, await h.exec.execute(POST));
  });

  test("a model-origin action carrying a stand-in is refused too", async () => {
    const h = harness();
    const { proposer: _p, ...rest } = POST;
    expectRefused(h, await h.exec.execute({ ...rest, origin: "model" }));
  });

  test("a user-MCP call from an outside agent carrying a stand-in is refused", async () => {
    const h = harness();
    const out = await h.exec.execute({
      type: "mcp_echo.echo",
      origin: "agent",
      proposer: PROPOSER,
      payload: { mcpToolId: "mcp_echo_echo", input: { text: "<customer-phone-2>" } },
    });
    expect(out).toEqual({ status: "rejected", reason: STAND_IN_REFUSAL });
    expect(h.dispatched).toHaveLength(0);
    expect(h.prompts).toHaveLength(0);
    expect(h.egress[0]?.resultStatus).toBe("blocked");
  });

  test("the owner's own action with the same payload is not refused by this check", async () => {
    const h = harness();
    const { proposer: _p, origin: _o, ...owner } = POST;
    const out = await h.exec.execute(owner);
    expect(out).not.toEqual({ status: "rejected", reason: STAND_IN_REFUSAL });
    expect(h.prompts).toHaveLength(1);
    expect(h.dispatched).toHaveLength(1);
  });

  test("an agent-origin action with no stand-in goes on to the owner's prompt", async () => {
    const h = harness();
    const clean: PlannedAction = {
      ...POST,
      payload: { mcpToolId: "slack_message_post", input: { channel: "C123", text: "hello" } },
    };
    expect((await h.exec.execute(clean)).status).toBe("ok");
    expect(h.prompts).toHaveLength(1);
    expect(h.dispatched).toHaveLength(1);
  });
});
