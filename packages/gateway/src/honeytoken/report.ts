import { findHoneytokensIn, redactHoneytokens } from "./match.ts";

/**
 * A sighting of a planted decoy, reported from places that must stay synchronous or are inside someone's
 * transaction (I69). `reportHoneytokenHit` only queues; the sink bound at boot writes the audit row and the alert on
 * a later macrotask. Before boot binds one there are no decoys to find.
 */

/** Where a decoy can be seen. `detail` beside it names the site or the item, never what was sent. */
export type HoneytokenPlace =
  | "action"
  | "code"
  | "computer"
  | "tool_request"
  | "ipc"
  | "http"
  | "model"
  | "child_env"
  | "log"
  | "index"
  | "commit"
  | "chat"
  | "share"
  | "peer";

export interface HoneytokenSighting {
  readonly honeytokenId: string;
  readonly place: HoneytokenPlace;
  readonly detail: string;
  readonly at: number;
}

export type HoneytokenSink = (sightings: readonly HoneytokenSighting[]) => void;

const DETAIL_MAX = 200;
let sink: HoneytokenSink | undefined;
let queue: HoneytokenSighting[] = [];
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;
let retryMs = RETRY_FIRST_MS;
/** The one pending flush, the first try or a retry. */
let pending: ReturnType<typeof setTimeout> | undefined;

function cancelPending(): void {
  clearTimeout(pending);
  pending = undefined;
}

function flushIn(ms: number): void {
  if (pending !== undefined) return;
  pending = setTimeout(flushHoneytokenSightings, ms);
  // A retry never keeps a process alive: shutdown flushes once more.
  if (ms > 0) pending.unref();
}

/** Called by the boot; tests bind and unbind their own. */
export function bindHoneytokenSink(next: HoneytokenSink | undefined): void {
  sink = next;
  queue = [];
  retryMs = RETRY_FIRST_MS;
  cancelPending();
}

/** Writes what is queued now. A sink that fails keeps its sightings and is tried again, at most a minute later. */
export function flushHoneytokenSightings(): void {
  cancelPending();
  if (sink === undefined || queue.length === 0) return;
  const batch = queue;
  queue = [];
  try {
    sink(batch);
    retryMs = RETRY_FIRST_MS;
  } catch {
    queue = [...batch, ...queue];
    process.stderr.write(
      "nimbus: [honeytoken] a sighting could not be recorded; it is kept and tried again\n",
    );
    flushIn(retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  }
}

export function reportHoneytokenHit(
  honeytokenIds: readonly string[],
  place: HoneytokenPlace,
  detail: string,
): void {
  if (sink === undefined || honeytokenIds.length === 0) return;
  const at = Date.now();
  const where = redactHoneytokens(detail).slice(0, DETAIL_MAX);
  for (const honeytokenId of honeytokenIds) {
    queue.push({ honeytokenId, place, detail: where, at });
  }
  flushIn(0);
}

/** Looks for a decoy in `value` and reports it. True when there is one: the caller refuses. */
export function caughtHoneytoken(value: unknown, place: HoneytokenPlace, detail: string): boolean {
  const ids = findHoneytokensIn(value);
  reportHoneytokenHit(ids, place, detail);
  return ids.length > 0;
}

/** What whoever sent it is told, an agent included: not that the value is a decoy. `nimbus status` tells the owner. */
export const CONTENT_REFUSED = "refused by the gateway; the owner can run `nimbus status`";

/** Thrown where a refusal is an error. The text names no decoy and quotes nothing. */
export class HoneytokenBlockedError extends Error {
  constructor() {
    super(`ERR_CONTENT_REFUSED: ${CONTENT_REFUSED}`);
    this.name = "HoneytokenBlockedError";
  }
}
