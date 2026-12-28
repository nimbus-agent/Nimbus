/**
 * Lists of item types kept in code: `const CONFLICT_TYPES = ["pr", "issue"]`, or `types: ["pr"]` in a call. The
 * statement they are bound into says only `type IN (?, ?)`, so `read-sites.ts` cannot see which types it reads.
 */

import type { FileEntry } from "../check-nimbus-invariants.ts";
import { stripComments } from "../lib.ts";
import { isProductionFile, isWriterFile } from "./census-files.ts";
import type { ReadTriple } from "./read-sites.ts";

const TYPE_LIST =
  /\bconst\s+\w*TYPES\b[^=;]*=\s*(?:new\s+Set(?:<[^>]*>)?\(\s*|Object\.freeze\(\s*)?\[([^\]]*)\]|\btypes\s*:\s*\[([^\]]*)\]/g;

/**
 * The item types that the lists in `contents` name, each at the line where its list begins.
 *
 * A list is one of item types when at least half of its words are in `writtenTypes`, since a list of something else may
 * share a word with them. One without a single stored type is therefore not seen.
 */
export function extractTypeListReads(
  file: string,
  contents: string,
  writtenTypes: ReadonlySet<string>,
): readonly ReadTriple[] {
  const src = stripComments(contents);
  return [...src.matchAll(TYPE_LIST)].flatMap((match) => {
    const words = [...(match[1] ?? match[2] ?? "").matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? "");
    const stored = words.filter((word) => writtenTypes.has(word)).length;
    if (stored === 0 || stored * 2 < words.length) return [];
    const line = src.slice(0, match.index).split("\n").length;
    return words.map((value): ReadTriple => ({ table: "item", kind: "type", value, file, line }));
  });
}

/** Every such read in `files`. A writer's own lists are left out: they name its vendor's types, not the index's. */
export function collectTypeListReads(
  files: readonly FileEntry[],
  writtenTypes: ReadonlySet<string>,
): readonly ReadTriple[] {
  return files
    .filter(({ relPath }) => isProductionFile(relPath) && !isWriterFile(relPath))
    .flatMap(({ relPath, contents }) => extractTypeListReads(relPath, contents, writtenTypes));
}
