import { ACCESS_DRAFT_METHOD, AccessRpcError, accessDraft } from "../../access-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** `access.draft` (I72 (f)): routed with the connection's id and declared kind, because it asks the owner there. */
export async function tryDispatchAccessRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  const { localIndex, configDir, accessDraft: slot } = ctx.options;
  if (method !== ACCESS_DRAFT_METHOD || localIndex === undefined) return phase4RpcSkipped;
  try {
    return await accessDraft(
      params,
      { db: localIndex.getDatabase(), configDir, handle: slot?.current() },
      { kind: ctx.getClientKind(clientId), clientId },
    );
  } catch (error) {
    if (error instanceof AccessRpcError) throw new RpcMethodError(error.rpcCode, error.message);
    throw error;
  }
}
