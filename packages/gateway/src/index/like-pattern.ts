// The literal-`LIKE` helpers, split out of `item-store.ts` (Phase 8 S1b) so it stays under 500 lines.

/** Escapes backslash, `%` and `_` so a value is matched literally by `LIKE ? ESCAPE '\'`. */
export function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, String.raw`\$&`);
}

/**
 * The bound `LIKE` pattern (for `url LIKE ? ESCAPE '\'`) that matches every URL on `webOrigin`
 * (`https://host[:port]`). The trailing `/` is part of the pattern, so `https://ghe.example.com`
 * never matches `https://ghe.example.com.evil.test/...`.
 */
export function webOriginUrlLikePattern(webOrigin: string): string {
  return `${escapeLikeLiteral(webOrigin)}/%`;
}
