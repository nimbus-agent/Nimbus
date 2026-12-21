import {
  dispatchGuardRpc,
  type GuardRebuildState,
  GuardRpcError,
  newGuardRebuildState,
} from "../../guard-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import type { CreateIpcServerOptions } from "../options.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** One rebuild single-flight state per gateway (its options object). */
const states = new WeakMap<CreateIpcServerOptions, GuardRebuildState>();

function stateFor(options: CreateIpcServerOptions): GuardRebuildState {
  let s = states.get(options);
  if (s === undefined) {
    s = newGuardRebuildState();
    states.set(options, s);
  }
  return s;
}

/**
 * `guard.status` / `guard.rebuild` / `guard.rebuildCancel`: routed with the CONNECTION's declared kind, which the handler checks
 * first (I63). LAN-refused by the `guard` namespace entry in `ipc/lan-rpc.ts`.
 */
export function tryDispatchGuardRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("guard.")) return Promise.resolve(phase4RpcSkipped);
  try {
    const out = dispatchGuardRpc(
      method,
      params,
      ctx.getClientKind(clientId),
      () => {
        const index = ctx.options.localIndex;
        return index === undefined
          ? undefined
          : {
              db: index.getDatabase(),
              notify: (m, p) => ctx.broadcastNotification(m, p),
            };
      },
      stateFor(ctx.options),
    );
    if (out.kind === "hit") return Promise.resolve(out.value);
  } catch (e) {
    if (e instanceof GuardRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return Promise.resolve(phase4RpcSkipped);
}
