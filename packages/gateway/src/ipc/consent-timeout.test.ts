// OR-P2-NOTTY: a consent prompt nobody answers settles after ONE fixed bound as "no answer", a
// refusal the audit row names as such, never as the owner's "No".
import { afterEach, describe, expect, test } from "bun:test";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import type { ConsentChannel } from "../engine/types.ts";
import { NO_ANSWER_REASON, OWNER_PROMPT_TIMEOUT_MS } from "../util/owner-prompt-timeout.ts";
import { ConsentCoordinatorImpl, ConsentDisconnectedError } from "./consent.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import type { JsonRpcNotification } from "./jsonrpc.ts";

afterEach(() => setGatewayEventBroadcast(undefined));

function coordinator(timeoutMs: number): ConsentCoordinatorImpl {
  const sent: JsonRpcNotification[] = [];
  return new ConsentCoordinatorImpl(() => (n) => sent.push(n), timeoutMs);
}

describe("the owner-prompt bound", () => {
  test("a request nobody awaits times out without an unhandled rejection", async () => {
    const c = coordinator(10);
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      void c.requestConsent("a", { requestId: "abandoned", prompt: "p" });
      await new Promise((r) => setTimeout(r, 40));
      expect(c.pendingCount()).toBe(0);
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("is one fixed constant", () => {
    expect(OWNER_PROMPT_TIMEOUT_MS).toBe(120_000);
  });

  test("an unanswered request rejects with the no-answer reason and clears itself", async () => {
    const c = coordinator(15);
    const p = c.requestConsent("a", { requestId: "r1", prompt: "p" });
    expect(c.pendingCount()).toBe(1);
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConsentDisconnectedError);
    expect((err as ConsentDisconnectedError).hitlAuditReason).toBe(NO_ANSWER_REASON);
    expect(c.pendingCount()).toBe(0);
  });

  test("an unanswered type-to-confirm request is the same refusal", async () => {
    const c = coordinator(15);
    const p = c.requestConfirmedConsent("a", { requestId: "r1", prompt: "p", confirmText: "x" });
    await expect(p).rejects.toBeInstanceOf(ConsentDisconnectedError);
  });

  test("an answer before the bound wins, and the late timer does nothing", async () => {
    const c = coordinator(60);
    const p = c.requestConsent("a", { requestId: "r1", prompt: "p" });
    expect(
      c.handleRespond("a", { requestId: "r1", approved: true, answerSource: "human" }),
    ).toBeNull();
    await expect(p).resolves.toEqual({ approved: true, answerSource: "human" });
    await new Promise((r) => setTimeout(r, 100));
    expect(c.pendingCount()).toBe(0);
  });

  test("a late answer to a timed-out request is an unknown request, never an approval", async () => {
    const c = coordinator(10);
    await c.requestConsent("a", { requestId: "r1", prompt: "p" }).catch(() => undefined);
    expect(
      c.handleRespond("a", { requestId: "r1", approved: true, answerSource: "human" }),
    ).toEqual({ code: -32602, message: "Unknown or foreign consent request" });
  });

  test("the executor audits it rejected with the no-answer reason and no answerSource", async () => {
    const c = coordinator(15);
    const consent: ConsentChannel = {
      requestApproval: (prompt: string) => c.requestConsent("a", { requestId: "r1", prompt }),
    };
    const rows: Array<{ hitlStatus: string; actionJson: string }> = [];
    let dispatched = false;
    const exec = new ToolExecutor(
      consent,
      { recordAudit: (r: { hitlStatus: string; actionJson: string }) => rows.push(r) },
      {
        dispatch: async () => {
          dispatched = true;
          return {};
        },
      },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    const out = await exec.execute({
      type: "egress.prune",
      payload: { beforeTs: 1_480_600_846_409 },
    });
    expect(out).toEqual({ status: "rejected", reason: "the approval prompt timed out" });
    expect(dispatched).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitlStatus).toBe("rejected");
    const json = JSON.parse(rows[0]?.actionJson ?? "{}") as Record<string, unknown>;
    expect(json["hitlRejectReason"]).toBe(NO_ANSWER_REASON);
    expect(json["answerSource"]).toBeUndefined();
  });
});
