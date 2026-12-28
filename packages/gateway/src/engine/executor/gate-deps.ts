import type { RemoteApprovalOutcome } from "../delegated-approval.ts";
import type { DelegationReader } from "../delegation-store.ts";

/**
 * Optional multi-user/delegated-HITL wiring (Slice 2). When present, the gate routes a HITL
 * action's approval to an active in-scope delegate before falling back to the local owner prompt.
 */
export interface ExecutorDelegationDep {
  readonly store: DelegationReader;
  /** I18: the answering delegate's operator identity must be valid. */
  readonly isOperatorValid: () => boolean;
  /** Route the approval request to the delegate over federation; resolve with their answer. */
  readonly requestRemote: (actionType: string) => Promise<RemoteApprovalOutcome>;
  /**
   * Route a type-to-confirm request (a Wave 4 write) to the delegate, who must answer with the
   * typed text. Absent: a Wave 4 write is never delegated and the local owner types it (I20).
   * Nothing supplies it yet (D0c's ChatOps card will).
   */
  readonly requestRemoteConfirmed?: (
    actionType: string,
    confirmText: string,
  ) => Promise<RemoteApprovalOutcome>;
  /**
   * What the audit row records as the source of a delegated answer (SA1): `delegate` by default,
   * `remote` for the ChatOps delegation, which answers from a chat card.
   */
  readonly answerSource?: "delegate" | "remote";
}

/**
 * I22 — the tighten-only HITL overlay from a signature-verified org policy.
 *
 * The consumer of `EnforcedPolicy.hitlRequired`, the monotonic union (baseline ∪ `[policy.hitl]
 * require`) that `PolicyGate` computes; until 2026-08-16 nothing read it, so a policy gated nothing.
 *
 * It can only ADD. `gate()` ORs this with `HITL_REQUIRED.has(action.type)`, so no policy (signed,
 * unsigned, hostile or wrong) can take a type OUT of the frozen set: that is why it is compatible
 * with I2's "cannot be bypassed or configured away". The frozen set is the floor, policy a ratchet.
 */
export interface ExecutorPolicyDep {
  readonly isHitlRequiredByPolicy: (actionType: string) => boolean;
}

/**
 * The explicit "no org policy applies here" overlay, named (as `NULL_EGRESS_SINK` is, I29) so every
 * `new ToolExecutor(...)` site states its choice and a forgotten one is a missing argument, not a
 * silent default. An enforcement test pins that every production site passes one or the other.
 */
export const NO_POLICY_OVERLAY: ExecutorPolicyDep = Object.freeze({
  isHitlRequiredByPolicy: () => false,
});

/** Per-call facts the caller (gateway code, never the model) knows about an action. */
export interface ExecuteOptions {
  /** The door found the row's `before` reader unlisted: `unavailable (failed)`, no read runs. */
  readonly beforeReaderUnlisted?: boolean;
  /** A bound row's prepare tool was unlisted: refused (`prepare: tool unavailable`); no read. */
  readonly prepareToolUnlisted?: boolean;
}
