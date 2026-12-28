/** Locates the `const` and function declarations an emitted value refers to in the same file. */

import {
  escapeRegExp,
  findMatchingBrace,
  findMatchingParen,
  findTopLevelSemicolon,
  skipStringOrTemplate,
  splitTopLevelCommas,
} from "./source-scan.ts";

/** Strips a trailing ` as const` (TypeScript's const-assertion), which never changes the resolved value. */
export function stripTrailingAsConst(text: string): string {
  return text.replace(/\s+as\s+const\s*$/, "").trim();
}

/** Whole-string match: is `text` exactly a bare identifier? */
export function matchBareIdentifier(text: string): string | undefined {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text) ? text : undefined;
}

/** Whole-string match: is `text` exactly `calleeName(args…)`? Returns `calleeName`. */
export function matchCallExpression(text: string): string | undefined {
  const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*\([\s\S]*\)$/.exec(text);
  return m?.[1];
}

/** A `const NAME = <expr>;` match: the RHS text, plus where the statement ends (just past its `;`). */
type ConstDeclaration = { readonly exprText: string; readonly declEnd: number };

/**
 * Finds the first (given `before`, the nearest preceding) `const NAME = <expr>;` in `text` (module-level or local — this is a whole-text
 * search, not scope-aware, which is the deliberate approximation this whole file makes: precise
 * enough for the flat, mostly-single-scope shape real connector files use, and consistent with
 * `alias-binding.ts`/`read-sites.ts`'s own regex-over-text approach rather than a real parser),
 * returning both the RHS expression text — up to the `;` that closes the statement at bracket
 * depth 0, so an object/array/call literal's own internal `;`-free structure never truncates the
 * capture early — and the index right after that `;`, which `resolveTopLevelIdentifierMetadataKeys`
 * / `resolveInBodyIdentifierMetadataKeys` use to look for further bracket/dot-assignment statements
 * in the same enclosing scope.
 */
export function findConstDeclaration(
  name: string,
  text: string,
  before?: number,
): ConstDeclaration | undefined {
  const re = new RegExp(`\\bconst\\s+${escapeRegExp(name)}\\b\\s*(?::[^=;]*)?=\\s*`, "g");
  let m: RegExpExecArray | null = re.exec(text);
  if (m === null) {
    return undefined;
  }
  // With a `before` position (the write site), prefer the NEAREST declaration preceding it: two
  // functions in one file each declaring their own `const meta` (`github-sync.ts`'s `upsertPr` and
  // its issue writer) must not both resolve to the file's first one. No preceding match keeps
  // today's first-match behaviour.
  if (before !== undefined) {
    let next: RegExpExecArray | null = re.exec(text);
    while (next !== null && next.index < before) {
      m = next;
      next = re.exec(text);
    }
  }
  const start = m.index + m[0].length;
  const semi = findTopLevelSemicolon(text, start);
  return { exprText: text.slice(start, semi).trim(), declEnd: Math.min(semi + 1, text.length) };
}

/** `findConstDeclaration`, RHS text only — the `service:`/`type:` resolution path never needs `declEnd`. */
export function findConstDeclarationExpr(name: string, text: string): string | undefined {
  return findConstDeclaration(name, text)?.exprText;
}

/** The top-level argument texts of a whole call expression `callee(a, b(c), d)` — `[]` when it is not one. */
export function callArguments(callText: string): readonly string[] {
  const open = callText.indexOf("(");
  if (open === -1) {
    return [];
  }
  const close = findMatchingParen(callText, open);
  if (close === -1) {
    return [];
  }
  return splitTopLevelCommas(callText.slice(open + 1, close)).filter((a) => a.trim() !== "");
}

/**
 * The smallest `{ … }` span in `src` that strictly contains `pos` — the nearest enclosing block or
 * function body. A single full-source pass over every brace pair (not just object literals), kept
 * because it needs EVERY block (an `if`, a `for`, a function body), not just the value-literal
 * subset `findObjectLiterals` restricts itself to.
 */
export function findEnclosingBraceRange(
  src: string,
  pos: number,
): { readonly start: number; readonly end: number } | undefined {
  const stack: number[] = [];
  let best: { start: number; end: number } | undefined;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      continue;
    }
    if (ch === "{") {
      stack.push(i);
      i++;
      continue;
    }
    if (ch === "}") {
      const start = stack.pop();
      if (start !== undefined && start < pos && i > pos) {
        if (best === undefined || i - start < best.end - best.start) {
          best = { start, end: i };
        }
      }
      i++;
      continue;
    }
    i++;
  }
  return best;
}

/**
 * A same-file `function name(P0, P1, …) { … }` declaration: its parameter NAMES (type annotations,
 * defaults and `?` stripped; a destructured parameter yields `""`) and its body text. Only the
 * `function` form — the mutator shape `findMutatorAssignedKeys` resolves; an arrow is not read here.
 */
export function findFunctionDeclaration(
  name: string,
  src: string,
): { readonly params: readonly string[]; readonly body: string } | undefined {
  const fnRe = new RegExp(`\\bfunction\\s+${escapeRegExp(name)}\\s*(?:<[^>(]*>)?\\s*\\(`);
  const fnMatch = fnRe.exec(src);
  if (fnMatch === null) {
    return undefined;
  }
  const parenOpen = fnMatch.index + fnMatch[0].length - 1;
  const parenClose = findMatchingParen(src, parenOpen);
  if (parenClose === -1) {
    return undefined;
  }
  const braceOpen = src.indexOf("{", parenClose);
  const braceClose = braceOpen === -1 ? -1 : findMatchingBrace(src, braceOpen);
  if (braceClose === -1) {
    return undefined;
  }
  const params = splitParamList(src.slice(parenOpen + 1, parenClose)).map(
    (p) => /^\s*([A-Za-z_$][\w$]*)/.exec(p)?.[1] ?? "",
  );
  return { params, body: src.slice(braceOpen + 1, braceClose) };
}

/**
 * Splits a parameter list on top-level commas — `splitTopLevelCommas` plus `<…>` depth, since a
 * parameter TYPE carries generic commas (`meta: Record<string, unknown>, key: string` is two
 * parameters, not three). The `>` of an arrow (`=>`, in a function-typed parameter) never closes
 * a generic. Used only on a parameter list, where `<` is never a less-than comparison.
 */
function splitParamList(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(text, i);
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") {
      depth++;
    } else if (ch === "}" || ch === ")" || ch === "]" || (ch === ">" && text[i - 1] !== "=")) {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(last, i));
      last = i + 1;
    }
    i++;
  }
  parts.push(text.slice(last));
  return parts;
}

/**
 * Finds `name`'s function body text: for `function name(...) { … }` or a block-bodied arrow
 * `const name = (...) => { … }`, the block's contents; for an expression-bodied arrow with an
 * implicit object return (`const name = (...) => ({ … })`), the parenthesized expression itself.
 */
export function findFunctionBodyOrExpr(name: string, src: string): string | undefined {
  const fnRe = new RegExp(`\\bfunction\\s+${escapeRegExp(name)}\\s*\\(`);
  const fnMatch = fnRe.exec(src);
  if (fnMatch !== null) {
    const parenOpen = fnMatch.index + fnMatch[0].length - 1;
    const parenClose = findMatchingParen(src, parenOpen);
    const braceOpen = parenClose === -1 ? -1 : src.indexOf("{", parenClose);
    const braceClose = braceOpen === -1 ? -1 : findMatchingBrace(src, braceOpen);
    return braceOpen !== -1 && braceClose !== -1 ? src.slice(braceOpen + 1, braceClose) : undefined;
  }

  const arrowRe = new RegExp(
    `\\bconst\\s+${escapeRegExp(name)}\\s*(?::[^=]*)?=\\s*(?:async\\s*)?\\(`,
  );
  const arrowMatch = arrowRe.exec(src);
  if (arrowMatch === null) {
    return undefined;
  }
  const parenOpen = arrowMatch.index + arrowMatch[0].length - 1;
  const parenClose = findMatchingParen(src, parenOpen);
  if (parenClose === -1) {
    return undefined;
  }
  const afterParams = src.slice(parenClose + 1);
  const arrowHead = /^\s*(?::[\s\S]*?)?=>\s*/.exec(afterParams);
  if (arrowHead === null) {
    return undefined;
  }
  const bodyStart = parenClose + 1 + arrowHead[0].length;
  if (src[bodyStart] === "{") {
    const braceClose = findMatchingBrace(src, bodyStart);
    return braceClose === -1 ? undefined : src.slice(bodyStart + 1, braceClose);
  }
  if (src[bodyStart] === "(") {
    const pClose = findMatchingParen(src, bodyStart);
    return pClose === -1 ? undefined : src.slice(bodyStart + 1, pClose);
  }
  return undefined;
}
