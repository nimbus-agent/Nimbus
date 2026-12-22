/** Finds the object literals of a source file and their top-level properties. */

import { skipStringOrTemplate, splitTopLevelCommas } from "./source-scan.ts";

/** A single top-level property of an object literal, in whichever of the three real syntactic forms it took. */
export type ObjectProp = { readonly key: string; readonly valueText: string | null };

// ---------------------------------------------------------------------------------------------
// Object-literal discovery
// ---------------------------------------------------------------------------------------------

type ObjectLiteralSpan = { readonly start: number; readonly end: number; readonly body: string };

/**
 * A stack frame while scanning for `{ … }` spans. `skip` is inherited by every nested brace once
 * set, since none of a TypeScript `interface`/`type` body's nested shapes are a real value write
 * either — an `interface Foo { type: string }` reads exactly like a real write to a naive
 * key-scanner, and this is what keeps it from becoming a phantom `__UNRESOLVED__` row. The same
 * inheritance covers a destructuring pattern's own nested defaults.
 */
type BraceFrame = { readonly start: number; readonly skip: boolean };

/**
 * Finds every `{ … }` span in `src`, skipping the body of any TypeScript `interface`/`type` alias
 * declaration and any `const`/`let`/`var` destructuring pattern — neither is a value being
 * written, both are shaped exactly like one. Built fresh per call and iterative (no shared
 * module-level regex, no recursion) — Task 1.2's hazard: a shared `g`-flagged RegExp across
 * nested/recursive scans hangs `bun test` rather than failing it.
 */
export function findObjectLiterals(src: string): readonly ObjectLiteralSpan[] {
  const out: ObjectLiteralSpan[] = [];
  const stack: BraceFrame[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipStringOrTemplate(src, i);
      continue;
    }
    if (ch === "{") {
      const parent = stack[stack.length - 1];
      const skip = (parent?.skip ?? false) || isNonLiteralBraceContext(src, i);
      stack.push({ start: i, skip });
      i++;
      continue;
    }
    if (ch === "}") {
      const frame = stack.pop();
      if (frame !== undefined && !frame.skip) {
        out.push({ start: frame.start, end: i, body: src.slice(frame.start + 1, i) });
      }
      i++;
      continue;
    }
    i++;
  }
  return out;
}

/** `interface Name … {`, `type Name … = {`, or `const`/`let`/`var {` (destructuring) immediately before `bracePos`. */
function isNonLiteralBraceContext(src: string, bracePos: number): boolean {
  const windowStart = Math.max(0, bracePos - 400);
  const before = src.slice(windowStart, bracePos);
  if (
    /(?:^|[;{}\n])\s*(?:export\s+)?interface\s+[A-Za-z_$][\w$]*(?:<[^{]*>)?\s*(?:extends\s+[^{]*)?$/.test(
      before,
    )
  ) {
    return true;
  }
  if (/(?:^|[;{}\n])\s*(?:export\s+)?type\s+[A-Za-z_$][\w$]*(?:<[^=]*>)?\s*=\s*$/.test(before)) {
    return true;
  }
  if (/\b(?:const|let|var)\s*$/.test(before)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Object-literal property parsing — the three forms connectors actually use
// ---------------------------------------------------------------------------------------------

/**
 * Splits an object literal's body into its top-level properties and classifies each into one of
 * the three real syntactic shapes: explicit (`key: value`), quoted (`"key": value`), or shorthand
 * (`key` alone). Anything else at top level — a spread, a computed key, a method shorthand — is
 * silently skipped: none of those are a `service`/`type`/`metadata` property this gate cares about.
 */
export function parseTopLevelProps(body: string): readonly ObjectProp[] {
  const out: ObjectProp[] = [];
  for (const raw of splitTopLevelCommas(body)) {
    const part = raw.trim();
    if (part === "" || part.startsWith("...")) {
      continue;
    }
    const quoted = /^(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*:\s*([\s\S]*)$/.exec(part);
    if (quoted !== null) {
      out.push({ key: quoted[2] ?? "", valueText: (quoted[3] ?? "").trim() });
      continue;
    }
    const explicit = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([\s\S]*)$/.exec(part);
    if (explicit !== null) {
      out.push({ key: explicit[1] ?? "", valueText: (explicit[2] ?? "").trim() });
      continue;
    }
    const shorthand = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(part);
    if (shorthand !== null) {
      out.push({ key: shorthand[1] ?? "", valueText: null });
    }
  }
  return out;
}
