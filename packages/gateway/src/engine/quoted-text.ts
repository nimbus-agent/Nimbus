/** A quote opens after a space or a bracket and closes before a space or punctuation: "Alice's" opens nothing. */
const OPENS = /[\s([{]/;
const CLOSES = /[\s)\]},.;:!?]/;
const PAIRS: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "\u201c": "\u201d",
};

function closingAt(text: string, close: string, from: number): number {
  for (let at = text.indexOf(close, from); at !== -1; at = text.indexOf(close, at + 1)) {
    const after = text[at + 1];
    if (after === undefined || CLOSES.test(after)) return at;
  }
  return -1;
}

/**
 * The question with its quoted text blanked: what is in quotes is what to look for, never a limit or a state.
 * The length is kept, so a position in the result is one in the question. An unclosed quote quotes nothing.
 */
export function maskQuoted(text: string): string {
  let out = "";
  let done = 0;
  // Once a kind of quote has no closing one left, no later one of that kind has either.
  const unclosed = new Set<string>();
  for (let i = 0; i < text.length; i++) {
    const open = text[i] ?? "";
    const close = PAIRS[open];
    // `i < done`: inside the quote that was just blanked.
    if (i < done || close === undefined || unclosed.has(open)) continue;
    if (i > 0 && !OPENS.test(text[i - 1] ?? "")) continue;
    const end = closingAt(text, close, i + 1);
    if (end === -1) {
      unclosed.add(open);
      continue;
    }
    out += text.slice(done, i) + "\0".repeat(end + 1 - i);
    done = end + 1;
  }
  return out + text.slice(done);
}
