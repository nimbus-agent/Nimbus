/** Maps raw rows to the caller's columns; null when any row cannot be read. */
export function rowsByColumn(
  collected: readonly unknown[],
  names: readonly string[],
  columns: readonly string[],
): Record<string, string | null>[] | null {
  const index = new Map(names.map((n, i) => [n, i] as const));
  const rows: Record<string, string | null>[] = [];
  for (const row of collected) {
    if (!Array.isArray(row) || row.length !== names.length) return null;
    const out: Record<string, string | null> = {};
    for (const c of columns) {
      const v: unknown = row[index.get(c) as number];
      if (v !== null && typeof v !== "string") return null;
      out[c] = v;
    }
    rows.push(out);
  }
  return rows;
}
