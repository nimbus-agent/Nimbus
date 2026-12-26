/** The public top-level names of a Python source: functions, classes and UPPER_CASE constants. */

import { blankPython } from "./blank.ts";
import type { CodeSymbol } from "./types.ts";

const FUNCTION = /^(?:async[ \t]+)?def[ \t]+(\p{L}[\p{L}\p{N}_]*)/u;
const CLASS = /^class[ \t]+(\p{L}[\p{L}\p{N}_]*)/u;
const CONST = /^([A-Z][A-Z0-9_]*)[ \t]*(?::[^=]*)?=(?!=)/;
const OVERLOAD = /^@(?:\w+\.)*overload\b/;

function declarationOn(line: string): { name: string; kind: string } | null {
  for (const [re, kind] of [
    [FUNCTION, "function"],
    [CLASS, "class"],
    [CONST, "const"],
  ] as const) {
    const name = re.exec(line)?.[1];
    if (name !== undefined) return { name, kind };
  }
  return null;
}

/** The comment lines and decorators seen directly above the current line. */
interface Attached {
  start: number | null;
  decorated: boolean;
  overload: boolean;
}

const nothingAttached = (): Attached => ({ start: null, decorated: false, overload: false });

/** `line` is not a declaration: whether it extends what is attached, or ends it. */
function attach(prev: Attached, line: string, raw: string, index: number): Attached {
  if (line.startsWith("@")) {
    const overload = prev.overload || OVERLOAD.test(line);
    return { start: prev.start ?? index, decorated: true, overload };
  }
  if (raw.startsWith("#")) return { ...prev, start: prev.start ?? index };
  // A decorator may span lines, and blank lines may follow it.
  if (prev.decorated && /^(?:$|[\s)\]}])/.test(line)) return prev;
  return nothingAttached();
}

export function extractPythonSymbols(source: string): CodeSymbol[] {
  const raw = source.split(/\r?\n/);
  const lines = blankPython(source).split(/\r?\n/);
  const found = new Map<string, CodeSymbol & { overload: boolean }>();
  let attached = nothingAttached();
  for (const [index, line] of lines.entries()) {
    const decl = declarationOn(line);
    if (decl === null) {
      attached = attach(attached, line, raw[index] ?? "", index);
      continue;
    }
    const key = `${decl.name}:${decl.kind}`;
    const seen = found.get(key);
    // `@overload` stubs come before the implementation, which is the one to show.
    if (seen === undefined || seen.overload) {
      const start = (attached.start ?? index) + 1;
      found.set(key, { ...decl, line: index + 1, start, overload: attached.overload });
    }
    attached = nothingAttached();
  }
  return [...found.values()].map(({ name, kind, line, start }) => ({ name, kind, line, start }));
}
