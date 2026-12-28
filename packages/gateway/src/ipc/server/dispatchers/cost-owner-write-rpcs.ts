import {
  COST_OWNER_WRITE_METHOD,
  CostOwnerWriteRpcError,
  costOwnerWrite,
} from "../../cost-owner-write-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** `cost.ownerWrite`: routed with the connection's id and declared kind, because it asks the owner there. */
export async function tryDispatchCostOwnerWriteRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  const slot = ctx.options.securityTriage;
  if (method !== COST_OWNER_WRITE_METHOD || slot === undefined) return phase4RpcSkipped;
  try {
    return await costOwnerWrite(
      params,
      { makeExecutor: slot.make, ready: () => slot.ready() },
      { kind: ctx.getClientKind(clientId), clientId },
    );
  } catch (error) {
    if (error instanceof CostOwnerWriteRpcError) {
      throw new RpcMethodError(error.rpcCode, error.message);
    }
    throw error;
  }
}
