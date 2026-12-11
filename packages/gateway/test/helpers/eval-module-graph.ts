/**
 * The eval role's module graph (I49 / D38), walked from source: static value edges and re-exports
 * (`import type` is erased) plus dynamic `import()` edges, from `extensions/eval/eval-role.ts` —
 * the graph the role actually evaluates, including its in-run imports. Shared by the I49 tests so
 * every one of them asserts over the same walk.
 */
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { SRC_ROOT } from "./security-invariants.ts";

const EDGE_RE =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s*)?["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/gm;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveSpec(from: string, spec: string): string | undefined {
  const base = resolve(from, "..", spec);
  return [base, `${base}.ts`, join(base, "index.ts")].find(isFile);
}

/** Every file reached from the eval role, relative to `packages/gateway/src`, `/`-separated. */
export function evalRoleModuleGraph(): string[] {
  const seen = new Set<string>();
  const stack = [join(SRC_ROOT, "extensions", "eval", "eval-role.ts")];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const code = stripComments(readFileSync(file, "utf8"));
    for (const m of code.matchAll(EDGE_RE)) {
      const r = resolveSpec(file, (m[1] ?? m[2]) as string);
      if (r !== undefined) stack.push(r);
    }
  }
  return [...seen].map((f) => relative(SRC_ROOT, f).replaceAll("\\", "/"));
}
