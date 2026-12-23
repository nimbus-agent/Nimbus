// Types shared by every structure-audit invariant module.

export type FileEntry = { relPath: string; contents: string };
export type Violation = { rule: string; file: string; line: number; snippet: string };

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
