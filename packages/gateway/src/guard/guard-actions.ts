import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { bindConsentChannel, NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import type { ConnectorDispatcher } from "../engine/types.ts";
import { CONSENT_TIMED_OUT_MESSAGE, humanOnlyConsent } from "../ipc/consent.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import type { GuardActionType, GuardApprovalOutcome } from "./guard-confirm.ts";

/**
 * The owner's approval of one customer-data guard action (I67), or of ending a honeytoken alert (I69), asked on
 * the requesting connection.
 *
 * Imported only by the `guard-rpcs.ts` and `honeytoken-rpcs.ts` dispatchers: it builds a `ToolExecutor`, so the leaf the
 * executor itself reads (`guard-confirm.ts`) stays free of it.
 */

/**
 * Gate one guard action through the executor (the frozen HITL set, its typed confirm, the audit row) with
 * the consent channel of `clientId`, wrapped so that only a person's answer approves: a `--yes`, a script, a
 * delegate or an old client's approval becomes a decline (`not_a_person`) before the executor records it.
 * The executor is gate-only: the reveal is a local write, nothing is dispatched (I29: no egress).
 * Like `egress.prune`'s approval (`share-rpcs.ts`), except for the human-only wrapper.
 */
export async function runGuardApproval(
  ctx: ServerCtx,
  clientId: string,
  action: {
    type: GuardActionType | "honeytoken.acknowledge";
    payload: Record<string, unknown>;
  },
): Promise<GuardApprovalOutcome> {
  const index = ctx.options.localIndex;
  if (index === undefined) return "declined";
  let nonHuman = false;
  const stubDispatcher: ConnectorDispatcher = {
    dispatch(): Promise<unknown> {
      return Promise.reject(new Error("the guard approval gate does not dispatch to MCP"));
    },
  };
  const executor = new ToolExecutor(
    bindConsentChannel(
      humanOnlyConsent(ctx.consentImpl, () => {
        nonHuman = true;
      }),
      clientId,
    ),
    index,
    stubDispatcher,
    undefined,
    NULL_EGRESS_SINK,
    ctx.options.policyHitl ?? NO_POLICY_OVERLAY,
  );
  const gate = await executor.gate({ type: action.type, payload: action.payload });
  if (gate === "proceed") return "approved";
  if (nonHuman) return "not_a_person";
  return gate.status === "rejected" && gate.reason === CONSENT_TIMED_OUT_MESSAGE
    ? "no_answer"
    : "declined";
}
