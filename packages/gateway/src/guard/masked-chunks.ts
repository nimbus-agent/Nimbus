/**
 * Streamed text to a connection that is not the owner's (I67, ruling F-1). The mask works on one frame at a
 * time, and a model streams a value such as `jane@cust.com` or `+1 415 555 0100` over several tokens, so no
 * single token frame holds a whole value. For such a connection the tokens are held and sent as larger chunks,
 * each of which the session's transform masks whole: up to each line break (an email, a phone or a name never
 * spans one), at the end of the stream, and once more than `CHUNK_HOLD_LIMIT` characters wait with no line
 * break, all but the last `CHUNK_HOLD_TAIL` characters, cut where no candidate value spans the cut. The
 * owner's connections get each token as it comes, as before.
 */
import { extractIdentifiers } from "./extract.ts";

/** Held characters past which a chunk is sent without a line break. */
export const CHUNK_HOLD_LIMIT = 4096;
/** Characters kept back from such a chunk, so a value still arriving is not cut. */
export const CHUNK_HOLD_TAIL = 64;
/**
 * Stated bound: held characters past which a chunk is cut at `CHUNK_HOLD_TAIL` from the end even when a
 * candidate spans the cut (a run of capitalized words or digits this long, with no line break).
 */
export const CHUNK_HOLD_HARD_LIMIT = 4 * CHUNK_HOLD_LIMIT;

/**
 * Held characters that must arrive after a check that found no safe cut before the next check, so a long
 * line of chained candidates (Title Case words, digit groups) is not rescanned on every token.
 */
export const CHUNK_RECHECK_STEP = 1024;

/** The span of one candidate value; `safeCut` reads only these two fields. */
export interface CutSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * The index at or before `at` where no candidate of `text` spans the cut: moved back to the start of any
 * candidate that does, until none does. 0 when there is no such place. One pass over the candidates sorted
 * by start, last first: the cut only moves left, so a candidate that starts at or after the cut can never
 * span it again, and each one is read once (O(n log n), never the fixed-point rescan).
 */
export function safeCut(
  text: string,
  at: number,
  cands: readonly CutSpan[] = extractIdentifiers(text),
): number {
  const byStartDesc = cands.slice().sort((x, y) => y.start - x.start);
  let cut = at;
  for (const c of byStartDesc) {
    if (cut <= 0) break;
    if (c.start < cut && cut < c.end) cut = c.start;
  }
  return cut;
}

/**
 * How much of `held` to send now: through its last line break, or a safe cut once it is past the limit.
 * Below `CHUNK_HOLD_HARD_LIMIT`, a held length under `recheckAt` skips the safe-cut search (the caller's
 * last search found none); past it, the chunk is cut at a safe place or, failing that, at `CHUNK_HOLD_TAIL`.
 */
export function flushPoint(held: string, recheckAt = 0, find: typeof safeCut = safeCut): number {
  const cut = held.lastIndexOf("\n") + 1;
  if (held.length - cut <= CHUNK_HOLD_LIMIT) return cut;
  const hard = held.length > CHUNK_HOLD_HARD_LIMIT;
  if (!hard && held.length < recheckAt) return cut;
  const at = held.length - CHUNK_HOLD_TAIL;
  const safe = find(held, at);
  if (safe > cut) return safe;
  return hard ? at : cut;
}

/** One stream's token sink: `push` each token, `end` once the stream is over (before its last frame). */
export class MaskedChunkStream {
  private held = "";
  /** The held length the next safe-cut search waits for, after one that found none (0: search at once). */
  private recheckAt = 0;

  constructor(
    private readonly send: (text: string) => void,
    /** Read at every token, so a connection that declares its kind mid-stream is served by its new kind. */
    private readonly isOwner: () => boolean,
    /** The safe-cut search; tests pass a counting one. */
    private readonly find: typeof safeCut = safeCut,
  ) {}

  push(text: string): void {
    if (this.isOwner()) {
      const out = this.held + text;
      this.held = "";
      this.send(out);
      return;
    }
    this.held += text;
    const searched = this.held.length >= this.recheckAt;
    const cut = flushPoint(this.held, this.recheckAt, this.find);
    const out = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    // Still past the limit after a search: none was safe, so wait for more text before the next one.
    if (this.held.length - (this.held.lastIndexOf("\n") + 1) <= CHUNK_HOLD_LIMIT)
      this.recheckAt = 0;
    else if (searched) this.recheckAt = this.held.length + CHUNK_RECHECK_STEP;
    if (cut > 0) this.send(out);
  }

  /** Sends whatever is still held. */
  end(): void {
    if (this.held === "") return;
    const out = this.held;
    this.held = "";
    this.recheckAt = 0;
    this.send(out);
  }
}
