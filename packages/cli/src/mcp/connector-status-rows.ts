import { asOptionalRecord } from "../commands/as-record.ts";
import type { IPCClient } from "../ipc-client/index.ts";

/**
 * `connector.listStatus` without the connectors nobody set up: the gateway lists every connector it
 * knows, and one with no credential reads `status: "ok"` with a next sync there.
 */
export async function connectorStatusRows(client: Pick<IPCClient, "call">): Promise<unknown> {
  const rows: unknown = await client.call("connector.listStatus");
  if (!Array.isArray(rows)) return rows;
  return rows.filter((r) => asOptionalRecord(r)?.["healthState"] !== "not_configured");
}
