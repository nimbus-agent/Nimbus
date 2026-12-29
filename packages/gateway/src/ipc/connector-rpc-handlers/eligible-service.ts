import { modelWriteServices } from "../../connectors/connector-writes/enablement-store.ts";
import type { ConnectorWriteRow } from "../../connectors/connector-writes/types.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";

/** A service id that has at least one connector write; anything else is refused. */
export function requireEligibleService(
  raw: unknown,
  rows: readonly ConnectorWriteRow[] | undefined,
): string {
  if (typeof raw !== "string" || !modelWriteServices(rows).includes(raw)) {
    throw new ConnectorRpcError(
      -32602,
      "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE: that service has no connector writes",
    );
  }
  return raw;
}
