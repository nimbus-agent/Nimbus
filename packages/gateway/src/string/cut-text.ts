/** `s` cut to `max` characters; no mark says that something is missing. */
export function cutText(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/** `s` cut to `max` characters, with an ellipsis after the cut. */
export function cutWithEllipsis(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
