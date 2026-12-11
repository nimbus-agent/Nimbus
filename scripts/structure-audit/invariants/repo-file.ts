// Static invariant rule (D24 extension): the fetched repository files are written only by their store
// (Phase 8 S1b, schema V111). docs/SECURITY-INVARIANTS.md describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `repo-file-confined`. A WRITE verb on `repo_file` may appear only in the store
// (`servicecatalog/repo-file-store.ts`) and the V111 DDL file. Its two mutators are named only in the
// store and in `sync/repo-file-capabilities.ts`, which binds them to the GitHub and GitLab syncs' own
// repositories; the erasure `deleteRepoFilesForProvider` only in the store and the two owner erasures. Reads are unrestricted. Stated bound: a text scan, so a dynamically composed table name
// evades it; the store's being the only writer is the real defense.
const SRC = "packages/gateway/src/";
const STORE = `${SRC}servicecatalog/repo-file-store.ts`;
const DDL = `${SRC}index/repo-file-v111-sql.ts`;
const CAPS = `${SRC}sync/repo-file-capabilities.ts`;
const RULE = "repo-file-confined";

const WRITE_RE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+(?:["'`[]?\w+["'`\]]?\s*\.\s*)?["'`[]?repo_file\b/gi;

const NAME_RULES: ReadonlyArray<{ re: RegExp; allowed: readonly string[] }> = [
  { re: /\brecordRepoFiles\b/g, allowed: [STORE, CAPS] },
  { re: /\bpruneRepoFilesExcept\b/g, allowed: [STORE, CAPS] },
  // The two owner erasures (`nimbus data delete`; `connector remove` via `deleteAllItemsForService`).
  {
    re: /\bdeleteRepoFilesForProvider\b/g,
    allowed: [STORE, `${SRC}index/item-store.ts`, `${SRC}commands/data-delete.ts`],
  },
];

function scanFile(f: FileEntry, out: Violation[]): void {
  const commentFree = stripComments(f.contents);
  const add = (index: number | undefined): void => {
    const line = commentFree.slice(0, index).split("\n").length;
    const snippet = (f.contents.split("\n")[line - 1] ?? "").trim();
    out.push({ rule: RULE, file: f.relPath, line, snippet });
  };
  if (f.relPath !== STORE && f.relPath !== DDL) {
    for (const m of commentFree.matchAll(WRITE_RE)) add(m.index);
  }
  for (const r of NAME_RULES.filter((n) => !n.allowed.includes(f.relPath))) {
    for (const m of commentFree.matchAll(r.re)) add(m.index);
  }
}

const inScope = (f: FileEntry): boolean =>
  f.relPath.startsWith(SRC) &&
  !f.relPath.endsWith(".test.ts") &&
  !f.relPath.endsWith(".test-helpers.ts");

export function checkRepoFileConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files.filter(inScope)) scanFile(f, out);
  return out;
}
