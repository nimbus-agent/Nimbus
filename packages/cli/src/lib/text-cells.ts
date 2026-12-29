/** `s` in a column `w` wide; a longer text ends in "…". */
export function cell(s: string, w: number): string {
  const t = s.length > w ? `${s.slice(0, w - 1)}…` : s;
  return t.padEnd(w);
}

/** `s` with spaces up to `w`; a longer text stays whole. */
export function padRight(s: string, w: number): string {
  return s.padEnd(w);
}

/** A list on one line, or "none". */
export function listOrNone(v: readonly string[]): string {
  return v.length === 0 ? "none" : v.join(", ");
}
