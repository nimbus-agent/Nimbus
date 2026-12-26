import {
  SECURITY_RESPOND_METHOD,
  SecurityRespondRpcError,
  securityRespond,
} from "../../security-respond-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** `security.respond`: routed with the connection's id and declared kind, because it asks the owner there. */
export async function tryDispatchSecurityRespondRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  const slot = ctx.options.securityTriage;
  if (method !== SECURITY_RESPOND_METHOD || slot === undefined) return phase4RpcSkipped;
  try {
    return await securityRespond(
      params,
      { makeExecutor: slot.make, ready: () => slot.ready() },
      { kind: ctx.getClientKind(clientId), clientId },
    );
  } catch (error) {
    if (error instanceof SecurityRespondRpcError) {
      throw new RpcMethodError(error.rpcCode, error.message);
    }
    throw error;
  }
}
