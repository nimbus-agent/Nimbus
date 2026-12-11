// Static invariant rule D22 (iac-cost, Phase 8 S5c): the I29 `iac_cost` appender. docs/SECURITY-INVARIANTS.md
// describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// `egress/iac-cost-egress.ts`'s `recordIacCostEgress` appends the one row before a sandboxed Infracost
// run. Its sole caller is `connectors/lazy-mesh/iac-cost-runner.ts`, which appends after every local
// refusal and before the spawn. Named anywhere else it would be a second, unreviewed path to the
// pricing API, or a forged row. Stated bound: a text scan over comment-stripped source; an alias
// evades it, so the runner being the only holder of the sandbox spawn for this policy is the real defense.
const RE = /\brecordIacCostEgress\b/g;
const ALLOWED: readonly string[] = [
  "packages/gateway/src/egress/iac-cost-egress.ts",
  "packages/gateway/src/connectors/lazy-mesh/iac-cost-runner.ts",
];

export function checkIacCostAppenderConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files) {
    if (f.relPath.endsWith(".test.ts")) continue;
    if (!f.relPath.startsWith("packages/gateway/src/")) continue;
    if (ALLOWED.includes(f.relPath)) continue;
    const stripped = stripComments(f.contents);
    const original = f.contents.split("\n");
    for (const m of stripped.matchAll(RE)) {
      const line = stripped.slice(0, m.index).split("\n").length;
      out.push({
        rule: "iac-cost-appender-confined",
        file: f.relPath,
        line,
        snippet: (original[line - 1] ?? "").trim(),
      });
    }
  }
  return out;
}
