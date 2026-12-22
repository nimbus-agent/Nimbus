import type { Database } from "bun:sqlite";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { dbRun } from "../db/write.ts";
import type { GuardApprovalOutcome } from "../guard/guard-confirm.ts";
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
 *
 * Slice 2 (I67): `guard.reveal { itemId, forMs? }` lets agents see one item's customer identifiers until
 * it expires (default 1 h, at most 24 h), only after the owner's typed, human-only HITL approval
 * (`guard/guard-actions.ts`); `guard.revealList` and `guard.revealRevoke { itemId }` need none (a revoke
 * only narrows). All three are owner WRITE kinds only.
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

/** `guard.reveal`'s default and longest reveal (spec section 5: at most 24 h). */
export const GUARD_REVEAL_DEFAULT_MS = 3_600_000;
export const GUARD_REVEAL_MAX_MS = 86_400_000;

const REVEAL_METHODS = new Set(["guard.reveal", "guard.revealList", "guard.revealRevoke"]);

export interface GuardRevealDeps {
  db: Database;
  /** The owner's typed, human-only approval of the reveal, asked on the calling connection. */
  approve: (payload: GuardRevealPrompt) => Promise<GuardApprovalOutcome>;
  now: () => number;
  /** True while the guard is out of date (`guardIsOutOfDate`): a reveal then exempts nothing (ruling F-3). */
  outOfDate: () => boolean;
}

/**
 * What the owner is shown (and the gate's audit row keeps): the item, how long, and when it ends, both
 * readable (`for: 1 h`, `until: <local date and time>`), never raw milliseconds.
 */
export interface GuardRevealPrompt {
  itemId: string;
  for: string;
  until: string;
}

/** `45 s`, `30 min`, `1 h`, `1 h 30 min`, `24 h`. */
export function revealDurationText(ms: number): string {
  if (ms < 60_000) return `${String(Math.ceil(ms / 1000))} s`;
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${String(m)} min`;
  return m === 0 ? `${String(h)} h` : `${String(h)} h ${String(m)} min`;
}

/** A reveal's end in the gateway's local zone (the owner's machine). */
export const revealUntilText = (ms: number): string => new Date(ms).toLocaleString();

/**
 * `appliesAfterRebuild` is present (true) when the guard was out of date at approval: the reveal is recorded
 * but exempts nothing until the rebuild finishes (ruling F-3). `expired`: the owner answered after the reveal's
 * own end, so nothing was recorded.
 */
export type GuardRevealResult =
  | { revealed: true; itemId: string; expiresAt: number; appliesAfterRebuild?: true }
  | {
      revealed: false;
      itemId: string;
      reason: Exclude<GuardApprovalOutcome, "approved"> | "expired";
    };

export interface GuardRevealRow {
  itemId: string;
  expiresAt: number;
  revealedAt: number;
}

/** The params object with only `allowed` keys, or a -32602. */
function paramsOf(
  method: string,
  params: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new GuardRpcError(-32602, `${method} takes an object`);
  }
  const stray = Object.keys(params).filter((k) => !allowed.includes(k));
  if (stray.length > 0) {
    const takes = allowed.length === 0 ? "no params" : `only ${allowed.join(", ")}`;
    throw new GuardRpcError(-32602, `${method} takes ${takes} (got ${stray.join(", ")})`);
  }
  return params as Record<string, unknown>;
}

function itemIdOf(method: string, p: Record<string, unknown>): string {
  const itemId = p["itemId"];
  if (typeof itemId !== "string" || itemId.length === 0 || itemId.length > 1024) {
    throw new GuardRpcError(-32602, `${method}: params.itemId must be a non-empty string`);
  }
  return itemId;
}

/** `forMs`: absent is 1 h; a positive whole number of milliseconds, cut to 24 h. */
function forMsOf(p: Record<string, unknown>): number {
  const forMs = p["forMs"];
  if (forMs === undefined) return GUARD_REVEAL_DEFAULT_MS;
  if (typeof forMs !== "number" || !Number.isSafeInteger(forMs) || forMs <= 0) {
    throw new GuardRpcError(
      -32602,
      "guard.reveal: params.forMs must be a positive whole number of milliseconds",
    );
  }
  return Math.min(forMs, GUARD_REVEAL_MAX_MS);
}

async function reveal(params: unknown, deps: GuardRevealDeps): Promise<GuardRevealResult> {
  const p = paramsOf("guard.reveal", params, ["itemId", "forMs"]);
  const itemId = itemIdOf("guard.reveal", p);
  const forMs = forMsOf(p);
  if (deps.db.query("SELECT 1 FROM item WHERE id = ?").get(itemId) === null) {
    throw new GuardRpcError(-32000, "ERR_GUARD_UNKNOWN_ITEM: no item with that id in the index");
  }
  // The end is fixed when the owner is asked, so the prompt shows the exact time the reveal stops.
  const expiresAt = deps.now() + forMs;
  // The gate writes the audit row (`guard.reveal`, the answer and where it came from) either way.
  const outcome = await deps.approve({
    itemId,
    for: revealDurationText(forMs),
    until: revealUntilText(expiresAt),
  });
  if (outcome !== "approved") return { revealed: false, itemId, reason: outcome };
  const now = deps.now();
  // Answered after the reveal's own end: an already-expired row would reveal nothing, so none is written.
  if (expiresAt <= now) return { revealed: false, itemId, reason: "expired" };
  dbRun(
    deps.db,
    `INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET expires_at = excluded.expires_at, revealed_at = excluded.revealed_at`,
    [itemId, expiresAt, now],
  );
  return deps.outOfDate()
    ? { revealed: true, itemId, expiresAt, appliesAfterRebuild: true }
    : { revealed: true, itemId, expiresAt };
}

function revealList(params: unknown, deps: GuardRevealDeps): { reveals: GuardRevealRow[] } {
  paramsOf("guard.revealList", params, []);
  const rows = deps.db
    .query(
      "SELECT item_id, expires_at, revealed_at FROM guard_reveal WHERE expires_at > ? ORDER BY expires_at, item_id",
    )
    .all(deps.now()) as { item_id: string; expires_at: number; revealed_at: number }[];
  return {
    reveals: rows.map((r) => ({
      itemId: r.item_id,
      expiresAt: r.expires_at,
      revealedAt: r.revealed_at,
    })),
  };
}

/**
 * Ends an ACTIVE reveal now. No approval: it only narrows what agents see. Only an unexpired row counts and
 * is audited; an expired or missing one is "nothing to revoke" (`revoked: false`, no audit row), and an
 * expired row is left for the masker to ignore.
 */
function revealRevoke(params: unknown, deps: GuardRevealDeps): { revoked: boolean } {
  const itemId = itemIdOf("guard.revealRevoke", paramsOf("guard.revealRevoke", params, ["itemId"]));
  const now = deps.now();
  const removed =
    dbRun(deps.db, "DELETE FROM guard_reveal WHERE item_id = ? AND expires_at > ?", [itemId, now])
      .changes > 0;
  if (removed) {
    appendAuditEntry(deps.db, {
      actionType: "guard.revealRevoke",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({ itemId }),
      timestamp: now,
    });
  }
  return { revoked: removed };
}

/**
 * Route one reveal call: the method, the CONNECTION's kind (an owner write kind; never a param), the
 * gateway's wiring, then the handler (which checks the params before it asks anyone).
 */
export async function dispatchGuardRevealRpc(
  method: string,
  params: unknown,
  callerKind: ClientKind,
  depsFor: () => GuardRevealDeps | undefined,
): Promise<RpcMissOrHit<GuardRevealResult | { reveals: GuardRevealRow[] } | { revoked: boolean }>> {
  if (!REVEAL_METHODS.has(method)) return { kind: "miss" };
  if (!isOwnerWriteKind(callerKind)) throw refuse(method);
  const deps = depsFor();
  if (deps === undefined) {
    throw new GuardRpcError(-32000, "ERR_GUARD_UNAVAILABLE: this gateway has no local index");
  }
  if (method === "guard.reveal") return { kind: "hit", value: await reveal(params, deps) };
  if (method === "guard.revealList") return { kind: "hit", value: revealList(params, deps) };
  return { kind: "hit", value: revealRevoke(params, deps) };
}
