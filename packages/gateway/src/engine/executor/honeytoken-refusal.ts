import { redactHoneytokensIn } from "../../honeytoken/match.ts";
import type { PlannedAction } from "../types.ts";

/** I69: what the caller of a refused action is told. */
export { CONTENT_REFUSED as HONEYTOKEN_REFUSAL } from "../../honeytoken/report.ts";

/** The refused action as its audit and ledger rows keep it: what names and joins it, and no payload. */
export function withoutPayload({ payload: _payload, ...rest }: PlannedAction): PlannedAction {
  return { ...redactHoneytokensIn(rest), payload: { redacted: "honeytoken" } };
}
