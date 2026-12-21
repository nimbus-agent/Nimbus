import {
  dispatchPanicRpc,
  PanicRpcError,
  type PanicRunGuard,
  panicRpcDepsFrom,
} from "../../panic-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import type { CreateIpcServerOptions } from "../options.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** One single-flight guard per gateway (its options object), so a second run is refused. */
const guards = new WeakMap<CreateIpcServerOptions, PanicRunGuard>();

function guardFor(options: CreateIpcServerOptions): PanicRunGuard {
  let g = guards.get(options);
  if (g === undefined) {
    g = { inFlight: false };
    guards.set(options, g);
  }
  return g;
}

/**
 * `panic.plan` / `panic.run` (`nimbus panic`): routed with the CONNECTION's declared kind, which the
 * handler checks first (owner write kinds only, I63). The running objects are read from the options
 * at call time. LAN-refused by the `panic` namespace entry in `ipc/lan-rpc.ts`.
 */
export async function tryDispatchPanicRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("panic.")) return phase4RpcSkipped;
  try {
    const out = await dispatchPanicRpc(
      method,
      params,
      ctx.getClientKind(clientId),
      () => panicRpcDepsFrom(ctx.options),
      guardFor(ctx.options),
    );
    if (out.kind === "hit") return out.value;
  } catch (e) {
    if (e instanceof PanicRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return phase4RpcSkipped;
}
