import { describe, expect, test } from "bun:test";
import { createMockVault } from "../vault/mock.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { createStreamRegistry } from "./engine-ask-stream.ts";
import type { PolicyFreezeResult, PolicyRpcCtx } from "./policy-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchPolicyRpc } from "./server/dispatchers/local-surface-rpcs.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

/**
 * `policy.freeze` is ROUTED, not only handled: the real `tryDispatchPolicyRpc` reads the
 * connection's kind through `ctx.getClientKind(clientId)` and serves only `cli` / `ui`.
 */
function ctxWith(kinds: Record<string, ClientKind>, calls: string[]): ServerCtx {
  const unused = (): never => {
    throw new Error("not used");
  };
  const policyRpcCtx: PolicyRpcCtx = {
    showPolicy: unused,
    signPolicy: unused,
    trustPubkey: unused,
    refetch: unused,
    purge: unused,
    isAnchor: true,
    freeze: (): PolicyFreezeResult => {
      calls.push("freeze");
      return { frozen: true };
    },
  };
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", policyRpcCtx },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => undefined,
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: (clientId) => kinds[clientId] ?? "unknown",
  };
}

describe("policy.freeze routing", () => {
  test("a cli connection is served", async () => {
    const calls: string[] = [];
    const ctx = ctxWith({ c1: "cli" }, calls);
    expect(await tryDispatchPolicyRpc(ctx, "policy.freeze", {}, "c1")).toEqual({ frozen: true });
    expect(calls).toEqual(["freeze"]);
  });

  test("editor, mcp, http and undeclared connections are refused before the freeze runs", async () => {
    for (const kind of ["editor", "mcp", "http", "unknown"] as const) {
      const calls: string[] = [];
      const ctx = ctxWith({ c1: kind }, calls);
      const err = await tryDispatchPolicyRpc(ctx, "policy.freeze", {}, "c1").catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).message).toMatch(/ERR_POLICY_FREEZE_FORBIDDEN_CLIENT/);
      expect(calls).toEqual([]);
    }
  });

  test("the kind comes from the connection, never a param", async () => {
    const calls: string[] = [];
    const ctx = ctxWith({ c1: "mcp" }, calls);
    await expect(tryDispatchPolicyRpc(ctx, "policy.freeze", { kind: "cli" }, "c1")).rejects.toThrow(
      /ERR_POLICY_FREEZE_FORBIDDEN_CLIENT/,
    );
    expect(calls).toEqual([]);
  });
});
