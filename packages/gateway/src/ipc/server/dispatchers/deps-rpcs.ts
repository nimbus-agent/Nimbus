import { DepsRpcError, dispatchDepsRpc } from "../../deps-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/**
 * `deps.auditHistory` (Phase 12 slice 8, W10): a package's version history per repository, from the local index.
 * Owner read kinds only (the CONNECTION's declared kind, checked in the module); LAN-forbidden by the `deps`
 * namespace entry (I5) and absent from the Tauri allowlist (I7). Served on a demo gateway: a read of the demo index.
 */
export async function tryDispatchDepsRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("deps.") || ctx.options.localIndex === undefined) {
    return phase4RpcSkipped;
  }
  try {
    const out = await dispatchDepsRpc(
      method,
      params,
      { db: ctx.options.localIndex.getDatabase() },
      { kind: ctx.getClientKind(clientId) },
    );
    if (out.kind === "hit") return out.value;
  } catch (e) {
    if (e instanceof DepsRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return phase4RpcSkipped;
}
