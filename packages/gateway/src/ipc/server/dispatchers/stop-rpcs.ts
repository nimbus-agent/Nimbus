/** Wires `gateway.stop` to the shutdown that the gateway's start bound (`setStopHandler`). */
import { handleGatewayStop } from "../../stop-rpc.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";

export function tryDispatchStopRpc(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  if (method !== "gateway.stop") return Promise.resolve(phase4RpcSkipped);
  // `Promise.try`: a refusal is a rejection, as from every other dispatcher.
  return Promise.try(handleGatewayStop, params, {
    callerKind: ctx.getClientKind(clientId),
    handler: ctx.options.stopHandler,
    pid: process.pid,
  });
}
