/**
 * A descending string comparator (byte-order for ASCII ids, matching SQLite's BINARY collation),
 * for tests that assert `ORDER BY ... id DESC`. One flat definition so tests do not nest ternaries.
 */
export function compareDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? 1 : -1;
}
