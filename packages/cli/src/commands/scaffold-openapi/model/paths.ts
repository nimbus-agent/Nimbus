/** Refusals about a path template: what the URL parser would rewrite or resolve away. */

import { SkipOperation } from "./context.ts";

/** A segment the URL parser resolves as "." or ".." (it decodes %2e). */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;

/**
 * A character the URL parser rewrites in a path: "\" (read as "/"), a C0 control, DEL, or a
 * space (trimmed at the end, so "/x/.. " resolves ".."; a path spells a space %20 anyway).
 */
function isRewrittenChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? Number.NaN;
  return ch === "\\" || code <= 0x20 || code === 0x7f;
}

/**
 * The URL parser reads "\" as "/" and drops tab, CR and LF before resolving dot-segments, so a
 * template such as "/a/..\b" or "/a/.\t./b" would climb out of its path.
 */
export function assertNoRewrittenChars(path: string): void {
  if ([...path].some(isRewrittenChar)) {
    throw new SkipOperation(
      "the path has a space, backslash or control character the URL parser would rewrite",
    );
  }
}

export function assertNoDotSegments(path: string): void {
  if (path.split("/").some((segment) => DOT_SEGMENT.test(segment))) {
    throw new SkipOperation('the path has a "." or ".." segment');
  }
}
