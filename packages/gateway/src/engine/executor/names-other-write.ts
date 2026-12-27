import { rowNamedByToolId } from "../../connectors/connector-writes/preview.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import type { PlannedAction } from "../types.ts";

/**
 * Whether the payload's `mcpToolId` (bare or `<service>_<tool>`) names a connector-write row of
 * ANOTHER action type. The dispatcher picks the tool from that field, not from the type (the
 * gate consults the type only, I3), so this pairing is checked here and again at the dispatcher.
 */
export function namesOtherTypesWrite(
  action: PlannedAction,
  rows: readonly ConnectorWriteRow[],
): boolean {
  const named = action.payload?.["mcpToolId"];
  if (typeof named !== "string") return false;
  const hit = rowNamedByToolId(named, rows);
  return hit !== undefined && hit.actionType !== action.type;
}
