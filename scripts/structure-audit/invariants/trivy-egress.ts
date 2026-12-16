// Static invariant rule D22 (trivy, Phase 12 slice 3): the I29 Trivy database-download appender.
// docs/SECURITY-INVARIANTS.md describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// `egress/trivy-egress.ts`'s `recordTrivyDbEgress` appends one row before each spawned Trivy
// database-download attempt. Its sole caller is `connectors/lazy-mesh/trivy-runner.ts`, which
// appends after every local refusal (offline, not due, binary, confinement, free space) and
// immediately before the spawn. Named anywhere else it would be a second, unreviewed path to the
// registries, or a forged row. Stated bound: a text scan over comment-stripped source; an alias
// evades it, so the runner being the only code that starts the download child is the real defense.
const RE = /\brecordTrivyDbEgress\b/g;
const ALLOWED: readonly string[] = [
  "packages/gateway/src/egress/trivy-egress.ts",
  "packages/gateway/src/connectors/lazy-mesh/trivy-runner.ts",
];

export function checkTrivyAppenderConfinement(files: readonly FileEntry[]): Violation[] {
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
        rule: "trivy-appender-confined",
        file: f.relPath,
        line,
        snippet: (original[line - 1] ?? "").trim(),
      });
    }
  }
  return out;
}
