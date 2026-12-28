import { NULL_EGRESS_SINK } from "../../egress/egress-ledger.ts";
import { bindConsentChannel, NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import type { ConnectorDispatcher } from "../../engine/types.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { ServerCtx } from "./context.ts";

/**
 * An executor that only asks: the owner's HITL gate for a local mutation the gateway performs itself.
 * I29: it has no connector dispatch, so there is no egress to ledger, and its dispatcher rejects with
 * `refusal`, so nothing can reach a connector through it.
 */
export function buildGateOnlyExecutor(
  ctx: ServerCtx,
  localIndex: LocalIndex,
  clientId: string,
  refusal: string,
): ToolExecutor {
  const stubDispatcher: ConnectorDispatcher = {
    dispatch(): Promise<unknown> {
      return Promise.reject(new Error(refusal));
    },
  };
  return new ToolExecutor(
    bindConsentChannel(ctx.consentImpl, clientId),
    localIndex,
    stubDispatcher,
    undefined,
    NULL_EGRESS_SINK,
    ctx.options.policyHitl ?? NO_POLICY_OVERLAY,
  );
}
