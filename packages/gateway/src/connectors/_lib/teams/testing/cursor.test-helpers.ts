import { encodeNimbusJsonCursor } from "../../../nimbus-json-cursor.ts";
import { TEAMS_CURSOR_PREFIX } from "../cursor.ts";

// Helper: encode an arbitrary object (not necessarily a valid cursor) with the
// Teams prefix so decodeNimbusJsonCursorPayload succeeds and structural
// validation inside decodeTeamsSyncCursor / isTeamsCursorV1 is exercised.
export function encodeRaw(payload: unknown): string {
  return encodeNimbusJsonCursor(TEAMS_CURSOR_PREFIX, payload);
}
