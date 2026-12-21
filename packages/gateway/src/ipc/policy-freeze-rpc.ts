import type { Database } from "bun:sqlite";
import { appendAuditEntry } from "../db/audit-chain.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import { type PolicyFreezeResult, type PolicyRpcCtx, PolicyRpcError } from "./policy-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * Freeze the pinned org policy anchor (`nimbus policy freeze`, the peer side of `nimbus panic`):
 * the gate keeps enforcing the last valid policy and refuses every update until the owner re-pins.
 * Audited as `policy.freeze` (the outcome only; no key material).
 */
export function freezePolicyAnchor(deps: {
  readonly store: PolicyStore;
  readonly db: Database;
  readonly nowMs: number;
}): PolicyFreezeResult {
  const result: PolicyFreezeResult = deps.store.setFrozen(true)
    ? { frozen: true }
    : { frozen: false, reason: "no_anchor_pinned" };
  appendAuditEntry(deps.db, {
    actionType: "policy.freeze",
    hitlStatus: "not_required",
    actionJson: JSON.stringify(result),
    timestamp: deps.nowMs,
  });
  return result;
}

/**
 * `policy.freeze`: an owner WRITE, served only to a connection that declared `cli` or `ui` (I63;
 * `editor`, `mcp`, `http` and undeclared connections are refused before anything changes). Refused
 * over LAN with the whole `policy` namespace (`FORBIDDEN_OVER_LAN`, `ipc/lan-rpc.ts`), absent from
 * the renderer allowlist and from HTTP. Kept out of
 * `policy-rpc.ts`'s handler map so the kind check, which needs the CONNECTION's kind, cannot be
 * bypassed by the kind-blind dispatcher there.
 */
export async function dispatchPolicyFreezeRpc(
  method: string,
  callerKind: ClientKind,
  ctx: PolicyRpcCtx,
): Promise<RpcMissOrHit<PolicyFreezeResult>> {
  if (method !== "policy.freeze") return { kind: "miss" };
  if (!isOwnerWriteKind(callerKind)) {
    throw new PolicyRpcError(
      -32000,
      "ERR_POLICY_FREEZE_FORBIDDEN_CLIENT: policy.freeze is served only to the owner's CLI and desktop, on a connection that declared its kind",
    );
  }
  if (ctx.freeze === undefined) {
    throw new PolicyRpcError(-32601, "Method not found: policy.freeze");
  }
  return { kind: "hit", value: await ctx.freeze() };
}
