import { redactHoneytokens } from "../../honeytoken/match.ts";
import { CONTENT_REFUSED } from "../../honeytoken/report.ts";
import type { PlannedAction } from "../types.ts";

/** I69: what the caller of a refused action is told. */
export const HONEYTOKEN_REFUSAL = CONTENT_REFUSED;

/** The refused action as its audit and ledger rows keep it: the type, and no payload. */
export function withoutPayload(action: PlannedAction): PlannedAction {
  return { type: redactHoneytokens(action.type), payload: { redacted: "honeytoken" } };
}
