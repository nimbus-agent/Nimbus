import type { Database } from "bun:sqlite";
import { getGuardContext } from "../guard/guard-context.ts";
import {
  endGuardRebuild,
  type GuardStatus,
  guardStatus,
  rebuildGuardFingerprints,
  tryBeginGuardRebuild,
} from "../guard/guard-rebuild.ts";
import type { RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import { LongRunningJobRegistry } from "./_lib/long-running.ts";
import { isOwnerReadKind, isOwnerWriteKind } from "./_lib/owner-kinds.ts";
import type { ClientKind } from "./server/client-kind.ts";

/**
 * `guard.status` / `guard.rebuild` / `guard.rebuildCancel` (Phase 12 Wave 5, the customer-data guard, slice 1).
 *
 * `guard.status` returns counts only (no customer value, no hash, no item id), so it is served to the
 * owner READ kinds (`cli`, `ui`, `editor`; I63). `guard.rebuild` rewrites every fingerprint, so it is an
 * owner WRITE kind only. Both are refused over LAN (the `guard` namespace in `FORBIDDEN_OVER_LAN`) and
 * absent from the renderer allowlist, HTTP and every model or agent door.
 */

export class GuardRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = "GuardRpcError";
  }
}

export interface GuardRpcDeps {
  db: Database;
  notify: (method: string, params: Record<string, unknown>) => void;
}

/** One per gateway. The single-flight flag is process-wide (`tryBeginGuardRebuild`), shared with the boot's background run. */
export interface GuardRebuildState {
  readonly registry: LongRunningJobRegistry;
  /** The job `guard.rebuildCancel` aborts when it names none. */
  currentJobId: string | undefined;
}

export function newGuardRebuildState(): GuardRebuildState {
  return { registry: new LongRunningJobRegistry(), currentJobId: undefined };
}

function isEmptyParams(params: unknown): boolean {
  if (params === undefined || params === null) return true;
  return typeof params === "object" && !Array.isArray(params) && Object.keys(params).length === 0;
}

function refuse(method: string): GuardRpcError {
  return new GuardRpcError(
    -32000,
    `ERR_GUARD_FORBIDDEN_CLIENT: ${method} is served only to the owner's CLI and desktop, on a connection that declared its kind`,
  );
}

/** `guard.rebuildCancel { jobId? }`: aborts the job (the current one without a `jobId`); the run stops at its next batch and can resume. */
function cancelRebuild(params: unknown, state: GuardRebuildState): { cancelled: boolean } {
  const rec =
    params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const jobId = rec["jobId"] ?? state.currentJobId;
  if (jobId !== undefined && typeof jobId !== "string") {
    throw new GuardRpcError(-32602, "params.jobId must be a string");
  }
  return { cancelled: jobId === undefined ? false : state.registry.cancel(jobId) };
}

function startRebuild(deps: GuardRpcDeps, state: GuardRebuildState): { jobId: string } {
  const ctx = getGuardContext();
  if (ctx === undefined) {
    throw new GuardRpcError(-32000, "ERR_GUARD_NOT_READY: the guard has not been set up yet");
  }
  if (!tryBeginGuardRebuild()) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_REBUILD_RUNNING: a guard rebuild is already in progress",
    );
  }
  const handle = state.registry.start({
    jobIdPrefix: "guardrebuild",
    progressMethod: "guard.rebuildProgress",
    doneMethod: "guard.rebuildDone",
    errorMethod: "guard.rebuildError",
    emit: deps.notify,
    run: async (progress, signal) => {
      try {
        // Let the response carrying the job id go out before the rebuild starts.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        return await rebuildGuardFingerprints(deps.db, ctx, {
          signal,
          onProgress: (done, total) => progress({ done, total }),
        });
      } finally {
        endGuardRebuild();
      }
    },
  });
  state.currentJobId = handle.jobId;
  return handle;
}

/**
 * Route one `guard.*` call. Order: the method, the CONNECTION's kind (never a param), the gateway's
 * wiring, the params, then the single-flight check.
 */
export function dispatchGuardRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  depsFor: () => GuardRpcDeps | undefined,
  state: GuardRebuildState,
): RpcMissOrHit<GuardStatus | { jobId: string } | { cancelled: boolean }> {
  if (!["guard.status", "guard.rebuild", "guard.rebuildCancel"].includes(method)) {
    return { kind: "miss" };
  }
  const allowed =
    method === "guard.status" ? isOwnerReadKind(callerKind) : isOwnerWriteKind(callerKind);
  if (!allowed) throw refuse(method);
  const deps = depsFor();
  if (deps === undefined) {
    throw new GuardRpcError(-32000, "ERR_GUARD_UNAVAILABLE: this gateway has no local index");
  }
  if (method === "guard.rebuildCancel") return { kind: "hit", value: cancelRebuild(params, state) };
  if (!isEmptyParams(params)) throw new GuardRpcError(-32602, `${method} takes no params`);
  if (method === "guard.status") {
    return { kind: "hit", value: guardStatus(deps.db, getGuardContext()?.own) };
  }
  return { kind: "hit", value: startRebuild(deps, state) };
}
