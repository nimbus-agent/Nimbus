// Static rule: a transaction in the gateway is opened through `db/write.ts`. It has no invariant number.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `write-transactions`. `db.transaction(fn)()` begins deferred: when `fn` reads first and another
// connection writes before `fn` does, SQLite refuses the write at once with "database is locked".
// `dbTransaction` takes the write lock first and waits for it; `dbDeferredTransaction` is for one that
// only reads, or that works long before its first write. Stated bound: a text scan, so a string that
// holds `.transaction(` counts too, and a call by another name (`db["transaction"]`) is not seen.
const GATEWAY = "packages/gateway/src/";
const HOME = `${GATEWAY}db/write.ts`;
const TRANSACTION_RE = /\.\s*transaction\s*(?:<[^()]*>\s*)?\(/g;

const inScope = (f: FileEntry): boolean =>
  f.relPath.startsWith(GATEWAY) &&
  f.relPath !== HOME &&
  !f.relPath.endsWith(".test.ts") &&
  !f.relPath.endsWith(".test-helpers.ts") &&
  !f.relPath.includes("/testing/");

export function checkWriteTransactions(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files.filter(inScope)) {
    const code = stripComments(f.contents);
    for (const m of code.matchAll(TRANSACTION_RE)) {
      const line = code.slice(0, m.index).split("\n").length;
      const snippet = (f.contents.split("\n")[line - 1] ?? "").trim();
      out.push({ rule: "write-transactions", file: f.relPath, line, snippet });
    }
  }
  return out;
}
