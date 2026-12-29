// Types and helpers shared by every structure-audit invariant module.

import { stripComments } from "../lib.ts";

export type FileEntry = { relPath: string; contents: string };
export type Violation = { rule: string; file: string; line: number; snippet: string };

/** Each match of `re` in a file under `prefix` that is not in `allowed`. Tests and comments do not count. */
export function matchesOutside(
  files: readonly FileEntry[],
  prefix: string,
  re: RegExp,
  allowed: readonly string[],
  rule: string,
): Violation[] {
  const out: Violation[] = [];
  for (const f of files) {
    if (f.relPath.endsWith(".test.ts")) continue;
    if (!f.relPath.startsWith(prefix)) continue;
    if (allowed.includes(f.relPath)) continue;
    const stripped = stripComments(f.contents);
    const original = f.contents.split("\n");
    const g = new RegExp(re.source, "g");
    for (const m of stripped.matchAll(g)) {
      const line = stripped.slice(0, m.index).split("\n").length;
      out.push({ rule, file: f.relPath, line, snippet: (original[line - 1] ?? "").trim() });
    }
  }
  return out;
}

const QUOTE = String.raw`(?:\\?["'\x60[\]])?`;

/** An SQL write to one of `tables` (a regex alternation), its name bare or quoted, with or without a schema. */
export const sqlWriteTo = (tables: string): RegExp =>
  new RegExp(
    String.raw`(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|REPLACE\s+INTO)\s+(?:${QUOTE}\w+${QUOTE}\s*\.\s*)?${QUOTE}(?:${tables})\b`,
    "gi",
  );

export type Mode =
  | "spawn"
  | "wrap-spec"
  | "vault-key"
  | "db-run"
  | "db-run-exec"
  | "binary-only"
  | "all";
