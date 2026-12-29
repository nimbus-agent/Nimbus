/**
 * In whose name an answer counts. On this computer it is always the owner, `self`, whatever name a
 * program writes; from the network it is the colleague whom the encrypted connection proved. Were it
 * otherwise, one person could fill a rule that needs two (I21).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { delegatedApprovalBroker } from "../engine/delegated-approval-broker.ts";
import { quorumCoordinator } from "../engine/quorum/quorum-singleton.ts";
import { dispatchFederationRpc, type FederationCaller } from "./federation-rpc.ts";
import {
  COLLEAGUE,
  OWNER,
  setupFederationRpcTests,
} from "./testing/federation-rpc.test-helpers.ts";

const fixture = setupFederationRpcTests();
const ANSWER_METHODS = ["federation.quorumRespond", "federation.approvalRespond"] as const;

afterEach(() => {
  quorumCoordinator.setBroadcast(() => {});
  delegatedApprovalBroker.setBroadcast(() => {});
});

async function answer(method: string, params: Record<string, unknown>, caller: FederationCaller) {
  const out = await dispatchFederationRpc(method, params, { ...fixture.ctx(), caller });
  expect(out.kind).toBe("hit");
  return (out as { value: unknown }).value;
}

/** A vote that needs `approvers` people, and the id under which it waits. */
function openVote(approvers: number, windowMs = 5_000) {
  let id = "";
  quorumCoordinator.setBroadcast((requestId) => {
    id = requestId;
  });
  const outcome = quorumCoordinator.collect({ approvers, windowMs }).then((r) => r.outcome);
  expect(id).not.toBe("");
  return { id, outcome };
}

/** A decision somebody else's gateway asks this one for, and the id under which it waits. */
function openDecision() {
  let id = "";
  delegatedApprovalBroker.setBroadcast((requestId) => {
    id = requestId;
  });
  const result = delegatedApprovalBroker.request({ prompt: "?" }, 5_000);
  expect(id).not.toBe("");
  return { id, result };
}

const vote = (requestId: string, more: Record<string, unknown> = {}, caller = OWNER) =>
  answer("federation.quorumRespond", { requestId, approved: true, ...more }, caller);
const decide = (requestId: string, more: Record<string, unknown> = {}, caller = OWNER) =>
  answer("federation.approvalRespond", { requestId, approved: true, ...more }, caller);

describe("a vote or decision given on this computer", () => {
  test("counts once, however often it is given: one person never fills a rule of two", async () => {
    const { id, outcome } = openVote(2, 150);
    expect(await vote(id)).toEqual({ ok: true, matched: true });
    await vote(id, { peerId: "self" });
    await vote(id);
    expect(await outcome).not.toBe("approved");
  });

  test.each(ANSWER_METHODS)(
    "%s: another name is refused, and the request keeps waiting",
    async (method) => {
      const { id, outcome } = openVote(1);
      const decision = openDecision();
      const requestId = method === "federation.quorumRespond" ? id : decision.id;
      for (const peerId of ["peer:bob", "", "SELF", " self", null, 7]) {
        await expect(
          answer(method, { requestId, approved: true, peerId }, OWNER),
        ).rejects.toMatchObject({
          rpcCode: -32602,
          message: expect.stringMatching(/^ERR_VOTE_ONLY_AS_SELF: /),
        });
      }
      // Still open: the owner's own answer is the first one to count.
      expect(await answer(method, { requestId, approved: true }, OWNER)).toEqual({
        ok: true,
        matched: true,
      });
      if (method === "federation.quorumRespond") await decide(decision.id);
      else await vote(id);
      expect(await outcome).toBe("approved");
      expect(await decision.result).toEqual({ kind: "answered", peerId: "self", approved: true });
    },
  );

  test.each(ANSWER_METHODS)(
    "%s: an answer that is neither yes nor no is refused first",
    async (method) => {
      for (const approved of ["yes", 1, undefined]) {
        await expect(
          answer(method, { requestId: "r", approved, peerId: "peer:bob" }, OWNER),
        ).rejects.toThrow("ERR_INVALID_PARAMS: approved must be a boolean");
      }
    },
  );

  test.each(ANSWER_METHODS)("%s: an answer to nothing says so", async (method) => {
    expect(await answer(method, { requestId: "unknown", approved: true }, OWNER)).toEqual({
      ok: true,
      matched: false,
    });
  });
});

describe("a vote from the network", () => {
  test("counts as the colleague the connection proved, beside the owner's own", async () => {
    const { id, outcome } = openVote(2);
    await vote(id);
    expect(await vote(id, { peerId: "peer:bob" }, COLLEAGUE)).toEqual({ ok: true, matched: true });
    expect(await outcome).toBe("approved");
  });

  test("needs that name: the transport always sets it", async () => {
    const { id, outcome } = openVote(1, 150);
    await expect(vote(id, {}, COLLEAGUE)).rejects.toThrow("ERR_INVALID_PARAMS");
    expect(await outcome).not.toBe("approved");
  });
});
