// Static invariant rule (D24 extension): what the index holds about a service is erased through one list.
// docs/SECURITY-INVARIANTS.md describes it.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `service-erasure`. The two ways a connector's data goes away (`LocalIndex.removeConnectorIndexData` and
// `nimbus data delete`) both call `eraseServiceRows`, that list calls `deleteAllItemsForService`, and nobody else
// names it or has a statement of its own for a service's items, so no path deletes them and forgets a store that goes
// with them.
// Stated bound: a text scan. What the list erases is what `index/service-erasure.test.ts` proves.
const SRC = "packages/gateway/src/";
const LIST = `${SRC}index/service-erasure.ts`;
const ITEM_STORE = `${SRC}index/item-store.ts`;
const RULE = "service-erasure";

const MUST_CALL: readonly (readonly [string, string])[] = [
  [`${SRC}index/local-index.ts`, "eraseServiceRows("],
  [`${SRC}commands/data-delete.ts`, "eraseServiceRows("],
  [LIST, "deleteAllItemsForService("],
];

const ITEMS_OF_A_SERVICE_DELETED =
  /\bdeleteAllItemsForService\b|\bDELETE\s+FROM\s+["'`[]?item["'`\]]?\s+WHERE\s+["'`[]?service\b/gi;

const isTest = (path: string): boolean =>
  /\.(?:test|test-helpers)\.ts$/.test(path) || path.includes("/testing/");

export function checkServiceErasure(files: readonly FileEntry[]): Violation[] {
  const scanned = files
    .filter((f) => f.relPath.startsWith(SRC) && !isTest(f.relPath))
    .map((f) => ({ path: f.relPath, code: stripComments(f.contents) }));
  const silent = MUST_CALL.filter(
    ([path, call]) => !(scanned.find((f) => f.path === path)?.code ?? "").includes(call),
  ).map(([file, call]) => ({ rule: RULE, file, line: 1, snippet: `${call} is not called` }));
  const elsewhere = scanned
    .filter((f) => f.path !== LIST && f.path !== ITEM_STORE)
    .flatMap((f) =>
      [...f.code.matchAll(ITEMS_OF_A_SERVICE_DELETED)].map((m) => ({
        rule: RULE,
        file: f.path,
        line: f.code.slice(0, m.index).split("\n").length,
        snippet: m[0],
      })),
    );
  return [...silent, ...elsewhere];
}
