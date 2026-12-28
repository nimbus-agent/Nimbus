/**
 * Agent door AD2, acceptance A1-A4 (spec § 10): the owner's queue and the one-step approval, end to
 * end through the REAL dispatch table (`tryDispatchPhase4Rpc`, the entry `server.ts` calls) over a
 * migrated SQLite, a REAL `ConsentCoordinatorImpl` whose "owner connection" answers
 * `consent.request` notifications, a REAL `ToolExecutor` (via `buildActDeps`), a REAL egress ledger
 * and audit chain, and a FAKE connector dispatcher. No model, no router, no embedding runtime.
 *
 * A2 (typed confirmation) uses a SYNTHETIC Wave 4 row through the `beforeStateRows` seam; the same table runs
 * on the real `github.pr.merge` in agent-door-flow.test.ts (AD3a-2a), where the gate is the real agent door.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  row as makeRow,
  withBefore,
  withConfirm,
  withPreview,
} from "../../../src/connectors/connector-writes/types.ts";
import { NULL_EGRESS_SINK } from "../../../src/egress/egress-ledger.ts";
import { isBeforeReadActionType, WAVE4_BEFORE_REFUSAL } from "../../../src/engine/before-state.ts";
import { NO_POLICY_OVERLAY } from "../../../src/engine/executor.ts";
import { buildModelWriteExecutor } from "../../../src/engine/run-ask.ts";
import type { AuditSink, PlannedAction } from "../../../src/engine/types.ts";
import { ConsentCoordinatorImpl } from "../../../src/ipc/consent.ts";
import type { JsonRpcNotification } from "../../../src/ipc/jsonrpc.ts";
import {
  AGENT_1,
  AGENT_2,
  COMMENT,
  JIRA_REPLY,
  OWNER_A,
  OWNER_B,
  type OwnerAnswer,
  type SeenRequest,
  setupApprovalsFlowTests,
} from "./approvals-flow.test-helpers.ts";

const fixture = setupApprovalsFlowTests();
const { gateDeps, actWiring, rpc, propose, writes } = fixture;

/** Between the `Type:` line and the proposer block, without the `Requested by:` line. */
function previewRegion(prompt: string): string {
  const afterType = prompt.slice(prompt.indexOf("Type: "));
  return afterType
    .split("\n\nProposed by an outside agent")[0]
    ?.split("\n")
    .filter((l) => !l.startsWith("Requested by: "))
    .join("\n") as string;
}

describe("A1: the same prompt the model door shows", () => {
  test("the verified preview region equals the model door's for the same input and reader reply; the proposer block is last", async () => {
    const id = await propose();
    const out = (await rpc(OWNER_A, "approvals.approve", { id })) as { state: string };
    expect(out.state).toBe("executed");
    expect(fixture.seen).toHaveLength(1);
    const agentPrompt = fixture.seen[0]?.prompt as string;

    // The model door, built from the same maker, the same canned reader reply, the same credential.
    const modelPrompts: string[] = [];
    const modelCoordinator: ConsentCoordinatorImpl = new ConsentCoordinatorImpl(
      () => (n: JsonRpcNotification) => {
        const p = n.params as Record<string, unknown>;
        modelPrompts.push(String(p["prompt"]));
        queueMicrotask(() =>
          modelCoordinator.handleRespond("m", {
            requestId: String(p["requestId"]),
            approved: true,
            answerSource: "human",
          }),
        );
      },
    );
    const audit: AuditSink = { recordAudit: () => {} };
    const model = buildModelWriteExecutor({
      clientId: "m",
      consentCoordinator: modelCoordinator,
      dispatcher: {
        dispatch: async (a: PlannedAction) =>
          isBeforeReadActionType(a.type) ? JIRA_REPLY : { url: "https://x" },
      },
      egressSink: NULL_EGRESS_SINK,
      policyHitl: NO_POLICY_OVERLAY,
      previewCredentialFor: () => "team" as const,
      getTribalKbConfig: () => undefined,
      localIndex: audit,
    });
    const res = await model.execute({
      type: COMMENT.actionType,
      origin: "model",
      payload: { mcpToolId: "jira_comment_add", input: COMMENT.input },
    });
    expect(res.status).toBe("ok");
    expect(previewRegion(agentPrompt)).toBe(previewRegion(modelPrompts[0] as string));
    expect(agentPrompt).toContain("Fix login");
    expect(agentPrompt).toContain("Requested by: an outside agent (unverified)");

    const lines = agentPrompt.split("\n");
    // The block ends with who and when, then the agent's summary (AD3b: no deprecation line).
    expect(lines.at(-2)).toStartWith(
      'Proposed by an outside agent (UNVERIFIED label "claude-code"',
    );
    expect(lines.at(-1)).toStartWith("Agent's summary (UNVERIFIED): ");
    // The prompt reached the OWNER's connection (the one that issued approvals.approve).
    expect(fixture.seen[0]?.clientId).toBe(OWNER_A);
  });

  test("a user-MCP type shows the input verbatim, escaped, on the owner's prompt", async () => {
    fixture.userMcpDoor = true;
    fixture.rpcCtx = { gate: gateDeps(), act: actWiring() };
    fixture.userMcpDoor = false;
    const RLO = String.fromCodePoint(0x202e);
    const id = await propose(AGENT_1, {
      actionType: "mcp_echo.echo",
      input: { text: `a${RLO}b` },
      summary: "echo",
    });
    await rpc(OWNER_A, "approvals.approve", { id });
    const prompt = fixture.seen[0]?.prompt as string;
    expect(prompt).toContain("Input (verbatim, exactly what will be sent):");
    expect(prompt).not.toContain(RLO);
  });
});

describe("A2: typed confirmation, on a synthetic Wave 4 row (the real `github.pr.merge` runs in agent-door-flow.test.ts)", () => {
  const READER = {
    tool: "slack_get",
    argKeys: ["channel"],
    args: (input: Record<string, unknown>) => ({ channel: input["channel"] }),
    select: () => [{ label: "Current", value: "the old topic" }],
  };
  const WAVE4 = withConfirm(
    withBefore(
      withPreview(makeRow("slack_message_post", "slack.message.post", "write", 4), {
        target: "{channel}",
        summary: "Post to {channel}",
        fields: [{ key: "text", label: "Text", kind: "text" }],
      }),
      READER,
    ),
    { template: "{channel}" },
  );
  const POST = {
    actionType: "slack.message.post",
    input: { channel: "C9999ZZZZ", text: "hi" },
    summary: "tell them",
  };
  const TEXT = "slack/C9999ZZZZ";

  beforeEach(() => {
    fixture.rows = [WAVE4];
    fixture.rpcCtx = { gate: gateDeps(), act: actWiring() };
  });

  async function approveWith(a: (r: SeenRequest) => OwnerAnswer) {
    fixture.answer = a;
    const id = await propose(AGENT_1, POST);
    const out = (await rpc(OWNER_A, "approvals.approve", { id })) as {
      state: string;
      reason?: string;
    };
    return { id, out };
  }

  test("the owner is asked only for the typed text; the prompt carries the before-state and the proposer block", async () => {
    const { out } = await approveWith((r) => ({
      approved: true,
      typed: r.confirmText as string,
      answerSource: "human",
    }));
    expect(out.state).toBe("executed");
    expect(fixture.seen).toHaveLength(1);
    expect(fixture.seen[0]?.confirmText).toBe(TEXT);
    expect(fixture.seen[0]?.prompt).toContain("the old topic");
    expect(fixture.seen[0]?.prompt).toContain("Proposed by an outside agent (UNVERIFIED");
    expect(fixture.seen[0]?.prompt.split("\n").at(-1)).toBe(`To approve, type exactly: ${TEXT}`);
    expect(writes()).toHaveLength(1);
  });

  test.each([
    ["an empty answer", () => ""],
    ["a wrong-case answer", () => TEXT.toUpperCase()],
    ["a trimmed-away answer (spaces around the text)", () => ` ${TEXT} `],
    // The echo is cut to the longest answer the wire accepts (512): the whole prompt is longer,
    // and `consent.respond` would refuse it.
    ["an echo of the prompt", (r: SeenRequest) => r.prompt.slice(0, 512)],
    ["a different channel", () => "slack/C1"],
  ])("%s is denied and nothing is dispatched", async (_n, typed) => {
    const { out } = await approveWith((r) => ({
      approved: true,
      typed: typed(r),
      answerSource: "human",
    }));
    expect(out.state).toBe("rejected");
    expect(writes()).toEqual([]);
    expect(fixture.store.get(`cap_${"1".padStart(32, "0")}`)?.state).toBe("rejected");
  });

  test.each(["auto", "script"] as const)(
    "the exact text from a %s answer (--yes-shaped) is still denied",
    async (source) => {
      const { out } = await approveWith((r) => ({
        approved: true,
        typed: r.confirmText as string,
        answerSource: source,
      }));
      expect(out.state).toBe("rejected");
      expect(out.reason).toContain("did not come from a person");
      expect(writes()).toEqual([]);
    },
  );

  test("an unreadable before-state is refused before any prompt, with the fixed refusal", async () => {
    fixture.beforeReply = () => {
      throw new Error("reader exploded");
    };
    const { out } = await approveWith(() => ({ approved: true, answerSource: "human" }));
    expect(out.state).toBe("rejected");
    expect(out.reason).toBe(WAVE4_BEFORE_REFUSAL);
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
  });
});

describe("A3: one owner action", () => {
  test("between the agent's submit and the dispatch the owner issues exactly one request and answers one prompt", async () => {
    const id = await propose();
    expect(fixture.store.get(id)?.state).toBe("proposed");
    const before = fixture.ownerRequests.filter((r) => r.clientId === OWNER_A).length;
    await rpc(OWNER_A, "approvals.approve", { id });
    const ownerLog = fixture.ownerRequests.filter((r) => r.clientId === OWNER_A);
    expect(ownerLog.length - before).toBe(1);
    expect(ownerLog.map((r) => r.method)).toEqual(["approvals.approve"]);
    expect(fixture.ownerRequests.some((r) => r.method === "captures.accept")).toBe(false);
    expect(fixture.seen).toHaveLength(1);
    expect(writes()).toHaveLength(1);
    // proposed -> executing (at the dispatch) -> executed
    expect(fixture.writeStateSeen).toEqual(["executing"]);
    expect(fixture.store.get(id)?.state).toBe("executed");
  });

  test("approvals.decline leaves no dispatch and no prompt", async () => {
    const id = await propose();
    expect(await rpc(OWNER_A, "approvals.decline", { id })).toEqual({ id, state: "rejected" });
    expect(fixture.dispatched).toEqual([]);
    expect(fixture.seen).toEqual([]);
    expect(fixture.store.get(id)?.state).toBe("rejected");
  });

  test("the queue lists what waits, escaped, oldest first, and a decided row leaves it", async () => {
    const a = await propose();
    fixture.clock += 10;
    const b = await propose(AGENT_2);
    const list = (await rpc(OWNER_A, "approvals.list")) as { proposals: Array<{ id: string }> };
    expect(list.proposals.map((p) => p.id)).toEqual([a, b]);
    await rpc(OWNER_A, "approvals.decline", { id: a });
    const after = (await rpc(OWNER_B, "approvals.list")) as { proposals: Array<{ id: string }> };
    expect(after.proposals.map((p) => p.id)).toEqual([b]);
  });
});

describe("A4: no model", () => {
  test("the whole flow ran with no router; the approvals modules import nothing from llm/", () => {
    const here = import.meta.dir;
    const gateway = readFileSync(join(here, "../../../src/ipc/approvals-rpc.ts"), "utf8");
    const cli = readFileSync(join(here, "../../../../cli/src/commands/approvals.ts"), "utf8");
    for (const src of [gateway, cli]) {
      expect(src).not.toMatch(/from ["'][^"']*\/llm\//);
    }
    // Stated: a DIRECT-import pin. The behavioural proof is this file (no model wiring anywhere).
  });
});
