import { textOrNull } from "../util/json-values.ts";

/** The `sessionId` of an agent call's parameters or reply. */
export function sessionIdOf(v: unknown): string | null {
  return v !== null && typeof v === "object" && "sessionId" in v ? textOrNull(v.sessionId) : null;
}
