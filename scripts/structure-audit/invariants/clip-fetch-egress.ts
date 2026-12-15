// Static invariant rule D22 (clip-fetch): the I29 `clip_fetch` appender. docs/SECURITY-INVARIANTS.md
// describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// `egress/clip-fetch-egress.ts`'s `recordClipFetchEgress` appends the one row before each hop of a
// gateway-side PDF download. Its sole caller is `clips/pdf/pdf-fetch.ts`, the one fetch function.
// Named anywhere else it would be a second, unreviewed path to an arbitrary public host, or a forged
// row. Stated bound: a text scan over comment-stripped source; an alias evades it, so `pdf-fetch.ts`
// being the only place that fetches a clip PDF is the real defense.
const RE = /\brecordClipFetchEgress\b/g;
const ALLOWED: readonly string[] = [
  "packages/gateway/src/egress/clip-fetch-egress.ts",
  "packages/gateway/src/clips/pdf/pdf-fetch.ts",
];

export function checkClipFetchAppenderConfinement(files: readonly FileEntry[]): Violation[] {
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
        rule: "clip-fetch-appender-confined",
        file: f.relPath,
        line,
        snippet: (original[line - 1] ?? "").trim(),
      });
    }
  }
  return out;
}
