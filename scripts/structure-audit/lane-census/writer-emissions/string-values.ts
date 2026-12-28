/** Resolves an emitted `service` or `type` expression to the string literals it can be. */

import {
  findConstDeclarationExpr,
  matchBareIdentifier,
  stripTrailingAsConst,
} from "./declarations.ts";

/** Marks a `service`/`type` value this extractor could not resolve to a literal — see module doc below. */
const UNRESOLVED = "__UNRESOLVED__";

// ---------------------------------------------------------------------------------------------
// `service:` / `type:` resolution
// ---------------------------------------------------------------------------------------------

/**
 * Resolves one `service:`/`type:` property value to its literal string form(s), in the order the
 * spec fixes: a string literal wins outright; failing that, a ternary of two string literals
 * yields BOTH branches; failing that, a bare identifier is looked up as a `const` declared
 * anywhere in the same file (module-level or local — a module-level `const NAME = "…" as const`
 * and a plain local `const name = "…";` are both just "a const" to this lookup, since the
 * presence of `as const` changes nothing about the resolved value) and resolved the same way,
 * recursively, one level. Anything still unresolved after that is `["__UNRESOLVED__"]` — recorded,
 * never dropped, so an unresolvable writer stays visible in the artifact.
 */
export function resolveStringValues(
  exprTextRaw: string,
  src: string,
  depth = 0,
): readonly string[] {
  const exprText = stripTrailingAsConst(exprTextRaw.trim());

  const literal = matchStringLiteral(exprText);
  if (literal !== undefined) {
    return [literal];
  }

  const ternary = matchTernaryOfLiterals(exprText);
  if (ternary !== undefined) {
    return ternary;
  }

  if (depth === 0) {
    const ident = matchBareIdentifier(exprText);
    if (ident !== undefined) {
      const declExpr = findConstDeclarationExpr(ident, src);
      if (declExpr !== undefined) {
        return resolveStringValues(declExpr, src, depth + 1);
      }
    }
  }

  return [UNRESOLVED];
}

/**
 * Whole-string match: is `text` exactly one quoted string literal? Returns its (raw, unescaped)
 * contents.
 *
 * The two alternatives in each escape-aware group are kept disjoint (a backslash-escape `\\[\s\S]`
 * vs. "any other char" with backslash excluded) so the engine can never re-split the same input two
 * ways — an overlapping pair (e.g. `\\.` alongside a lookahead-only alternative that also accepts a
 * backslash) is exponential-backtracking-prone on a long run of unmatched escapes.
 */
function matchStringLiteral(text: string): string | undefined {
  const m = /^(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(text);
  if (m !== null) {
    return m[2] ?? "";
  }
  const tpl = /^`((?:\\[\s\S]|[^\\`])*)`$/.exec(text);
  if (tpl !== null && !tpl[1]?.includes("${")) {
    return tpl[1] ?? "";
  }
  return undefined;
}

/** Whole-string match: is `text` exactly `<cond> ? "<a>" : "<b>"`? Returns `[a, b]`. */
function matchTernaryOfLiterals(text: string): readonly [string, string] | undefined {
  const m =
    /^[\s\S]+?\?\s*(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*:\s*(['"])((?:\\[\s\S]|(?!\3)[^\\])*)\3$/.exec(
      text,
    );
  if (m === null) {
    return undefined;
  }
  return [m[2] ?? "", m[4] ?? ""];
}
