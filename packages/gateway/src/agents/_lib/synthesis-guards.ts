/**
 * Two honesty guards around a synthesis attempt, split out of `synthesize.ts`.
 *
 * Both exist so the footer a reader sees is TRUE. Before them, `used: true` only meant "the model
 * returned non-empty text that passed the contract", so a brief with nothing to rewrite (an empty
 * decisions window, a glossary list whose entries all sit in the reserved `## Terms`) — or a model
 * that echoed the deterministic render back — was stamped "Synthesized by <model>". Neither guard
 * can make a brief say less (I31): each only decides that the model's turn changed nothing, and in
 * both cases the reader gets the deterministic render.
 */

/** A whole-line italic note (`_generated in 0.1 s_`, `_No decisions found._`): chrome, not prose. */
const ITALIC_LINE = /^_.*_$/;
const HEADING_LINE = /^#{1,6}\s/;

/**
 * Does the rewritable half of a brief hold any prose for a model to rewrite? Headings, blank
 * lines and whole-line italic notes (the latency footer, the empty-state placeholder) are
 * chrome. A body made only of those has nothing to rewrite, so the model is not prompted.
 *
 * Errs toward "nothing to rewrite" only for chrome-only bodies, which can never be made more
 * informative by a rewrite; any line of real text keeps the model call.
 */
export function hasRewritableProse(body: string): boolean {
  return body.split(/\r?\n/).some((raw) => {
    const line = raw.trim();
    return line !== "" && !HEADING_LINE.test(line) && !ITALIC_LINE.test(line);
  });
}

/** Whitespace-insensitive form of a brief for the "did the model change anything" comparison. */
function comparable(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => l !== "" && !ITALIC_LINE.test(l))
    .join("\n");
}

/**
 * True when the reassembled rewrite says exactly what the deterministic render says, ignoring
 * whitespace and whole-line italic notes (a model may keep or drop the latency footer).
 */
export function unchangedFromDeterministic(deterministic: string, reassembled: string): boolean {
  return comparable(deterministic) === comparable(reassembled);
}
