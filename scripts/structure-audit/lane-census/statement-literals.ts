/** Line positions of SQL literals, and the `type = ?` reads inside them. */

import { extractSqlLiterals, type SqlLiteral } from "./sql-literals.ts";

/** `[qualifier.]type = ?` — the parameterized counterpart to `read-sites.ts`'s literal-value regex. Built fresh per call, matching this directory's convention (a shared `g`-flagged RegExp across calls is Task 1.2's hazard). */
function parameterizedTypeRegex(): RegExp {
  return /(?:\b[a-z_][a-z0-9_]*\.)?\btype\s*=\s*\?/gi;
}

/** 1-indexed line of `indexInSql` within `literal`, same counting rule every file in this directory uses. */
function lineWithinLiteral(literal: SqlLiteral, indexInSql: number): number {
  let offset = 0;
  for (let i = 0; i < indexInSql; i++) {
    if (literal.sql[i] === "\n") offset++;
  }
  return literal.line + offset;
}

/** Every `type = ?` site in `contents`, by line — one pass over the file's SQL literals. */
export function findParameterizedTypeReads(contents: string): readonly { readonly line: number }[] {
  const out: { line: number }[] = [];
  for (const literal of extractSqlLiterals(contents)) {
    const re = parameterizedTypeRegex();
    let m: RegExpExecArray | null = re.exec(literal.sql);
    while (m !== null) {
      out.push({ line: lineWithinLiteral(literal, m.index) });
      m = re.exec(literal.sql);
    }
  }
  return out;
}

/** The line span (1-indexed, inclusive) a SQL literal occupies, derived from its own newline count. */
export type LiteralSpan = { readonly startLine: number; readonly endLine: number };

export function computeLiteralSpans(contents: string): readonly LiteralSpan[] {
  return extractSqlLiterals(contents).map((literal) => {
    let newlines = 0;
    for (const ch of literal.sql) {
      if (ch === "\n") newlines++;
    }
    return { startLine: literal.line, endLine: literal.line + newlines };
  });
}

/** Whether `line` falls inside `span`. */
export function lineInSpan(span: LiteralSpan, line: number): boolean {
  return line >= span.startLine && line <= span.endLine;
}
