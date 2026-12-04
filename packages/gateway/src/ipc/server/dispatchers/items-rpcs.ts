import { dispatchItemsRpc, ItemsRpcError } from "../../items-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { RpcMethodError } from "../rpc-error.ts";

/**
 * `items.resolve` / `items.fetch` (Phase 8.5): the local-index lookup of an item by URL / branch / number, and
 * the targeted fetch-on-miss. Resolve is open to every kind; fetch is owner kinds only (checked in the module).
 */
export async function tryDispatchItemsRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("items.")) return phase4RpcSkipped;
  const localIndex = ctx.options.localIndex;
  if (localIndex === undefined) return phase4RpcSkipped;
  const { resolveFetchable, fetchItem } = ctx.options;
  try {
    const out = await dispatchItemsRpc(
      method,
      params,
      {
        db: localIndex.getDatabase(),
        ...(resolveFetchable === undefined ? {} : { resolveFetchable }),
        ...(fetchItem === undefined ? {} : { fetchItem }),
      },
      { kind: ctx.getClientKind(clientId) },
    );
    if (out.kind === "hit") return out.value;
  } catch (e) {
    if (e instanceof ItemsRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return phase4RpcSkipped;
}
