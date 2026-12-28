/** Error text on its way out: an error may carry a provider's words, so it is flattened and cut. */

const FAIL_TEXT_MAX = 200;
const REASON_MAX = 300;

/** For an action's stored and returned reason: control characters become spaces, then the cut. */
export function failText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Control characters (C0 and DEL) become spaces, then the text is cut.
  const flat = Array.from(raw, (c) => (c < " " || c === "\u007f" ? " " : c)).join("");
  return flat.slice(0, FAIL_TEXT_MAX);
}

/** For a failed send: control and invisible characters out, then a marked cut. */
export function providerReason(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  const flat = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX)}…` : flat;
}
