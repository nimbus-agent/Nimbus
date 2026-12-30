/** `federation.requestApproval`: a paired colleague asks the person here to decide as their delegate. */

import { appendAuditEntry } from "../../db/audit-chain.ts";
import { questionWindowMs, WAY_BACK_MS } from "../../federation/question-window.ts";
import { isActionTypeId } from "../../util/approval-pending.ts";
import {
  type FederationRpcContext,
  FederationRpcError,
  peerGone,
  requireString,
} from "./context.ts";

/**
 * Delegate-side (I20): the colleague's gateway routes one of its approvals here and gets the decision
 * as the result; it checks the delegation itself before the answer counts. `peerId` is that
 * colleague's id, set by the transport from the encrypted connection.
 *
 * Only the action's type crosses the wire, and the person here reads it, so it must look like one: a
 * colleague cannot write a sentence into the question. While the sign-in here is invalid nobody is
 * asked (I18, I20). The colleague is not told why, like at the other gates; their gateway then asks
 * them.
 */
export async function decideForPeer(
  ctx: FederationRpcContext,
  rec: Record<string, unknown>,
): Promise<{ approved: boolean; outcome: "answered" | "no_answer" }> {
  const actionType = requireString(rec, "actionType");
  const ownerPeerId = requireString(rec, "peerId");
  if (!isActionTypeId(actionType)) {
    throw new FederationRpcError(
      -32602,
      "ERR_INVALID_PARAMS: actionType must be the type of an action, like jira.issue.create",
    );
  }
  const audit = (decision: string): void => auditDecision(ctx, ownerPeerId, actionType, decision);
  if (ctx.identityGuard?.enabled === true && !ctx.identityGuard.isOperatorValid()) {
    audit("identity_invalid");
    throw new FederationRpcError(
      -32000,
      "ERR_DELEGATE_UNAVAILABLE: this gateway cannot decide for you now",
    );
  }
  const end = {
    ms: questionWindowMs(ctx.consentTimeoutMs, rec["waitMs"], WAY_BACK_MS),
    gone: peerGone(ctx),
  };
  const verdict = (await ctx.delegateApproval?.({ actionType, ownerPeerId }, end)) ?? "no_answer";
  audit(verdict === "denied" ? "rejected" : verdict);
  return {
    approved: verdict === "approved",
    outcome: verdict === "no_answer" ? "no_answer" : "answered",
  };
}

/**
 * I4: `hitlStatus` is consent-gate-output-only — never written as approved/rejected outside
 * `executor.gate()`. This row records the *delegate's* answer to a federated request, not a local
 * HITL-gated action, so the row is `not_required` and the decision lives in `federationJson.decision`
 * (the owner's own audit row carries the real gate-set hitlStatus).
 */
function auditDecision(
  ctx: FederationRpcContext,
  ownerPeerId: string,
  actionType: string,
  decision: string,
): void {
  appendAuditEntry(ctx.db, {
    actionType: "hitl.delegate.answered",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({ method: "federation.requestApproval", actionType }),
    timestamp: Date.now(),
    federationJson: JSON.stringify({ peer_id: ownerPeerId, action_type: actionType, decision }),
  });
}
