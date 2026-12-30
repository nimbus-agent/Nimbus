/**
 * dispatchers-chain.approvals.test.ts
 *
 * The three approval brokers: exec, toolgen and computer. Each namespace's HIT arm is driven
 * through `tryDispatchPhase4Rpc` — the entry point `server.ts`'s `dispatchMethod` calls — so a
 * missing or mis-ordered routing entry fails the test, where a call on the inner wrapper would
 * pass. (The skip and non-domain-rethrow arms are called on the wrapper directly: through the chain
 * a skip only falls through to the next namespace, so the arm under test could not be told apart.)
 *
 * Rules: no `mock.module` (DI only); no `any`; no real sleeps — every wait is on a promise the
 * code under test settles.
 */

import { describe, expect, test } from "bun:test";

import {
  CuActionConsentBroker,
  CuEnvelopeConsentBroker,
} from "../../computer-use/cu-consent-broker.ts";
import { type ExecApprovalInput, ExecConsentBroker } from "../../exec/exec-consent-broker.ts";
import {
  type ToolgenApprovalInput,
  ToolgenConsentBroker,
  type ToolgenSaveApprovalInput,
  ToolgenSaveConsentBroker,
} from "../../toolgen/toolgen-consent-broker.ts";
import type { ComputerRpcCtx } from "../computer-rpc.ts";
import type { ExecRpcCtx } from "../exec-rpc.ts";
import type { ToolgenRpcCtx } from "../toolgen-rpc.ts";
import { phase4RpcSkipped } from "./context.ts";
import {
  tryDispatchComputerRpc,
  tryDispatchExecRpc,
  tryDispatchPhase4Rpc,
  tryDispatchToolgenRpc,
} from "./dispatchers.ts";
import { harness, rpcErrorOf } from "./testing/dispatchers-wiring.test-helpers.ts";

/** A harness whose calling connection declared `cli`: only an owner kind answers these prompts (I63). */
function ownerHarness(overrides: Parameters<typeof harness>[0]): ReturnType<typeof harness> {
  return harness(overrides, "disconnected", "cli");
}

/** Whatever a dispatch rejected with, for the arms that must NOT remap. */
async function rejectionOf(pending: Promise<unknown>): Promise<unknown> {
  try {
    await pending;
  } catch (e) {
    return e;
  }
  throw new Error("expected the dispatch to reject");
}

/** The single requestId a broker broadcast, captured through its own broadcast seam. */
function captureRequestIds(broker: { setBroadcast(fn: (m: string, p: unknown) => void): void }): {
  readonly ids: string[];
  readonly methods: string[];
} {
  const ids: string[] = [];
  const methods: string[] = [];
  broker.setBroadcast((method, params) => {
    methods.push(method);
    const id = (params as Record<string, unknown>)["requestId"];
    if (typeof id !== "string") throw new Error("broker broadcast without a requestId");
    ids.push(id);
  });
  return { ids, methods };
}

/** The same capture for a UNICAST (computer-use) broker; `clients` records who each prompt went to. */
function captureUnicastIds(broker: {
  setUnicast(fn: (c: string, m: string, p: unknown) => boolean): void;
}): { readonly ids: string[]; readonly methods: string[]; readonly clients: string[] } {
  const ids: string[] = [];
  const methods: string[] = [];
  const clients: string[] = [];
  broker.setUnicast((clientId, method, params) => {
    clients.push(clientId);
    methods.push(method);
    const id = (params as Record<string, unknown>)["requestId"];
    if (typeof id !== "string") throw new Error("broker unicast without a requestId");
    ids.push(id);
    return true;
  });
  return { ids, methods, clients };
}

// ---------------------------------------------------------------------------
// S2 namespaces: exec (I33), toolgen (I39/I40), computer (I35)
// ---------------------------------------------------------------------------

function execInput(): ExecApprovalInput {
  return {
    executionId: "exec-1",
    runtime: "bun",
    codeBody: "console.log(1)",
    grants: { fsRead: [], fsWrite: [], network: [] },
    wallClockMs: 1000,
    cwd: "/work",
  };
}

describe("exec.* — reached through the chain, answered on the exec broker", () => {
  function execCtx(consent: ExecConsentBroker): ExecRpcCtx {
    return { gateDeps: {} as ExecRpcCtx["gateDeps"], consent };
  }

  test("exec.approvalRespond settles the owner's pending approval", async () => {
    const consent = new ExecConsentBroker();
    const captured = captureRequestIds(consent);
    const decision = consent.request(execInput(), 60_000);
    expect(captured.methods).toEqual(["exec.approvalRequest"]);

    const { ctx } = ownerHarness({ execRpcCtx: execCtx(consent) });
    const out = await tryDispatchPhase4Rpc(
      ctx,
      "exec.approvalRespond",
      { requestId: captured.ids[0], approved: true },
      "c1",
    );

    expect(out).toEqual({ matched: true });
    expect(await decision).toBe(true);
  });

  test("a requestId no broker holds does not match", async () => {
    const { ctx } = ownerHarness({ execRpcCtx: execCtx(new ExecConsentBroker()) });
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "exec.approvalRespond",
        { requestId: "nope", approved: true },
        "c1",
      ),
    ).toEqual({ matched: false });
  });

  test("an ExecRpcError keeps its invalid-params code", async () => {
    const { ctx } = ownerHarness({ execRpcCtx: execCtx(new ExecConsentBroker()) });
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "exec.approvalRespond", {}, "c1"));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("ERR_INVALID_PARAMS: requestId (non-empty string) required");
  });

  test("a non-domain error propagates unchanged rather than as an RPC code", async () => {
    const boom = new Error("broker exploded");
    class ThrowingBroker extends ExecConsentBroker {
      override respond(): boolean {
        throw boom;
      }
    }
    const { ctx } = ownerHarness({ execRpcCtx: execCtx(new ThrowingBroker()) });
    const thrown = await rejectionOf(
      tryDispatchExecRpc(ctx, "exec.approvalRespond", { requestId: "r", approved: false }, "c1"),
    );
    expect(thrown).toBe(boom);
  });

  test("an exec.* verb the handler map lacks is skipped, as is any exec.* call with no ctx", async () => {
    const { ctx } = ownerHarness({ execRpcCtx: execCtx(new ExecConsentBroker()) });
    expect(await tryDispatchExecRpc(ctx, "exec.notAVerb", {}, "c1")).toBe(phase4RpcSkipped);

    const { ctx: unwired } = harness();
    expect(
      await tryDispatchExecRpc(unwired, "exec.approvalRespond", { requestId: "r" }, "c1"),
    ).toBe(phase4RpcSkipped);
  });
});

describe("toolgen.* — reached through the chain, answered on the RIGHT broker", () => {
  function toolgenCtx(
    consent: ToolgenConsentBroker,
    saveConsent: ToolgenSaveConsentBroker,
  ): ToolgenRpcCtx {
    return { consent, saveConsent } as unknown as ToolgenRpcCtx;
  }

  test("a SAVE approval is answered by toolgen.saveApprovalRespond and never by toolgen.approvalRespond", async () => {
    const create = new ToolgenConsentBroker();
    const save = new ToolgenSaveConsentBroker();
    captureRequestIds(create);
    const captured = captureRequestIds(save);
    const decision = save.request({} as unknown as ToolgenSaveApprovalInput, 60_000);
    expect(captured.methods).toEqual(["toolgen.saveApprovalRequest"]);
    const requestId = captured.ids[0];

    const { ctx } = ownerHarness({ toolgenRpcCtx: toolgenCtx(create, save) });
    // The create broker does not hold a save request: answering there must not settle it.
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "toolgen.approvalRespond",
        { requestId, approved: true },
        "c1",
      ),
    ).toEqual({ matched: false });
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "toolgen.saveApprovalRespond",
        { requestId, approved: false },
        "c1",
      ),
    ).toEqual({ matched: true });
    expect(await decision).toBe(false);
  });

  test("a CREATE approval is answered by toolgen.approvalRespond", async () => {
    const create = new ToolgenConsentBroker();
    const captured = captureRequestIds(create);
    const decision = create.request({} as unknown as ToolgenApprovalInput, 60_000);

    const { ctx } = ownerHarness({
      toolgenRpcCtx: toolgenCtx(create, new ToolgenSaveConsentBroker()),
    });
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "toolgen.approvalRespond",
        { requestId: captured.ids[0], approved: true },
        "c1",
      ),
    ).toEqual({ matched: true });
    expect(await decision).toBe(true);
  });

  test("a ToolgenRpcError keeps its code; a non-domain error is not remapped", async () => {
    const { ctx } = ownerHarness({
      toolgenRpcCtx: toolgenCtx(new ToolgenConsentBroker(), new ToolgenSaveConsentBroker()),
    });
    const err = await rpcErrorOf(
      tryDispatchPhase4Rpc(ctx, "toolgen.saveApprovalRespond", {}, "c1"),
    );
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("ERR_INVALID_PARAMS: requestId (non-empty string) required");

    const boom = new Error("save broker exploded");
    class ThrowingSaveBroker extends ToolgenSaveConsentBroker {
      override respond(): boolean {
        throw boom;
      }
    }
    const { ctx: throwing } = ownerHarness({
      toolgenRpcCtx: toolgenCtx(new ToolgenConsentBroker(), new ThrowingSaveBroker()),
    });
    expect(
      await rejectionOf(
        tryDispatchToolgenRpc(throwing, "toolgen.saveApprovalRespond", { requestId: "r" }, "c1"),
      ),
    ).toBe(boom);
  });

  test("an unknown toolgen.* verb is skipped, as is any toolgen.* call with no ctx", async () => {
    const { ctx } = ownerHarness({
      toolgenRpcCtx: toolgenCtx(new ToolgenConsentBroker(), new ToolgenSaveConsentBroker()),
    });
    expect(await tryDispatchToolgenRpc(ctx, "toolgen.notAVerb", {}, "c1")).toBe(phase4RpcSkipped);
    const { ctx: unwired } = harness();
    expect(await tryDispatchToolgenRpc(unwired, "toolgen.list", { sessionId: "s" }, "c1")).toBe(
      phase4RpcSkipped,
    );
  });
});

describe("computer.* — reached through the chain, answered on either broker", () => {
  function computerCtx(
    envelopeConsent: CuEnvelopeConsentBroker,
    actionConsent: CuActionConsentBroker,
  ): ComputerRpcCtx {
    return {
      gateDepsFor: () => ({}) as ReturnType<ComputerRpcCtx["gateDepsFor"]>,
      envelopeConsent,
      actionConsent,
    };
  }

  test("a per-ACTION approval is matched after the envelope broker declines it", async () => {
    const envelope = new CuEnvelopeConsentBroker();
    const action = new CuActionConsentBroker();
    captureUnicastIds(envelope);
    const captured = captureUnicastIds(action);
    const decision = action.requestFor(
      "c1",
      {
        promptKind: "action",
        sessionId: "s1",
        seq: 1,
        kind: "type",
        observedTarget: "input#q",
        classification: "actuating",
        why: "typing into a form",
        actionsUsed: 0,
        maxActions: 5,
        modelDescription: null,
      } as unknown as Parameters<CuActionConsentBroker["requestFor"]>[1],
      60_000,
    );
    expect(captured.methods).toEqual(["computer.actionRequest"]);

    const computerRpcCtx = computerCtx(envelope, action);
    const { ctx } = harness({ computerRpcCtx }, "disconnected", "cli");
    expect(
      await tryDispatchPhase4Rpc(
        ctx,
        "computer.approvalRespond",
        { requestId: captured.ids[0], approved: true, answerSource: "human" },
        "c1",
      ),
    ).toEqual({ matched: true });
    expect(await decision).toBe(true);
  });

  test("a ComputerRpcError keeps its code; a non-domain error is not remapped", async () => {
    const computerRpcCtx = computerCtx(new CuEnvelopeConsentBroker(), new CuActionConsentBroker());
    const { ctx } = harness({ computerRpcCtx }, "disconnected", "cli");
    const err = await rpcErrorOf(tryDispatchPhase4Rpc(ctx, "computer.approvalRespond", {}, "c1"));
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("ERR_INVALID_PARAMS: requestId (non-empty string) required");

    const boom = new Error("envelope broker exploded");
    class ThrowingEnvelope extends CuEnvelopeConsentBroker {
      override respondFrom(): boolean {
        throw boom;
      }
    }
    const exploding = computerCtx(new ThrowingEnvelope(), new CuActionConsentBroker());
    const { ctx: throwing } = harness({ computerRpcCtx: exploding }, "disconnected", "cli");
    expect(
      await rejectionOf(
        tryDispatchComputerRpc(throwing, "computer.approvalRespond", { requestId: "r" }, "c1"),
      ),
    ).toBe(boom);
  });

  test("an unknown computer.* verb is skipped, as is any computer.* call with no ctx", async () => {
    const { ctx } = harness({
      computerRpcCtx: computerCtx(new CuEnvelopeConsentBroker(), new CuActionConsentBroker()),
    });
    expect(await tryDispatchComputerRpc(ctx, "computer.notAVerb", {}, "c1")).toBe(phase4RpcSkipped);
    const { ctx: unwired } = harness();
    expect(await tryDispatchComputerRpc(unwired, "computer.sessionStatus", {}, "c1")).toBe(
      phase4RpcSkipped,
    );
  });
});
