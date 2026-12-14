// Static invariant rule D33(e): the `__nimbus-pdf-extract` self-role is confined (I65).
// docs/SECURITY-INVARIANTS.md describes the rule in the I65 section.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `pdf-extract-role-confined`. The PDF extraction role parses hostile bytes, so it must run only
// as the sandboxed one-shot child `clips/pdf/pdf-extract-runner.ts` starts (no network, no writes, a
// credential-free env). Two clauses, as D33(a):
// (a) the `__nimbus-pdf-extract` sentinel is named only by `platform/runtime-layout.ts`, which defines
//     it (`index.ts` dispatches via `ROLE_SENTINELS.pdf`, never the literal);
// (b) `selfSpawn("pdf", …)` (any quote) is called only from `clips/pdf/pdf-extract-runner.ts`.
// Both scan comment-stripped source (the sentinel and the role ARE string literals). Test files and
// anything outside packages/gateway/src/ are not scanned. STATED BOUND, as D33(a): a dynamically
// composed role string, a `selfSpawn(role)` with a variable, a hand-built spec reading
// `ROLE_SENTINELS.pdf` as a property, or an aliased `selfSpawn` evades a text scan; the runner being
// the only code that starts the child is the real defense.
const RULE = "pdf-extract-role-confined";
const SENTINEL_RE = /__nimbus-pdf-extract/g;
const SENTINEL_ALLOWED: readonly string[] = ["packages/gateway/src/platform/runtime-layout.ts"];
const SELFSPAWN_RE = /\bselfSpawn\s*\(\s*["'`]pdf["'`]/g;
const SELFSPAWN_ALLOWED: readonly string[] = [
  "packages/gateway/src/clips/pdf/pdf-extract-runner.ts",
];

export function checkPdfExtractRoleConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files) {
    if (f.relPath.endsWith(".test.ts")) continue;
    if (!f.relPath.startsWith("packages/gateway/src/")) continue;
    const code = stripComments(f.contents);
    const original = f.contents.split("\n");
    const scans: Array<[RegExp, readonly string[]]> = [
      [SENTINEL_RE, SENTINEL_ALLOWED],
      [SELFSPAWN_RE, SELFSPAWN_ALLOWED],
    ];
    for (const [re, allowed] of scans) {
      if (allowed.includes(f.relPath)) continue;
      for (const m of code.matchAll(re)) {
        const line = code.slice(0, m.index).split("\n").length;
        out.push({ rule: RULE, file: f.relPath, line, snippet: (original[line - 1] ?? "").trim() });
      }
    }
  }
  return out;
}
