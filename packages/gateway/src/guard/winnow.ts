/**
 * Winnowing (Schleimer, Wilkerson and Aiken, 2003) of the 8-word text-run fingerprints: of every window of
 * `GUARD_WINNOW_WINDOW` consecutive run hashes only the smallest is kept. Any copied passage of at least
 * `GUARD_TEXT_RUN_WORDS + GUARD_WINNOW_WINDOW - 1` words (11) holds a whole window, so it shares at least one
 * stored hash with its source; a copy of 8 to 10 words matches only sometimes. A matcher that checks every
 * run hash of the text it inspects (or winnows it the same way) keeps that guarantee.
 */

/** Words in one text run (`extract.ts` `extractTextRuns`). */
export const GUARD_TEXT_RUN_WORDS = 8;
/** Run hashes per winnowing window: one hash in about every four is stored. */
export const GUARD_WINNOW_WINDOW = 4;
/** The shortest copied passage, in words, that always shares a stored run (a common phrase is still ignored). */
export const GUARD_GUARANTEED_MATCH_WORDS = GUARD_TEXT_RUN_WORDS + GUARD_WINNOW_WINDOW - 1;

/** Lexicographic byte order; a shorter prefix sorts first. */
export function compareHashBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

/** Index in [start, end) of the smallest hash, ties to the rightmost. */
function rightmostMinIndex(hashes: readonly Uint8Array[], start: number, end: number): number {
  let best = start;
  for (let i = start + 1; i < end; i++) {
    const cur = hashes[i];
    const min = hashes[best];
    if (cur !== undefined && min !== undefined && compareHashBytes(cur, min) <= 0) best = i;
  }
  return best;
}

/**
 * The winnowed subset of `hashes` (in their order): the minimum of every window of `w` consecutive hashes,
 * ties to the rightmost, each kept once. Fewer than `w` hashes form one window. A `w` below 1 counts as 1
 * (every hash kept).
 */
export function winnowRunHashes(
  hashes: readonly Uint8Array[],
  w: number = GUARD_WINNOW_WINDOW,
): Uint8Array[] {
  const size = Number.isFinite(w) && w >= 1 ? Math.floor(w) : 1;
  const n = hashes.length;
  const out: Uint8Array[] = [];
  const seen = new Set<string>();
  let lastPicked = -1;
  const windows = Math.max(1, n - size + 1);
  for (let s = 0; s < windows && n > 0; s++) {
    const end = Math.min(n, s + size);
    const best = rightmostMinIndex(hashes, s, end);
    if (best === lastPicked) continue;
    lastPicked = best;
    const pick = hashes[best];
    if (pick === undefined) continue;
    const key = Buffer.from(pick).toString("hex");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pick);
  }
  return out;
}
