import { extractGoSymbols } from "./filesystem-v2-code-symbols/go.ts";
import { extractPythonSymbols } from "./filesystem-v2-code-symbols/python.ts";
import type { CodeSymbol } from "./filesystem-v2-code-symbols/types.ts";

export type { CodeSymbol } from "./filesystem-v2-code-symbols/types.ts";

/**
 * The public declarations of a Python or Go source, by a line scanner over text whose strings and
 * comments are blanked. An item stores a name, a kind, a line and an excerpt, which this finds
 * without a parser. Stated bounds: only declarations at the start of a line (Python inside an
 * `if`/`try`, and names nested in a class or function, are not read), `__all__` and Go build tags
 * are not read, Go must be gofmt-formatted, the first 256,000 characters and 200 names of a file.
 */

export const SYMBOLS_MAX_PER_FILE = 200;
const READ_CAP_CHARS = 256_000;
const EXCERPT_LINES_FROM_DECLARATION = 10;
/** What stands above a declaration may fill at most this much of its excerpt. */
const EXCERPT_MAX_LEAD_CHARS = 190;

/** The start of `source`, cut at the end of a line: a name cut in two would be stored as a name. */
export function wholeLinesWithin(source: string, maxChars: number): string {
  if (source.length <= maxChars) return source;
  const end = source.lastIndexOf("\n", maxChars);
  if (end < 0) return source.slice(0, maxChars);
  // Of a Windows line ending both characters go: a last line with "\r" left on it matches nothing.
  return source.slice(0, source[end - 1] === "\r" ? end - 1 : end);
}

const SCANNERS: Readonly<Record<string, (source: string) => CodeSymbol[]>> = {
  ".py": extractPythonSymbols,
  ".go": extractGoSymbols,
};

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot).toLowerCase();
}

/** Whether `fileName` is a Python or Go file this module reads; test files are not. */
export function isScannedCodeFile(fileName: string): boolean {
  if (!Object.hasOwn(SCANNERS, extensionOf(fileName))) return false;
  return !/^(?:.*_test\.(?:go|py)|test_.*\.py|conftest\.py)$/i.test(fileName);
}

/** The declarations of a Python or Go file, in file order; `null` for any other extension. */
export function scanCodeSymbols(source: string, filePath: string): CodeSymbol[] | null {
  const ext = extensionOf(filePath);
  if (!Object.hasOwn(SCANNERS, ext)) return null;
  const text = wholeLinesWithin(source.replace(/^\uFEFF/, ""), READ_CAP_CHARS);
  return (SCANNERS[ext]?.(text) ?? [])
    .sort((a, b) => a.line - b.line)
    .slice(0, SYMBOLS_MAX_PER_FILE);
}

/**
 * The excerpt of one declaration: the comments and decorators above it, then ten lines from it.
 * What stands above is cut from its top, so the declaration itself is always inside `maxChars`.
 */
export function symbolExcerpt(
  lines: readonly string[],
  symbol: CodeSymbol,
  maxChars: number,
): { text: string; startLine: number } {
  const declaration = symbol.line - 1;
  let from = declaration;
  let lead = 0;
  while (from > symbol.start - 1) {
    lead += (lines[from - 1] ?? "").length + 1;
    if (lead > EXCERPT_MAX_LEAD_CHARS) break;
    from -= 1;
  }
  // `startLine` must be the line the text starts on, so a blank line cannot lead.
  while (from < declaration && (lines[from] ?? "").trim() === "") from += 1;
  const text = lines
    .slice(from, declaration + EXCERPT_LINES_FROM_DECLARATION)
    .join("\n")
    .trim();
  return { text: text.slice(0, maxChars), startLine: from + 1 };
}
