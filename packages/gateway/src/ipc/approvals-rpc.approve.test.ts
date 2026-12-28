import { describe, expect, test } from "bun:test";
import { row, withConfirm } from "../connectors/connector-writes/types.ts";
import { WAVE4_BEFORE_REFUSAL } from "../engine/before-state.ts";
import { NON_HUMAN_REASON } from "./approvals-rpc.ts";
import { type CaptureRpcCtx, dispatchCaptureRpc } from "./capture-rpc.ts";
import { ConsentCoordinatorImpl, humanOnlyConsent } from "./consent.ts";
import {
  FakeConsent,
  OWNER,
  rpcError,
  setupApprovalsRpcTests,
} from "./testing/approvals-rpc.test-helpers.ts";

const fixture = setupApprovalsRpcTests();
const { writesOf, insertAction, makeCtx, call } = fixture;

describe("approvals.approve is human-only", () => {
  test("a human approval dispatches once and finalizes executed", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const consent = new FakeConsent();
    const out = await call(
      "approvals.approve",
      { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      OWNER,
      consent,
    );
    expect(out).toEqual({
      id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      state: "executed",
      outcomeRef: "https://x.example/1",
    });
    expect(writesOf()).toHaveLength(1);
    expect(consent.prompts).toHaveLength(1);
    expect(consent.prompts[0]).toContain("Proposed by an outside agent (UNVERIFIED");
  });
  test.each(["auto", "script", "unknown", "delegate", "remote", "none"] as const)(
    "an approval from source %s dispatches nothing: the row is rejected and the owner is told why",
    async (source) => {
      insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      const consent = new FakeConsent();
      consent.source = source;
      const out = (await call(
        "approvals.approve",
        { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        OWNER,
        consent,
      )) as {
        state: string;
        reason?: string;
      };
      expect(out.state).toBe("rejected");
      expect(out.reason).toBe(NON_HUMAN_REASON);
      expect(writesOf()).toEqual([]);
      expect(fixture.store.get("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")?.state).toBe("rejected");
      const executorRow = fixture.db
        .query("SELECT hitl_status FROM audit_log WHERE action_type = 'slack.message.post'")
        .all();
      expect(executorRow).toEqual([{ hitl_status: "rejected" }]);
    },
  );
  test("a human decline is a rejection with the executor's own reason, not the non-human text", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const consent = new FakeConsent();
    consent.approved = false;
    const out = (await call(
      "approvals.approve",
      { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      OWNER,
      consent,
    )) as {
      state: string;
      reason?: string;
    };
    expect(out.state).toBe("rejected");
    expect(out.reason).toBeDefined();
    expect(out.reason).not.toBe(NON_HUMAN_REASON);
  });
  test("through the real coordinator: a human answer runs, an answer without a source does not", async () => {
    const run = async (answerSource: string | undefined): Promise<string> => {
      const digit = answerSource === "human" ? "1" : answerSource === "auto" ? "3" : "2";
      const rowId = `cap_${digit.repeat(32)}`;
      insertAction(rowId);
      const impl: ConsentCoordinatorImpl = new ConsentCoordinatorImpl(() => (n) => {
        const p = n.params as { requestId: string };
        queueMicrotask(() =>
          impl.handleRespond("o", {
            requestId: p.requestId,
            approved: true,
            ...(answerSource === undefined ? {} : { answerSource }),
          }),
        );
      });
      const out = (await call("approvals.approve", { id: rowId }, OWNER, impl)) as {
        state: string;
      };
      return out.state;
    };
    expect(await run("human")).toBe("executed");
    expect(await run(undefined)).toBe("rejected");
    expect(await run("auto")).toBe("rejected");
    expect(writesOf()).toHaveLength(1);
  });
});

describe("humanOnlyConsent", () => {
  test.each(["auto", "script", "unknown", "delegate", "remote", "none"] as const)(
    "requestConfirmedConsent from %s is a decline with empty typed text",
    async (source) => {
      const inner = new FakeConsent();
      inner.source = source;
      inner.typed = "slack/C1";
      let flagged = 0;
      const wrapped = humanOnlyConsent(inner, () => flagged++);
      const out = await wrapped.requestConfirmedConsent("o", {
        requestId: "r",
        prompt: "p",
        confirmText: "slack/C1",
      });
      expect(out).toEqual({ approved: false, typed: "", answerSource: source });
      expect(flagged).toBe(1);
    },
  );
  test("a human answer passes through unchanged, and a human decline is not flagged", async () => {
    const inner = new FakeConsent();
    inner.typed = "slack/C1";
    let flagged = 0;
    const wrapped = humanOnlyConsent(inner, () => flagged++);
    expect(
      await wrapped.requestConfirmedConsent("o", { requestId: "r", prompt: "p", confirmText: "x" }),
    ).toEqual({ approved: true, typed: "slack/C1", answerSource: "human" });
    inner.approved = false;
    inner.source = "auto";
    expect(await wrapped.requestConsent("o", { requestId: "r", prompt: "p" })).toEqual({
      approved: false,
      answerSource: "auto",
    });
    expect(flagged).toBe(0);
    expect(wrapped.pendingCount()).toBe(0);
    wrapped.rejectAllPending("m", "r");
  });
});

describe("approvals.approve: order and refusals", () => {
  test("act or consent absent is ERR_CAPTURE_DISABLED and nothing runs", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const noConsent = await rpcError(
      call("approvals.approve", { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    expect(noConsent.code).toBe("ERR_CAPTURE_DISABLED");
    const noAct: CaptureRpcCtx = { gate: fixture.ctx.gate };
    const e = await rpcError(
      call(
        "approvals.approve",
        { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        OWNER,
        new FakeConsent(),
        noAct,
      ),
    );
    expect(e.code).toBe("ERR_CAPTURE_DISABLED");
    expect(fixture.dispatched).toEqual([]);
    expect(fixture.store.get("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")?.state).toBe("proposed");
  });
  test("the sink being off freezes approving, as for captures.accept", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    fixture.sinkOn = false;
    const e = await rpcError(
      call(
        "approvals.approve",
        { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        OWNER,
        new FakeConsent(),
      ),
    );
    expect(e.code).toBe("ERR_CAPTURE_DISABLED");
  });
  test("a refusal inside the executor comes back rejected with its reason, and no prompt is shown", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const synthetic = withConfirm(row("slack_message_post", "slack.message.post", "write", 4), {
      template: "{channel}",
    });
    const c = makeCtx({ beforeStateRows: [synthetic] });
    const consent = new FakeConsent();
    const out = (await call(
      "approvals.approve",
      { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      OWNER,
      consent,
      c,
    )) as {
      state: string;
      reason?: string;
    };
    expect(out.state).toBe("rejected");
    expect(out.reason).toBe(WAVE4_BEFORE_REFUSAL);
    expect(consent.prompts).toEqual([]);
    expect(writesOf()).toEqual([]);
    // AD3a-2a: a refusal made before any prompt now stores its fixed code (a plain decline stores none).
    expect(fixture.store.get("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")?.errorCode).toBe(
      "ERR_ACTION_BEFORE_STATE_UNREADABLE",
    );
  });
});

describe("AD3a-2a: the owner list counts for the act path", () => {
  function approvedCtx(): CaptureRpcCtx {
    const base = makeCtx({
      agentDoor: {
        listServerTools: () => Promise.resolve({}),
        verifyDefinition: () => Promise.resolve({ ok: true }),
      },
    });
    return {
      ...base,
      gate: {
        ...base.gate,
        classifyAction: () => ({ kind: "proposable", basis: "approved" }),
        verifyActionDefinition: () => Promise.resolve({ ok: true }),
      },
    };
  }

  test("approvals.list shows the wave and typed-confirm flag of a real Wave 4 row", async () => {
    insertAction("cap_0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a", {
      actionType: "github.pr.merge",
      input: { number: 1 },
    });
    const out = (await call("approvals.list", {})) as {
      proposals: Array<{ wave: number; typedConfirm: boolean }>;
    };
    expect(out.proposals[0]).toMatchObject({ wave: 4, typedConfirm: true });
  });

  test("approvals.approve passes humanOnly, so an approved-basis proposal runs; captures.accept does not, and refuses it", async () => {
    const c = approvedCtx();
    insertAction("cap_0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f");
    const viaApprovals = (await call(
      "approvals.approve",
      { id: "cap_0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f" },
      OWNER,
      new FakeConsent(),
      c,
    )) as {
      state: string;
    };
    expect(viaApprovals.state).toBe("executed");
    insertAction("cap_0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
    const e = await rpcError(
      dispatchCaptureRpc(
        "captures.accept",
        { id: "cap_0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b" },
        c,
        OWNER,
        new FakeConsent(),
      ).then((r) => (r.kind === "miss" ? Promise.reject(new Error("miss")) : r.value)),
    );
    expect(e.code).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    expect(fixture.store.get("cap_0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b")?.state).toBe("proposed");
  });
});

describe("AD3b: a proposal queued before the upgrade, whose type the owner never approved for agents", () => {
  const ID = "cap_1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a";
  /** What the real door says now: the earlier window is over, so an unapproved type is denied. */
  const refusingCtx = (): CaptureRpcCtx => {
    const c = makeCtx();
    return {
      ...c,
      gate: { ...c.gate, classifyAction: () => ({ kind: "denied", class: "agent_not_approved" }) },
    };
  };

  test("approvals.approve refuses it with NOT_PROPOSABLE: the row stays proposed, nothing is prompted, audited as accepted or dispatched", async () => {
    insertAction(ID);
    // The V97 `legacy` flag a pre-upgrade row carries: nothing reads it any more.
    fixture.db.run("UPDATE capture SET legacy = 1 WHERE id = ?", [ID]);
    const consent = new FakeConsent();
    const c = refusingCtx();
    const e = await rpcError(call("approvals.approve", { id: ID }, OWNER, consent, c));
    expect(e.code).toBe("ERR_CAPTURE_ACTION_NOT_PROPOSABLE");
    expect(fixture.store.get(ID)?.state).toBe("proposed");
    expect(consent.prompts).toEqual([]);
    expect(writesOf()).toEqual([]);
    const accepted = fixture.db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'capture.action.accept'")
      .get() as { n: number };
    expect(accepted.n).toBe(0);
  });

  test("the owner can still see it and decline it", async () => {
    insertAction(ID);
    fixture.db.run("UPDATE capture SET legacy = 1 WHERE id = ?", [ID]);
    const c = refusingCtx();
    const list = (await call("approvals.list", {}, OWNER, undefined, c)) as {
      proposals: Array<{ id: string }>;
    };
    expect(list.proposals.map((p) => p.id)).toEqual([ID]);
    expect(list.proposals[0]).not.toHaveProperty("legacy");
    expect(await call("approvals.decline", { id: ID }, OWNER, undefined, c)).toMatchObject({
      state: "rejected",
    });
  });
});
