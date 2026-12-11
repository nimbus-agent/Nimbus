// Static invariant rule (D24 extension): the cost lines are written only by their store (Phase 7, the Cost
// Pack, schema V109). docs/SECURITY-INVARIANTS.md describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `cost-line-confined`. A WRITE verb (`DROP TABLE IF EXISTS` included) on `cost_line` or its import
// ledger `cost_import` may appear only in the store (`finops/cost-line-store.ts`) and the V109 DDL file. The
// store's five mutators are named only where they belong: `replaceCostLines` in the store,
// `finops/cost-import.ts` (the owner's import, which reconciles a file's totals before it replaces a tuple's
// days and records the import) and `finops/cost-sync-intake.ts` (slice 5: a sync's month of lines for its OWN
// source, whose `ingestSyncedCostLines` is named only there and in `sync/cost-sync-capabilities.ts`, the
// `replaceCostLinesForMonth` capability that binds the source to the syncable's service);
// `deleteCostImport` and `recordCostImport` in the store and the import (and, with `replaceCostLines`, Phase 8
// S5a-3's `finops/watershed-import.ts`, the owner's Watershed export import); `deleteCostLinesBySource` in
// the store, `index/item-store.ts` (`deleteAllItemsForService`, which `connector remove` reaches through
// `LocalIndex.removeConnectorIndexData`) and `commands/data-delete.ts` (the two owner erasures);
// `pruneCostLinesBefore` in the store and `finops/cost-retention.ts`. Reads are unrestricted, so
// no syncable, agent, RPC or other store can write a line around the import's reconciliation, or erase one.
//
// Stated bounds: a text scan, so a dynamically composed table name evades it (as D33(b) says); the store's
// being the only writer is the real defense. `iterateGlob` skips every `-sql.ts` file, so the real scan
// never visits the DDL file; it stays in the allow-list only so a synthetic file set can carry it.
const SRC = "packages/gateway/src/";
const STORE = `${SRC}finops/cost-line-store.ts`;
const DDL = `${SRC}index/cost-line-v109-sql.ts`;
const IMPORT = `${SRC}finops/cost-import.ts`;
// Phase 8 S5a-3: the owner's Watershed export import writes its own carbon lines and ledger rows, like FOCUS.
const WATERSHED = `${SRC}finops/watershed-import.ts`;
const INTAKE = `${SRC}finops/cost-sync-intake.ts`;
const CAPABILITIES = `${SRC}sync/cost-sync-capabilities.ts`;
const RULE = "cost-line-confined";

const WRITE_RE =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|UPDATE(?:\s+OR\s+\w+)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+(?:["'`[]?\w+["'`\]]?\s*\.\s*)?["'`[]?(?:cost_line|cost_import)\b/gi;

const NAME_RULES: ReadonlyArray<{ re: RegExp; allowed: readonly string[] }> = [
  { re: /\breplaceCostLines\b/g, allowed: [STORE, IMPORT, INTAKE, WATERSHED] },
  { re: /\bingestSyncedCostLines\b/g, allowed: [INTAKE, CAPABILITIES] },
  // Slice 8: the re-price rewrites a source's lines, so it is a mutator like the others.
  { re: /\brepriceCostLines\b/g, allowed: [STORE, INTAKE] },
  { re: /\brepriceSyncedCostLines\b/g, allowed: [INTAKE, CAPABILITIES] },
  { re: /\bdeleteCostImport\b/g, allowed: [STORE, IMPORT, WATERSHED] },
  { re: /\brecordCostImport\b/g, allowed: [STORE, IMPORT, WATERSHED] },
  {
    re: /\bdeleteCostLinesBySource\b/g,
    allowed: [STORE, `${SRC}index/item-store.ts`, `${SRC}commands/data-delete.ts`],
  },
  { re: /\bpruneCostLinesBefore\b/g, allowed: [STORE, `${SRC}finops/cost-retention.ts`] },
  // Phase 8 S5a-2: the month's spend reaches only Climatiq's calculator, through its bound capability.
  {
    re: /\breadCostViewSpendForMonth\b/g,
    allowed: [CAPABILITIES, `${SRC}finops/cost-spend-read.ts`, `${SRC}connectors/climatiq-sync.ts`],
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

export function checkCostLineConfinement(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files.filter(inScope)) scanFile(f, out);
  return out;
}
