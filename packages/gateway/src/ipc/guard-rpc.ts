import type { Database } from "bun:sqlite";
import { getGuardContext } from "../guard/guard-context.ts";
import {
  abortActiveGuardRebuild,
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

/**
 * One per gateway: the job registry `guard.rebuildCancel { jobId }` looks in. The single-flight flag is
 * process-wide (`tryBeginGuardRebuild`), shared with the boot's background run; a cancel without a job id
 * aborts whichever run holds it.
 */
export interface GuardRebuildState {
  readonly registry: LongRunningJobRegistry;
}

export function newGuardRebuildState(): GuardRebuildState {
  return { registry: new LongRunningJobRegistry() };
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

/**
 * `guard.rebuildCancel { jobId? }`: aborts the run that holds the single-flight flag, boot's background
 * run included; the run stops at its next batch and can resume. With a `jobId` it aborts that job only.
 */
function cancelRebuild(params: unknown, state: GuardRebuildState): { cancelled: boolean } {
  if (params !== undefined && params !== null) {
    if (typeof params !== "object" || Array.isArray(params)) {
      throw new GuardRpcError(-32602, "guard.rebuildCancel takes an object");
    }
    const stray = Object.keys(params).filter((k) => k !== "jobId");
    if (stray.length > 0) {
      throw new GuardRpcError(
        -32602,
        `guard.rebuildCancel takes only jobId (got ${stray.join(", ")})`,
      );
    }
  }
  const jobId = (params as { jobId?: unknown } | null | undefined)?.jobId;
  if (jobId === undefined) return { cancelled: abortActiveGuardRebuild() };
  if (typeof jobId !== "string") throw new GuardRpcError(-32602, "params.jobId must be a string");
  return { cancelled: state.registry.cancel(jobId) };
}

function startRebuild(deps: GuardRpcDeps, state: GuardRebuildState): { jobId: string } {
  const ctx = getGuardContext();
  if (ctx === undefined) {
    throw new GuardRpcError(-32000, "ERR_GUARD_NOT_READY: the guard has not been set up yet");
  }
  const held = tryBeginGuardRebuild();
  if (held === undefined) {
    throw new GuardRpcError(
      -32000,
      "ERR_GUARD_REBUILD_RUNNING: a guard rebuild is already running (it may be the one started at boot); `nimbus guard status` shows when it is done",
    );
  }
  const handle = state.registry.start({
    jobIdPrefix: "guardrebuild",
    progressMethod: "guard.rebuildProgress",
    doneMethod: "guard.rebuildDone",
    errorMethod: "guard.rebuildError",
    emit: deps.notify,
    run: async (progress, signal) => {
      const both = heldOrJob(signal, held.signal);
      try {
        // Let the response carrying the job id go out before the rebuild starts.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        return await rebuildGuardFingerprints(deps.db, ctx, {
          signal: both.signal,
          fresh: true, // the owner asked: re-mark every item under the current context
          onProgress: (done, total) => progress({ done, total }),
        });
      } finally {
        both.dispose();
        endGuardRebuild();
      }
    },
  });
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

/**
 * One signal that fires when either the job's own or the single-flight holder's does; `dispose` removes
 * both listeners once the run ends, so a finished run leaves nothing attached to either signal.
 * `AbortSignal.any` would do the combining, but `audit:any` counts the bare word in code against its
 * no-grow baseline, and it gives no way to detach early.
 */
export function heldOrJob(
  job: AbortSignal,
  held: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const both = new AbortController();
  const onAbort = (): void => both.abort();
  const sources = [job, held];
  for (const s of sources) {
    if (s.aborted) both.abort();
    else s.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: both.signal,
    dispose: () => {
      for (const s of sources) s.removeEventListener("abort", onAbort);
    },
  };
}
