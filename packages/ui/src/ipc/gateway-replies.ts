import type { DiagSnapshot } from "./types";

/** The slice of the IPC client these helpers need (keeps them testable without the Tauri bridge). */
interface RpcCaller {
  call(method: string, params?: unknown): Promise<unknown>;
}

/** `db.getMeta` replies `{ value: string | null }` (gateway `diagnostics-rpc.ts` `rpcDbGetMeta`), never a bare value. */
export async function getMeta(client: RpcCaller, key: string): Promise<string | null> {
  const res = await client.call("db.getMeta", { key });
  const v = typeof res === "object" && res !== null ? (res as { value?: unknown }).value : null;
  return typeof v === "string" ? v : null;
}

/** Items in the local index, read from `diag.snapshot`'s `index.totalItems`. */
export function diagItemCount(snap: DiagSnapshot | null | undefined): number {
  const n = snap?.index?.totalItems;
  return typeof n === "number" ? n : 0;
}

/**
 * Connectors that are set up. `diag.snapshot`'s `connectorHealth` also has a `not_configured` row
 * for every connector nobody set up.
 */
export function diagConnectorCount(snap: DiagSnapshot | null | undefined): number {
  const h = snap?.connectorHealth;
  return Array.isArray(h) ? h.filter((row) => row.state !== "not_configured").length : 0;
}
