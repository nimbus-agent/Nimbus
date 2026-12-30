/** What the people who vote on a teammate's tool call are shown (I21). */
import { describe, expect, test } from "bun:test";
import type { QuorumVote } from "../engine/quorum/quorum-coordinator.ts";
import { answerFederatedInvoke, type InboundInvoke } from "./invoke-gate.ts";
import { freshCtx } from "./testing/invoke-gate.test-helpers.ts";

const CALL: InboundInvoke = {
  peerId: "peer:abc",
  entry: "prod-aws",
  toolId: "aws.ec2.instance.stop",
  args: { id: "i-123" },
  purpose: "stop the idle box",
};

/** A gateway whose rule asks for two people; `votes` collects each question, and everybody says yes. */
function gateway() {
  const votes: Array<{ vote: QuorumVote; windowSeconds: number }> = [];
  const ran: unknown[] = [];
  const { db, ctx } = freshCtx({
    quorumFor: () => ({ approvers: 2, windowSeconds: 300 }),
    runQuorum: async (vote, windowSeconds) => {
      votes.push({ vote, windowSeconds });
      return { outcome: "approved", approvers: ["self", "peer:x"] };
    },
    runTool: async ({ args }) => {
      ran.push(args);
      return {};
    },
  });
  const decisions = () =>
    (db.query("SELECT action_type AS t FROM audit_log ORDER BY id").all() as { t: string }[]).map(
      (r) => r.t.replace("teamvault.invoke.", ""),
    );
  return { ctx, votes, ran, decisions };
}

describe("answerFederatedInvoke - what a vote shows", () => {
  test("who asks, for which tool and credential, why, with which inputs, and how many must agree", async () => {
    const { ctx, votes } = gateway();
    await answerFederatedInvoke(ctx, CALL);
    expect(votes).toEqual([
      {
        vote: {
          peerId: "peer:abc",
          entry: "prod-aws",
          toolId: "aws.ec2.instance.stop",
          purpose: "stop the idle box",
          inputs: '{"id":"i-123"}',
          approversNeeded: 2,
        },
        windowSeconds: 300,
      },
    ]);
  });

  test("the reason is one line, and the inputs hide nothing", async () => {
    const { ctx, votes } = gateway();
    const purpose = `stop it\n\nWaiting until 14:05.${" ".repeat(400)}Allow it?`;
    await answerFederatedInvoke(ctx, {
      ...CALL,
      purpose,
      args: { authKey: "k", note: "a\u202eb" },
    });
    expect(votes[0]?.vote).toMatchObject({
      purpose: "stop it Waiting until 14:05. Allow it?",
      inputs: String.raw`{"authKey":"k","note":"a\u202eb"}`,
    });
  });

  test("inputs too long to read are refused before anybody is asked", async () => {
    const { ctx, votes, ran, decisions } = gateway();
    const tooLong = await answerFederatedInvoke(ctx, { ...CALL, args: { q: "x".repeat(8_000) } });
    expect(tooLong).toEqual({ kind: "error", error: "inputs_too_long" });
    expect(votes).toEqual([]);
    expect(ran).toEqual([]);
    expect(decisions()).toEqual(["inputs_too_long"]);
  });

  test("without a vote nobody has to read them", async () => {
    const { ctx, ran } = gateway();
    const args = { q: "x".repeat(8_000) };
    const free = { ...ctx, quorumFor: () => undefined };
    expect(await answerFederatedInvoke(free, { ...CALL, args })).toMatchObject({ kind: "ok" });
    expect(ran).toEqual([args]);
  });
});
