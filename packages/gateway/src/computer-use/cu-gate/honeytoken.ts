import { redactHoneytokens } from "../../honeytoken/match.ts";
import { CONTENT_REFUSED, caughtHoneytoken } from "../../honeytoken/report.ts";
import type { ActionArmContext } from "./action-audit.ts";
import {
  CuGateError,
  type OpenSessionRequest,
  type RunActionOutput,
  type RunActionRequest,
} from "./types.ts";

/** I69 on the computer-use gate: a planted decoy is refused before anything is classified, asked or done. */

export function assertNoHoneytoken(req: OpenSessionRequest): void {
  if (caughtHoneytoken(req, "computer", "computer.sessionOpen")) {
    throw new CuGateError("ERR_CONTENT_REFUSED", CONTENT_REFUSED);
  }
}

/** The model's own description as the audit rows keep it. */
export function auditedDescription(req: RunActionRequest): string | null {
  const description = req.modelDescription ?? null;
  return description === null ? null : redactHoneytokens(description);
}

/** The refusal of an action whose request, or the terminal text put together so far, holds a decoy; else `undefined`. */
export function honeytokenRefusal(
  ctx: ActionArmContext,
  what: unknown,
): RunActionOutput | undefined {
  if (!caughtHoneytoken(what, "computer", ctx.req.kind)) return undefined;
  ctx.audit.outcome = "refused_before_consent";
  ctx.audit.observedTarget = "refused: a planted credential was in the action";
  ctx.audit.stage = "done";
  return { outcome: ctx.audit.outcome };
}
