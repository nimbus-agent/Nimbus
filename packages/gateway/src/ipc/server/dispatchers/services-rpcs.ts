import { dispatchServicesRpc, ServicesRpcError } from "../../services-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/**
 * `services.list` / `services.show` (Phase 8 S1d-1) - the read-time service view over the declared
 * services and the fetched repo files, from the local index. CLI-only: LAN-forbidden by the `services`
 * namespace entry (I5) and absent from the Tauri allowlist (I7).
 */
export async function tryDispatchServicesRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
): Promise<unknown> {
  if (!method.startsWith("services.") || ctx.options.localIndex === undefined) {
    return phase4RpcSkipped;
  }
  try {
    const out = await dispatchServicesRpc(method, params, {
      db: ctx.options.localIndex.getDatabase(),
    });
    if (out.kind === "hit") return out.value;
  } catch (e) {
    if (e instanceof ServicesRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return phase4RpcSkipped;
}
