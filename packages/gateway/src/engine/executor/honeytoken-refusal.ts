import { redactHoneytokens } from "../../honeytoken/match.ts";
import type { PlannedAction } from "../types.ts";

/** I69: what the caller of a refused action is told. */
export { CONTENT_REFUSED as HONEYTOKEN_REFUSAL } from "../../honeytoken/report.ts";

/** The refused action as its audit and ledger rows keep it: the type, and no payload. */
export function withoutPayload(action: PlannedAction): PlannedAction {
  return { type: redactHoneytokens(action.type), payload: { redacted: "honeytoken" } };
}
