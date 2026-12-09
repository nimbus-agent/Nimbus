// Static invariant rule D33(d): the `__nimbus-handshake` self-role and its spec wrapper are confined (I43).
// A file of its own because extension-grants-eval.ts, where D33(a)-(c) live, is at the size limit.
// docs/SECURITY-INVARIANTS.md describes the rule in the I43 section.

import { stripComments, stripStringLiterals } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// ---- D33(d) (the contract-version handshake role, I43) -------------------------------------------
// Rule `handshake-role-confined`. The handshake role runs between the MCP client and the sandbox
// wrapper for an extension that declares `contractVersions`, so a spawn of it must come only from the
// spec builders that wrap an already-sandboxed spec — never in place of the sandbox. Three clauses:
// (a) the `__nimbus-handshake` sentinel is named only by `platform/runtime-layout.ts`, which defines it
//     (`index.ts` dispatches via `ROLE_SENTINELS.handshake`, never the literal);
// (b) `selfSpawn("handshake", …)` (any quote) is called only from `extensions/handshake-spec.ts`
//     (`wrapHandshakeSpec`, in a dependency-free module, as `extension-launch-command.ts` is);
// (c) `wrapHandshakeSpec` is named only by that module and the two builders that call it,
//     `extensions/extension-runtime.ts` (the run) and `extensions/eval/eval-spawn-spec.ts` (the eval).
// (a) and (b) scan comment-stripped source (the sentinel and the role ARE string literals, as D33(a));
// (c) matches a word after comments and string literals are stripped, so an aliased import is caught.
// Test files and anything outside packages/gateway/src/ are not scanned. STATED BOUND, as D33(c): a
// dynamically composed role string, a `selfSpawn(role)` with a variable or a computed-key call evades a
// text scan, and a second use inside an allow-listed file is exempt whole-file; I43's pin that the spec
// is built once inside `prepareSpawn` is the real defense for the run. Two shapes the scan cannot see,
// both inherited from D33(a): a hand-built spec reading `ROLE_SENTINELS.handshake` as a property (the
// literal never appears; `index.ts`'s dispatch legitimately reads it), and an aliased `selfSpawn`
// (`const s = selfSpawn; s("handshake", …)`) called with the role.
const RULE = "handshake-role-confined";
const SENTINEL_RE = /__nimbus-handshake/g;
const SENTINEL_ALLOWED: readonly string[] = ["packages/gateway/src/platform/runtime-layout.ts"];
const SELFSPAWN_RE = /\bselfSpawn\s*\(\s*["'`]handshake["'`]/g;
const SPEC_MODULE = "packages/gateway/src/extensions/handshake-spec.ts";
const SELFSPAWN_ALLOWED: readonly string[] = [SPEC_MODULE];
const WRAPPER_RE = /\bwrapHandshakeSpec\b/g;
const WRAPPER_ALLOWED: readonly string[] = [
  SPEC_MODULE,
  "packages/gateway/src/extensions/extension-runtime.ts",
  "packages/gateway/src/extensions/eval/eval-spawn-spec.ts",
];

export function checkHandshakeRoleConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files) {
    if (f.relPath.endsWith(".test.ts")) continue;
    if (!f.relPath.startsWith("packages/gateway/src/")) continue;
    const commentFree = stripComments(f.contents);
    const code = stripStringLiterals(commentFree);
    const original = f.contents.split("\n");
    const scans: Array<[string, RegExp, readonly string[]]> = [
      [commentFree, SENTINEL_RE, SENTINEL_ALLOWED],
      [commentFree, SELFSPAWN_RE, SELFSPAWN_ALLOWED],
      [code, WRAPPER_RE, WRAPPER_ALLOWED],
    ];
    for (const [src, re, allowed] of scans) {
      if (allowed.includes(f.relPath)) continue;
      for (const m of src.matchAll(re)) {
        const line = src.slice(0, m.index).split("\n").length;
        out.push({ rule: RULE, file: f.relPath, line, snippet: (original[line - 1] ?? "").trim() });
      }
    }
  }
  return out;
}
