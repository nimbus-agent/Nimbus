import { runGuardApproval } from "../../../guard/guard-actions.ts";
import { getGuardContext } from "../../../guard/guard-context.ts";
import { guardIsOutOfDate } from "../../../guard/guard-freshness.ts";
import {
  dispatchGuardRevealRpc,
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
 * `guard.reveal` / `guard.revealList` / `guard.revealRevoke` (I67): the reveal's approval is asked on THIS
 * connection (`clientId`), typed and human-only (`runGuardApproval`). Async, so a domain error is remapped
 * here; anything else passes through unchanged.
 */
async function dispatchReveal(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  try {
    const out = await dispatchGuardRevealRpc(method, params, ctx.getClientKind(clientId), () => {
      const index = ctx.options.localIndex;
      if (index === undefined) return undefined;
      const db = index.getDatabase();
      return {
        db,
        approve: (payload) =>
          runGuardApproval(ctx, clientId, { type: "guard.reveal", payload: { ...payload } }),
        now: () => Date.now(),
        outOfDate: () => {
          const guard = getGuardContext();
          return guard !== undefined && guardIsOutOfDate(db, guard.salt);
        },
      };
    });
    return out.kind === "hit" ? out.value : phase4RpcSkipped;
  } catch (e) {
    if (e instanceof GuardRpcError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
}

/**
 * `guard.status` / `guard.rebuild` / `guard.rebuildCancel`, and the reveal methods: routed with the CONNECTION's declared kind,
 * which the handler checks first (I63). LAN-refused by the `guard` namespace entry in `ipc/lan-rpc.ts`.
 */
export function tryDispatchGuardRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (!method.startsWith("guard.")) return Promise.resolve(phase4RpcSkipped);
  if (method.startsWith("guard.reveal")) return dispatchReveal(ctx, method, params, clientId);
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
