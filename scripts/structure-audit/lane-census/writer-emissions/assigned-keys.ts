/** Collects the keys assigned onto a metadata variable: directly, through a mutator, or in a loop. */

import { findFunctionDeclaration } from "./declarations.ts";
import {
  escapeRegExp,
  findMatchingBrace,
  findMatchingParen,
  leadingWhitespace,
  splitTopLevelCommas,
} from "./source-scan.ts";

/** `a` with every `b` entry appended that is not already present, order preserved. */
export function mergeUniqueKeys(a: readonly string[], b: readonly string[]): readonly string[] {
  const out = [...a];
  for (const key of b) {
    if (!out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * Finds every `varName["literalKey"] = …` / `varName.literalKey = …` assignment in `scopeText` —
 * the metadata-authoring shape a connector uses to add keys CONDITIONALLY after building the base
 * object literal. `(?!=)` after the `=` excludes `==`/`===`/`!==` reads, so `if (meta["k"] !==
 * undefined)` is never mistaken for a write. Built fresh per call, no shared module-level regex —
 * Task 1.2's hazard (a shared `g`-flagged RegExp across nested/recursive scans hangs `bun test`
 * rather than failing it) applies here too.
 *
 * Deliberately NOT chased, per feasibility: a computed key (`metadata[someExpr] = …`) and an
 * object spread (`{ ...apiResponse }`) are genuinely open-world — the key set depends on runtime
 * data or another service's response shape, not on anything sitting in the source as a literal —
 * unlike a literal key already sitting right there in the assignment.
 */
function findDirectAssignedKeys(varName: string, scopeText: string): readonly string[] {
  const re = new RegExp(
    `\\b${escapeRegExp(varName)}\\s*(?:\\[\\s*(['"])([A-Za-z0-9_]+)\\1\\s*\\]|\\.([A-Za-z_$][A-Za-z0-9_$]*))\\s*=(?!=)`,
    "g",
  );
  const out: string[] = [];
  let m: RegExpExecArray | null = re.exec(scopeText);
  while (m !== null) {
    const key = m[2] ?? m[3];
    if (key !== undefined) {
      out.push(key);
    }
    m = re.exec(scopeText);
  }
  return out;
}

/**
 * Every literal key `scopeText` sets on `varName`, through any of three shapes:
 *  - a direct `varName["k"] = …` / `varName.k = …` (`findDirectAssignedKeys`);
 *  - a SAME-FILE mutator called with `varName` as its first argument — `jira-sync.ts`'s
 *    `putIfNonEmpty(meta, "issue_type", …)` and `github-sync.ts`'s `applyMergeCommitSha(out, pr)`
 *    (`findMutatorAssignedKeys`);
 *  - a `for (const k of ["a", "b"]) { varName[k] = … }` loop over a literal array
 *    (`findForOfAssignedKeys`) — `github-sync.ts`'s PR size-stat loop.
 * `src` is the whole file, where a mutator's declaration is looked up. Each shape resolves only
 * keys sitting in the source as a string literal; see the per-helper docs for what is not chased.
 */
export function findAssignedKeys(
  varName: string,
  scopeText: string,
  src: string,
): readonly string[] {
  return mergeUniqueKeys(
    mergeUniqueKeys(
      findDirectAssignedKeys(varName, scopeText),
      findMutatorAssignedKeys(varName, scopeText, src),
    ),
    findForOfAssignedKeys(varName, scopeText),
  );
}

/**
 * For every call `callee(varName, …)` in `scopeText` whose `callee` is a same-file `function`
 * declaration with first parameter `P0` (and second `P1`), credits (a) every literal key the
 * callee's body assigns on `P0` (`P0["k"] =` / `P0.k =`), and (b) the call's own string-literal
 * second argument when the body assigns `P0[P1] =` — `putIfNonEmpty(meta, "issue_type", v)`, whose
 * body is `meta[key] = v`. One hop only: a mutator that hands `P0` on to a further mutator is not
 * followed, and an arrow-function mutator or a cross-file one (an import) is not resolved — the
 * real connector mutators are all same-file `function` declarations.
 */
function findMutatorAssignedKeys(
  varName: string,
  scopeText: string,
  src: string,
): readonly string[] {
  const re = new RegExp(
    `\\b([A-Za-z_$][\\w$]*)\\s*\\(\\s*${escapeRegExp(varName)}\\s*(?=[,)])(?:,\\s*(['"])([A-Za-z0-9_]+)\\2)?`,
    "g",
  );
  const out: string[] = [];
  let m: RegExpExecArray | null = re.exec(scopeText);
  while (m !== null) {
    const callee = m[1];
    const fn = callee === undefined ? undefined : findFunctionDeclaration(callee, src);
    const p0 = fn?.params[0];
    if (fn !== undefined && p0 !== undefined && p0 !== "") {
      for (const key of findDirectAssignedKeys(p0, fn.body)) {
        if (!out.includes(key)) out.push(key);
      }
      const p1 = fn.params[1];
      const keyArg = m[3];
      if (p1 !== undefined && p1 !== "" && keyArg !== undefined && !out.includes(keyArg)) {
        const computed = new RegExp(
          `\\b${escapeRegExp(p0)}\\s*\\[\\s*${escapeRegExp(p1)}\\s*\\]\\s*=(?!=)`,
        );
        if (computed.test(fn.body)) {
          out.push(keyArg);
        }
      }
    }
    m = re.exec(scopeText);
  }
  return out;
}

/**
 * For every `for (const K of [ "a", "b", … ] …) { … }` in `scopeText` whose block assigns
 * `varName[K] =`, every string literal in the array. Only a braced block, and only an array made
 * of nothing but string literals — a loop over a variable or a spread is open-world (its elements
 * are runtime data), the same reason a computed key is not chased.
 */
function findForOfAssignedKeys(varName: string, scopeText: string): readonly string[] {
  const re = /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+\[([^\]]*)\]/g;
  const out: string[] = [];
  let m: RegExpExecArray | null = re.exec(scopeText);
  while (m !== null) {
    const loopVar = m[1];
    const elements = splitTopLevelCommas(m[2] ?? "")
      .map((e) => e.trim())
      .filter((e) => e !== "");
    const literals = elements.map((e) => /^(['"])([A-Za-z0-9_]+)\1$/.exec(e)?.[2]);
    const parenOpen = scopeText.indexOf("(", m.index);
    const parenClose = findMatchingParen(scopeText, parenOpen);
    const blockOpen =
      parenClose === -1 ? -1 : parenClose + 1 + leadingWhitespace(scopeText, parenClose + 1);
    if (
      loopVar !== undefined &&
      literals.length > 0 &&
      literals.every((l) => l !== undefined) &&
      blockOpen !== -1 &&
      scopeText[blockOpen] === "{"
    ) {
      const blockClose = findMatchingBrace(scopeText, blockOpen);
      const block = blockClose === -1 ? "" : scopeText.slice(blockOpen + 1, blockClose);
      const assigns = new RegExp(
        `\\b${escapeRegExp(varName)}\\s*\\[\\s*${escapeRegExp(loopVar)}\\s*\\]\\s*=(?!=)`,
      );
      if (assigns.test(block)) {
        for (const l of literals) {
          if (l !== undefined && !out.includes(l)) out.push(l);
        }
      }
    }
    m = re.exec(scopeText);
  }
  return out;
}
