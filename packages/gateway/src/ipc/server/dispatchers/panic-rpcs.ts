import { DelegationStore } from "../../../engine/delegation-store.ts";
import { NamespaceStore } from "../../../federation/namespace-store.ts";
import { TeamVaultStore } from "../../../teamvault/team-vault-store.ts";
import {
  dispatchPanicRpc,
  PanicRpcError,
  type PanicRunGuard,
  panicRpcDepsFrom,
} from "../../panic-rpc.ts";
import {
  dispatchTeamRevokePeerRpc,
  type RevokePeerDeps,
  TeamRevokePeerError,
} from "../../team-revoke-peer-rpc.ts";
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

/** `team.revokePeer`'s stores, read at call time; `undefined` without an index or policy store. */
function revokePeerDepsFrom(options: CreateIpcServerOptions): RevokePeerDeps | undefined {
  const index = options.localIndex;
  const policy = options.panicPolicy;
  if (index === undefined || policy === undefined) return undefined;
  const db = index.getDatabase();
  return {
    db,
    lanPeers: index,
    grants: new NamespaceStore(db),
    teamVaultGrants: new TeamVaultStore(db),
    delegations: new DelegationStore(db),
    policy: policy.store,
    now: () => Date.now(),
  };
}

/**
 * `team.revokePeer` (`nimbus team revoke-peer`, the peer side of panic): routed with the
 * CONNECTION's declared kind, which the handler checks first (owner write kinds only, I63).
 * LAN-refused by the `team` namespace entry in `ipc/lan-rpc.ts`.
 */
async function tryDispatchTeamRevokePeer(
  ctx: ServerCtx,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  try {
    const out = await dispatchTeamRevokePeerRpc(
      "team.revokePeer",
      params,
      ctx.getClientKind(clientId),
      () => revokePeerDepsFrom(ctx.options),
    );
    if (out.kind === "hit") return out.value;
  } catch (e) {
    if (e instanceof TeamRevokePeerError) throw new RpcMethodError(e.rpcCode, e.message);
    throw e;
  }
  return phase4RpcSkipped;
}

/**
 * `panic.plan` / `panic.run` (`nimbus panic`) and `team.revokePeer`: routed with the CONNECTION's
 * declared kind, which each handler checks first (owner write kinds only, I63). The running objects
 * are read from the options at call time. LAN-refused by the `panic` and `team` namespace entries in
 * `ipc/lan-rpc.ts`.
 */
export async function tryDispatchPanicRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (method === "team.revokePeer") return tryDispatchTeamRevokePeer(ctx, params, clientId);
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
