import { runGuardApproval } from "../../../guard/guard-actions.ts";
import { dispatchHoneytokenRpc, HoneytokenRpcError } from "../../honeytoken-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/**
 * `honeytoken.*` (I69): routed with the CONNECTION's declared kind, which the handler checks first. Ending an alert
 * is approved on THIS connection by a person (`runGuardApproval`). LAN-refused by the `honeytoken` namespace entry in
 * `ipc/lan-rpc.ts`.
 */
export async function tryDispatchHoneytokenRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("honeytoken.")) return phase4RpcSkipped;
  const service = ctx.options.honeytokens;
  if (service === undefined) return phase4RpcSkipped;
  try {
    const out = await dispatchHoneytokenRpc(method, params, ctx.getClientKind(clientId), {
      service,
      approve: (payload) =>
        runGuardApproval(ctx, clientId, { type: "honeytoken.acknowledge", payload }),
    });
    return out.kind === "hit" ? out.value : phase4RpcSkipped;
  } catch (e) {
    if (e instanceof HoneytokenRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
}
