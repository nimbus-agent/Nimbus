import { describe, expect, test } from "bun:test";
import type { RemoteApprovalOutcome } from "./delegated-approval.ts";
import type { ExecutorDelegationDep } from "./executor.ts";
import { auditOf, harness, MERGE, TEXT } from "./testing/executor-confirm.test-helpers.ts";

describe("delegation (j, k) - I20", () => {
  const store = {
    activeDelegateePeer: () => "peer:bob",
    activeDelegateFor: (_k: string, _v: string, peer: string) => peer === "peer:bob",
  };
  function delegation(extra: Partial<ExecutorDelegationDep>): {
    dep: ExecutorDelegationDep;
    calls: string[];
  } {
    const calls: string[] = [];
    const dep: ExecutorDelegationDep = {
      store,
      isOperatorValid: () => true,
      requestRemote: async () => {
        calls.push("requestRemote");
        return { kind: "answered", peerId: "peer:bob", approved: true };
      },
      ...extra,
    };
    return { dep, calls };
  }

  test("a delegate without requestRemoteConfirmed is never asked: the local owner types", async () => {
    const d = delegation({});
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute(MERGE);
    expect(res.status).toBe("ok");
    expect(d.calls).toEqual([]);
    expect(h.confirmed).toHaveLength(1);
  });

  test("a delegate's answer with the exact typed text approves, with no local prompt", async () => {
    const asked: Array<[string, string]> = [];
    const d = delegation({
      requestRemoteConfirmed: async (t, c): Promise<RemoteApprovalOutcome> => {
        asked.push([t, c]);
        return { kind: "answered", peerId: "peer:bob", approved: true, typed: TEXT };
      },
    });
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute(MERGE);
    expect(res.status).toBe("ok");
    expect(asked).toEqual([["github.pr.merge", TEXT]]);
    expect(h.confirmed).toHaveLength(0);
    expect(auditOf(h)["confirm"]).toBe("matched");
  });

  test("a delegate answering with the wrong typed text is declined, and the owner is not asked", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:bob",
        approved: true,
        typed: "github/merge acme/api#41",
      }),
    });
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute(MERGE);
    expect(res.status).toBe("rejected");
    expect(h.confirmed).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
    expect(auditOf(h)["confirm"]).toBe("mismatched");
  });

  test("a delegate answering approved with no typed text is declined", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:bob",
        approved: true,
      }),
    });
    const h = harness({ delegation: d.dep });
    expect((await h.exec.execute(MERGE)).status).toBe("rejected");
    expect(auditOf(h)["confirm"]).toBe("mismatched");
  });

  test("a delegate declining is a decline with no confirm field", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:bob",
        approved: false,
        typed: TEXT,
      }),
    });
    const h = harness({ delegation: d.dep });
    expect((await h.exec.execute(MERGE)).status).toBe("rejected");
    expect("confirm" in auditOf(h)).toBe(false);
  });

  test("a peer that is not the active delegate falls back to the owner, typed text and all (I20)", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:mallory",
        approved: true,
        typed: TEXT,
      }),
    });
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute(MERGE);
    expect(res.status).toBe("ok");
    expect(h.confirmed).toHaveLength(1);
  });

  test("a failed delegate attempt leaves no confirm verdict: an owner decline audits no mismatch", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:mallory",
        approved: true,
        typed: "not the confirm text",
      }),
    });
    const h = harness({ delegation: d.dep, confirmAnswer: { approved: false, typed: "" } });
    const res = await h.exec.execute(MERGE);
    expect(res).toEqual({ status: "rejected", reason: "User declined consent gate." });
    expect("confirm" in auditOf(h)).toBe(false);
  });

  test("an identity-invalid delegate falls back to the owner", async () => {
    const d = delegation({
      isOperatorValid: () => false,
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({
        kind: "answered",
        peerId: "peer:bob",
        approved: true,
        typed: TEXT,
      }),
    });
    const h = harness({ delegation: d.dep });
    expect((await h.exec.execute(MERGE)).status).toBe("ok");
    expect(h.confirmed).toHaveLength(1);
  });

  test("a delegate timeout falls back to the owner", async () => {
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => ({ kind: "timeout" }),
    });
    const h = harness({ delegation: d.dep });
    expect((await h.exec.execute(MERGE)).status).toBe("ok");
    expect(h.confirmed).toHaveLength(1);
  });

  test("a plain (non-Wave-4) write still goes through requestRemote, unchanged", async () => {
    const d = delegation({
      requestRemoteConfirmed: async () => {
        throw new Error("must not be called");
      },
    });
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute({ type: "email.send", payload: {} });
    expect(res.status).toBe("ok");
    expect(d.calls).toEqual(["requestRemote"]);
  });

  test("a model-origin Wave 4 action keeps its fallback: the delegate is never asked", async () => {
    const asked: string[] = [];
    const d = delegation({
      requestRemoteConfirmed: async (): Promise<RemoteApprovalOutcome> => {
        asked.push("x");
        return { kind: "answered", peerId: "peer:bob", approved: true, typed: TEXT };
      },
    });
    const h = harness({ delegation: d.dep });
    const res = await h.exec.execute({ ...MERGE, origin: "model" });
    expect(res.status).toBe("ok");
    expect(asked).toEqual([]);
    expect(h.confirmed).toHaveLength(1);
  });

  test("a user-MCP type keeps its fallback and its plain prompt", async () => {
    const h = harness({ delegation: delegation({}).dep });
    const res = await h.exec.execute({ type: "mcp_user1.tool.call", payload: { x: 1 } });
    expect(res.status).toBe("ok");
    expect(h.plain).toHaveLength(1);
    expect(h.confirmed).toHaveLength(0);
  });
});
