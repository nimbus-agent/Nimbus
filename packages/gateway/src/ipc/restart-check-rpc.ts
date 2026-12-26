/**
 * `gateway.restartCheck`: what `nimbus init` asks before it offers to restart this gateway: is the
 * folder already loaded, would a restart interrupt something, and does the desktop app run this
 * gateway. Numbers and yes/no answers only. Owner's `cli`/`ui` connections; FORBIDDEN_OVER_LAN (I5);
 * not on the desktop's allowlist (I7).
 */
import { isAbsolute, resolve } from "node:path";

import { asRecord } from "../connectors/unknown-record.ts";
import { isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

export type RestartCheckResult = {
  /** This gateway read the folder from nimbus.toml when it started. */
  readonly rootLoaded: boolean;
  readonly pendingApprovals: number;
  /** Work a restart would cut off. Connector syncs and briefs only read and run again: not counted. */
  readonly runningTasks: number;
  /** The desktop app is connected; it starts the gateway again by itself after a stop. */
  readonly desktopApp: boolean;
};

export type RestartCheckContext = {
  readonly callerKind: ClientKind;
  readonly isRootLoaded: (path: string) => boolean;
  readonly pendingApprovals: () => number;
  /** One count per kind of work. */
  readonly runningTasks: readonly (() => number)[];
  readonly desktopApp: () => boolean;
};

export function handleRestartCheck(params: unknown, ctx: RestartCheckContext): RestartCheckResult {
  if (!isOwnerWriteKind(ctx.callerKind)) {
    throw new RpcMethodError(
      -32603,
      "ERR_OWNER_ONLY: gateway.restartCheck is only for the Nimbus CLI and desktop app",
    );
  }
  const root = asRecord(params)?.["root"];
  if (typeof root !== "string" || !isAbsolute(root)) {
    throw new RpcMethodError(-32602, "gateway.restartCheck requires an absolute root path");
  }
  return {
    rootLoaded: ctx.isRootLoaded(resolve(root)),
    pendingApprovals: ctx.pendingApprovals(),
    runningTasks: ctx.runningTasks.reduce((sum, count) => sum + count(), 0),
    desktopApp: ctx.desktopApp(),
  };
}
