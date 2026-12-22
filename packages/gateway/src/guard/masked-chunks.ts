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
 * The index at or before `at` where no candidate of `text` spans the cut: moved back to the start of any
 * candidate that does, until none does. 0 when there is no such place.
 */
export function safeCut(text: string, at: number): number {
  const cands = extractIdentifiers(text);
  let cut = at;
  let moved = true;
  while (moved && cut > 0) {
    moved = false;
    for (const c of cands) {
      if (c.start < cut && cut < c.end) {
        cut = c.start;
        moved = true;
      }
    }
  }
  return cut;
}

/** How much of `held` to send now: through its last line break, or a safe cut once it is past the limit. */
export function flushPoint(held: string): number {
  const cut = held.lastIndexOf("\n") + 1;
  if (held.length - cut <= CHUNK_HOLD_LIMIT) return cut;
  const at = held.length - CHUNK_HOLD_TAIL;
  const safe = safeCut(held, at);
  if (safe > cut) return safe;
  return held.length > CHUNK_HOLD_HARD_LIMIT ? at : cut;
}

/** One stream's token sink: `push` each token, `end` once the stream is over (before its last frame). */
export class MaskedChunkStream {
  private held = "";

  constructor(
    private readonly send: (text: string) => void,
    /** Read at every token, so a connection that declares its kind mid-stream is served by its new kind. */
    private readonly isOwner: () => boolean,
  ) {}

  push(text: string): void {
    if (this.isOwner()) {
      const out = this.held + text;
      this.held = "";
      this.send(out);
      return;
    }
    this.held += text;
    const cut = flushPoint(this.held);
    if (cut === 0) return;
    const out = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    this.send(out);
  }

  /** Sends whatever is still held. */
  end(): void {
    if (this.held === "") return;
    const out = this.held;
    this.held = "";
    this.send(out);
  }
}
