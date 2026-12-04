import type { Database } from "bun:sqlite";

/**
 * The egress-ledger head feed (Phase 8.5).
 *
 * A late-bound, module-level feed in the shape of `setGatewayEventBroadcast`: the emit function is
 * handed in at bind time, so `egress/` imports nothing from `ipc/`. `appendEgressEntry` calls
 * `noteEgressAppended` as its last statement; the hook does NO database work and never throws.
 * Only the coalesced flush reads the database, and only committed state, so a rolled-back or
 * failed append never ticks. The payload is the head id and row count ONLY, never a row field.
 */

/** Coalescing window: appends inside one window give one tick. */
export const EGRESS_FEED_COALESCE_MS = 250;

export interface EgressHeadTick {
  readonly headId: number;
  readonly rowCount: number;
}

export interface EgressFeedOptions {
  readonly coalesceMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

interface BoundFeed {
  readonly db: Database;
  readonly emit: (tick: EgressHeadTick) => void;
  readonly coalesceMs: number;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  lastHeadId: number;
  timer: unknown;
  armed: boolean;
}

let feed: BoundFeed | undefined;

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/** The two committed-state reads: newest row id (0 when empty) and `COUNT(*)`. */
export function readEgressHeadTick(db: Database): EgressHeadTick {
  const head = db.query(`SELECT id FROM egress_ledger ORDER BY id DESC LIMIT 1`).get() as
    | { id: number }
    | null
    | undefined;
  const count = db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get() as { n: number } | null;
  return { headId: head?.id ?? 0, rowCount: count?.n ?? 0 };
}

function arm(f: BoundFeed): void {
  f.armed = true;
  f.timer = f.setTimer(() => flush(f), f.coalesceMs);
}

function disarm(f: BoundFeed): void {
  if (!f.armed) return;
  f.clearTimer(f.timer);
  f.armed = false;
  f.timer = undefined;
}

function flush(f: BoundFeed): void {
  f.armed = false;
  f.timer = undefined;
  if (feed !== f) return;
  try {
    if (f.db.inTransaction) {
      arm(f);
      return;
    }
    const tick = readEgressHeadTick(f.db);
    if (tick.headId === f.lastHeadId) return;
    f.lastHeadId = tick.headId;
    f.emit(tick);
  } catch {
    // Observability stream: a closed database or a throwing emit must never surface.
  }
}

/**
 * Bind the feed to the gateway's own database. Reads the baseline head now, so the first tick is
 * for a genuinely new row. A second bind replaces the first. Returns an unbind.
 */
export function bindEgressFeed(
  db: Database,
  emit: (tick: EgressHeadTick) => void,
  opts: EgressFeedOptions = {},
): () => void {
  if (feed !== undefined) disarm(feed);
  const f: BoundFeed = {
    db,
    emit,
    coalesceMs: opts.coalesceMs ?? EGRESS_FEED_COALESCE_MS,
    setTimer: opts.setTimer ?? defaultSetTimer,
    clearTimer: opts.clearTimer ?? defaultClearTimer,
    lastHeadId: readEgressHeadTick(db).headId,
    timer: undefined,
    armed: false,
  };
  feed = f;
  return () => {
    disarm(f);
    if (feed === f) feed = undefined;
  };
}

/** The append hook. No database work; never throws. */
export function noteEgressAppended(db: Database): void {
  try {
    const f = feed;
    if (f === undefined || f.db !== db) return;
    if (!f.armed) arm(f);
  } catch {
    // runs after the row is written; a throw would read as an append failure
  }
}
