/**
 * The exported package-level names of a gofmt-formatted Go source: functions, methods (as
 * `Type.Method`), types, constants and variables. A generated file has none.
 */

import { blankGo } from "./blank.ts";
import type { CodeSymbol } from "./types.ts";

const FUNCTION = /^func[ \t]+(\p{Lu}[\p{L}\p{N}_]*)/u;
/** A method's opening, up to and including its receiver's type name. */
const RECEIVER = /^func[ \t]*\([ \t]*(?:[\p{L}_][\p{L}\p{N}_]*[ \t]+)?\*?(\p{Lu}[\p{L}\p{N}_]*)/u;
/** What follows the receiver's type name: its type parameters, the `)` and the method's name. */
const METHOD_NAME = /^(?:[ \t]*\[[^\]]*\])?[ \t]*\)[ \t]*(\p{Lu}[\p{L}\p{N}_]*)/u;
const SINGLE = /^(const|var|type)[ \t]+([\p{L}_].*)$/u;
const BLOCK_OPEN = /^(const|var|type)[ \t]*\([ \t]*$/;
/** gofmt indents a block's own names by one tab and everything inside their values by more. */
const BLOCK_ENTRY = /^\t([\p{L}_].*)$/u;
const NAME_LIST = /^[\p{L}_][\p{L}\p{N}_]*(?:[ \t]*,[ \t]*[\p{L}_][\p{L}\p{N}_]*)*(?=[ \t=[]|$)/u;
const EXPORTED = /^\p{Lu}/u;
const GENERATED = /^\/\/ Code generated .* DO NOT EDIT\.$/;

type Declared = { name: string; kind: string };

function namesIn(rest: string, kind: string): Declared[] {
  const list = NAME_LIST.exec(rest)?.[0] ?? "";
  return list
    .split(",")
    .map((n) => n.trim())
    .filter((n) => EXPORTED.test(n))
    .map((name) => ({ name, kind }));
}

/** `Type.Method` when the line declares an exported method of an exported type. */
function methodName(line: string): string | null {
  const receiver = RECEIVER.exec(line);
  if (receiver === null) return null;
  const method = METHOD_NAME.exec(line.slice(receiver[0].length));
  return method === null ? null : `${receiver[1]}.${method[1]}`;
}

function topLevelNames(line: string): Declared[] {
  const fn = FUNCTION.exec(line)?.[1];
  if (fn !== undefined) return [{ name: fn, kind: "function" }];
  const method = methodName(line);
  if (method !== null) return [{ name: method, kind: "method" }];
  const single = SINGLE.exec(line);
  return single === null ? [] : namesIn(single[2] ?? "", single[1] ?? "");
}

/** Whether the `// Code generated … DO NOT EDIT.` line stands before the package clause. */
function isGenerated(raw: readonly string[], lines: readonly string[]): boolean {
  for (const [index, line] of lines.entries()) {
    if (GENERATED.test(raw[index] ?? "")) return true;
    if (/^package[ \t]/.test(line)) return false;
  }
  return false;
}

export function extractGoSymbols(source: string): CodeSymbol[] {
  const raw = source.split(/\r?\n/);
  const lines = blankGo(source).split(/\r?\n/);
  if (isGenerated(raw, lines)) return [];
  const found = new Map<string, CodeSymbol>();
  let block: string | null = null;
  let comment: number | null = null;
  for (const [index, line] of lines.entries()) {
    if (/^\t?\/\//.test(raw[index] ?? "")) {
      comment ??= index;
      continue;
    }
    const start = (comment ?? index) + 1;
    comment = null;
    const opened = BLOCK_OPEN.exec(line)?.[1];
    if (opened !== undefined) {
      block = opened;
      continue;
    }
    if (line.startsWith(")")) block = null;
    const names =
      block === null ? topLevelNames(line) : namesIn(BLOCK_ENTRY.exec(line)?.[1] ?? "", block);
    for (const { name, kind } of names) {
      const key = `${name}:${kind}`;
      if (!found.has(key)) found.set(key, { name, kind, line: index + 1, start });
    }
  }
  return [...found.values()];
}
