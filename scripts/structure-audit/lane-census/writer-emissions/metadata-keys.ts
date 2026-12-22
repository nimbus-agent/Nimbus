/** Resolves an emitted `metadata` expression to the keys it can carry. */

import { findAssignedKeys, mergeUniqueKeys } from "./assigned-keys.ts";
import {
  callArguments,
  findConstDeclaration,
  findEnclosingBraceRange,
  findFunctionBodyOrExpr,
  matchBareIdentifier,
  matchCallExpression,
  stripTrailingAsConst,
} from "./declarations.ts";
import { parseTopLevelProps } from "./object-literals.ts";
import { findMatchingBrace, splitTopLevelCommas } from "./source-scan.ts";

// ---------------------------------------------------------------------------------------------
// `metadata:` resolution — inline object, one-hop identifier, one-hop same-file call
// ---------------------------------------------------------------------------------------------

/**
 * Resolves a `metadata:` property value to its object literal's top-level key names. Three forms,
 * all confirmed in the real tree:
 *  - an inline object literal (`{ workflowName: name, conclusion, headSha }`) — read directly,
 *    plus the keys of every top-level `...sameFileBuilder(…)` spread in it (`spreadCallees`);
 *  - a bare identifier (`meta`) — one hop to `const meta = { … }` anywhere in the same file, or
 *    to `const meta = build(…)` resolved through the call (`resolveDeclInitKeys`);
 *  - a call whose callee is defined in the same file (`buildPagerdutyMetadata(row, id, …)`) — one
 *    hop into the callee's body, reading either what it directly returns as an object literal, or
 *    (the shape `pagerduty-sync.ts` actually uses) a local variable the body assigns the object to
 *    and then returns by name — resolved by the SAME identifier lookup, scoped to the callee's own
 *    body first so it does not pick up an unrelated same-named const elsewhere in the file.
 * In both of the identifier cases, the literal's keys are extended with any `name["literalKey"] =
 * …` / `name.literalKey = …` assignment found LATER IN THE SAME ENCLOSING SCOPE as the
 * declaration — the shape `pagerduty-sync.ts`'s `buildPagerdutyMetadata` uses to set
 * `opened_at_ms`/`pagerduty_service_id`/`severity`/`urgency` conditionally, after building the base
 * object literal. A conditional assignment still counts: the key is emitted on at least some writer
 * rows, and a read scoped to it is not reading a dead lane. `findAssignedKeys` also credits keys set
 * through a same-file mutator and a literal-array `for…of`; see `findDirectAssignedKeys` for what
 * is deliberately NOT chased (a computed key, an object spread) and why.
 * Anything else (a property-access expression, `a ?? b`, …) resolves to no keys — `[]`, not
 * `__UNRESOLVED__`: `__UNRESOLVED__` is reserved for `itemType`, since a writer with an
 * unresolvable TYPE cannot be attributed to any read lane at all, where a writer with unresolvable
 * metadata keys is still a real, attributable write with (as far as this extractor can tell) no
 * metadata — the same "record it as empty rather than invent a key" posture the spec calls out.
 */
export function resolveMetadataKeys(
  exprTextRaw: string,
  src: string,
  writeAt?: number,
): readonly string[] {
  const exprText = exprTextRaw.trim();

  const direct = tryObjectLiteralTopLevelKeys(exprText);
  if (direct !== undefined) {
    let keys = direct;
    for (const callee of spreadCallees(exprText)) {
      keys = mergeUniqueKeys(keys, resolveMetadataKeysFromCall(callee, src));
    }
    return keys;
  }

  const ident = matchBareIdentifier(exprText);
  if (ident !== undefined) {
    return resolveTopLevelIdentifierMetadataKeys(ident, src, new Set(), writeAt);
  }

  const callee = matchCallExpression(exprText);
  if (callee !== undefined) {
    return resolveMetadataKeysFromCall(callee, src);
  }

  return [];
}

/**
 * For a `metadata: identifier` value resolved at file scope (not through a same-file call): finds
 * `identifier`'s `const` declaration anywhere in the file, then extends its literal keys with any
 * bracket/dot assignment to that same identifier found later in the SMALLEST enclosing `{ … }`
 * block the declaration itself sits in — realistically its own function body, but found
 * structurally (the smallest brace pair containing the declaration) rather than assumed, so a
 * declaration nested one level deeper (inside an `if`, say) is not over-scoped to the whole
 * function.
 */
function resolveTopLevelIdentifierMetadataKeys(
  ident: string,
  src: string,
  seen: ReadonlySet<string> = new Set(),
  writeAt?: number,
): readonly string[] {
  const decl = findConstDeclaration(ident, src, writeAt);
  if (decl === undefined) {
    return [];
  }
  const initKeys = resolveDeclInitKeys(decl.exprText, src, seen);
  if (initKeys === undefined) {
    return [];
  }
  const enclosing = findEnclosingBraceRange(src, decl.declEnd) ?? { start: 0, end: src.length };
  const tail = src.slice(decl.declEnd, enclosing.end);
  return mergeUniqueKeys(initKeys, findAssignedKeys(ident, tail, src));
}

/**
 * For a `metadata: callee(...)` value whose callee's `return name;` names a local `const`: the
 * SAME literal-plus-extra-assignments resolution as `resolveTopLevelIdentifierMetadataKeys`, but
 * scoped to `body` (the callee's OWN function body, already the exact right scope — no enclosing-
 * block lookup needed) when the declaration is found there, falling back to the pre-existing
 * whole-file lookup (unscoped extra-assignment scan included) only when it is not.
 */
function resolveInBodyIdentifierMetadataKeys(
  ident: string,
  body: string,
  src: string,
  seen: ReadonlySet<string> = new Set(),
): readonly string[] {
  const declInBody = findConstDeclaration(ident, body);
  if (declInBody !== undefined) {
    const initKeys = resolveDeclInitKeys(declInBody.exprText, src, seen);
    if (initKeys === undefined) {
      return [];
    }
    const tail = body.slice(declInBody.declEnd);
    return mergeUniqueKeys(initKeys, findAssignedKeys(ident, tail, src));
  }
  return resolveTopLevelIdentifierMetadataKeys(ident, src, seen);
}

/**
 * The keys a metadata `const`'s INITIALISER contributes, before any later assignment: an object
 * literal's top-level keys, or — when the initialiser is a call (`const meta = build(…)`) — the
 * same-file callee's resolved keys UNIONED with those of every same-file call sitting directly in
 * that call's argument list. The second half is the real `github-sync.ts` shape,
 * `const meta = mergeForwardPrStats(ctx.itemMetadata, extractPrMetadataForIndex(…), externalId)`:
 * the wrapper only returns (a spread of) its parameter, so the keys live in the nested builder
 * argument, not in the wrapper (A3 review 2.3).
 *
 * Deliberately only ONE level of arguments, and only arguments that are themselves a whole call
 * expression — an identifier or property-access argument (`ctx.itemMetadata`) carries no key set
 * this file can see. `undefined` (not `[]`) for any other initialiser, so callers keep today's
 * "unresolvable declaration contributes nothing, not even later assignments" posture.
 */
function resolveDeclInitKeys(
  exprText: string,
  src: string,
  seen: ReadonlySet<string>,
): readonly string[] | undefined {
  const literalKeys = tryObjectLiteralTopLevelKeys(exprText);
  if (literalKeys !== undefined) {
    return literalKeys;
  }
  const init = stripTrailingAsConst(exprText.trim());
  const callee = matchCallExpression(init);
  if (callee === undefined) {
    return undefined;
  }
  let keys = resolveMetadataKeysFromCall(callee, src, seen);
  for (const arg of callArguments(init)) {
    const argCallee = matchCallExpression(arg.trim());
    if (argCallee !== undefined) {
      keys = mergeUniqueKeys(keys, resolveMetadataKeysFromCall(argCallee, src, seen));
    }
  }
  return keys;
}

/**
 * Callee names of every top-level `...callee(args)` spread in an object literal's text — the shape
 * `jira-sync.ts` / `linear-sync.ts` use (`{ jiraId, key, ...jiraDepthMetadata(fields) }`), where
 * the ticket-depth keys live entirely in the same-file builder. `parseTopLevelProps` skips every
 * spread; this recovers only the CALL form. A spread of an identifier or a property access
 * (`...apiResponse`, `...row.fields`) is open-world — its keys are whatever a vendor sent — and
 * stays unchased, for the same reason `findAssignedKeys` does not chase a computed key.
 */
function spreadCallees(objectText: string): readonly string[] {
  const t = stripTrailingAsConst(objectText.trim());
  if (!t.startsWith("{")) {
    return [];
  }
  const close = findMatchingBrace(t, 0);
  if (close === -1) {
    return [];
  }
  const out: string[] = [];
  for (const raw of splitTopLevelCommas(t.slice(1, close))) {
    const m = /^\.\.\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(raw.trim());
    if (m?.[1] !== undefined) {
      out.push(m[1]);
    }
  }
  return out;
}

/** If `text` (trimmed) is itself an object literal, its top-level key names; else `undefined`. */
function tryObjectLiteralTopLevelKeys(text: string): readonly string[] | undefined {
  const t = stripTrailingAsConst(text.trim());
  if (!t.startsWith("{")) {
    return undefined;
  }
  const close = findMatchingBrace(t, 0);
  if (close === -1) {
    return undefined;
  }
  return parseTopLevelProps(t.slice(1, close)).map((p) => p.key);
}

/**
 * One hop into `calleeName`'s own definition (function declaration or arrow, in `src`), reading
 * what it returns: an implicit-return object literal, an explicit `return { … };`, or — the shape
 * `pagerduty-sync.ts`'s `buildPagerdutyMetadata` uses — a `return name;` whose `name` is a `const`
 * declared inside that SAME function body (checked before falling back to a whole-file lookup, so
 * this does not accidentally resolve to an unrelated same-named const elsewhere in the file).
 */
function resolveMetadataKeysFromCall(
  calleeName: string,
  src: string,
  seenIn: ReadonlySet<string> = new Set(),
): readonly string[] {
  // A callee already being resolved further up this chain contributes nothing more: the
  // whole-file identifier fallback can otherwise loop (a wrapper's `return meta;` names its
  // PARAMETER, the fallback finds the caller's `const meta = wrapper(…)`, which calls the wrapper).
  if (seenIn.has(calleeName)) {
    return [];
  }
  const seen = new Set([...seenIn, calleeName]);
  const body = findFunctionBodyOrExpr(calleeName, src);
  if (body === undefined) {
    return [];
  }

  const direct = tryObjectLiteralTopLevelKeys(body);
  if (direct !== undefined) {
    return direct;
  }

  const returned = /\breturn\s+([\s\S]*?);/.exec(body)?.[1];
  if (returned === undefined) {
    return [];
  }
  const returnedTrimmed = returned.trim();

  const directReturn = tryObjectLiteralTopLevelKeys(returnedTrimmed);
  if (directReturn !== undefined) {
    return directReturn;
  }

  const ident = matchBareIdentifier(returnedTrimmed);
  if (ident !== undefined) {
    return resolveInBodyIdentifierMetadataKeys(ident, body, src, seen);
  }

  // `return f(…)`: a SAME-FILE `f` is resolved itself (one more hop, guarded by `seen`) — its
  // first argument is not passed through, since `f`'s own body says what it returns. Only a
  // cross-file wrapper passes its first argument's keys through, and only when that argument is a
  // `const` declared in THIS body: a parameter has no key set here, and the whole-file fallback
  // would credit an unrelated same-named declaration — over-crediting, the gate's dangerous
  // direction.
  const returnedCallee = matchCallExpression(returnedTrimmed);
  if (returnedCallee === undefined) {
    return [];
  }
  if (findFunctionBodyOrExpr(returnedCallee, src) !== undefined) {
    return resolveMetadataKeysFromCall(returnedCallee, src, seen);
  }
  const passed = passThroughReturnIdent(returnedTrimmed);
  if (passed === undefined || findConstDeclaration(passed, body) === undefined) {
    return [];
  }
  return resolveInBodyIdentifierMetadataKeys(passed, body, src, seen);
}

/**
 * For a `return wrapper(X, …)` expression, the bare identifier `X` — `github-sync.ts`'s
 * `return buildPrMetadata(out, { state, … })`, where the cross-file contract builder keeps every
 * non-canonical key of the raw map `out` it is handed. Crediting `X`'s keys is what this file can
 * see; the keys the wrapper ADDS (cross-file, here `pr-meta.ts`'s canonical set) are not chased,
 * since the wrapper's own definition lives in another file this per-file extractor never reads.
 * The flip side, stated: a wrapper that FILTERS `X` (as `buildPrMetadata` does for a raw key that
 * collides with a canonical one) is still credited with every key of `X`.
 */
function passThroughReturnIdent(returned: string): string | undefined {
  return /^[A-Za-z_$][\w$]*\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(returned)?.[1];
}
