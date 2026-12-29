/**
 * `gateway.stop`: how `nimbus stop` ends this gateway, on every system. Windows has no signal a process could
 * answer (`process.kill` ends it at once), and a signal cannot be refused: while an approved infrastructure
 * change runs, a stop without `force` is refused here and nothing changes. Owner's `cli`/`ui` connections;
 * FORBIDDEN_OVER_LAN (I5); not on the desktop's allowlist (I7); no HTTP route (I13).
 */
import type { RunningChange } from "../connectors/lazy-mesh/iac-runner.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

export interface StopAnswer {
  /** False: refused, because `changes` run. True: this gateway is on its way out. */
  readonly stopping: boolean;
  readonly changes: readonly RunningChange[];
}

/** The gateway's shutdown as the IPC server sees it (`gateway-main/gateway-shutdown.ts`). */
export interface GatewayStopHandler {
  runningChanges(): readonly RunningChange[];
  request(force: boolean): StopAnswer;
}

export interface StopRpcContext {
  readonly callerKind: ClientKind;
  readonly handler: GatewayStopHandler | undefined;
  readonly pid: number;
}

export function handleGatewayStop(params: unknown, ctx: StopRpcContext): StopAnswer {
  if (!isOwnerWriteKind(ctx.callerKind)) {
    throw new RpcMethodError(
      -32603,
      "ERR_OWNER_ONLY: gateway.stop is only for the Nimbus CLI and desktop app",
    );
  }
  if (ctx.handler === undefined) {
    throw new RpcMethodError(-32601, "Method not found: gateway.stop");
  }
  const { pid, force } = asRecord(params) ?? {};
  // The caller read this pid from the state file: it means that gateway, not whichever holds the socket.
  if (pid !== ctx.pid) {
    throw new RpcMethodError(-32602, "gateway.stop: pid is not the process id of this gateway");
  }
  if (force !== undefined && typeof force !== "boolean") {
    throw new RpcMethodError(-32602, "gateway.stop: force must be true or false");
  }
  const { stopping, changes } = ctx.handler.request(force === true);
  return { stopping, changes: changes.map(({ what, startedAt }) => ({ what, startedAt })) };
}
