/** Escape SQL LIKE metacharacters so the bound value matches literally (no wildcard leakage). */
export function escapeLikeWildcards(s: string): string {
  return s
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("%", String.raw`\%`)
    .replaceAll("_", String.raw`\_`);
}

/**
 * How well the symbol entity `e` matches the name bound to ?1: its exact name, then a method's own
 * name (`Get` for `Client.Get`), then anything else the query let through.
 */
export const SYMBOL_NAME_RANK_SQL = `CASE
  WHEN json_extract(e.metadata, '$.name') = ?1 THEN 0
  WHEN substr(json_extract(e.metadata, '$.name'), -length(?1) - 1) = '.' || ?1 THEN 1
  ELSE 2 END`;
