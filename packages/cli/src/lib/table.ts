/** The gap between two columns: wide enough to read as a separator, never collapsing to nothing. */
const COLUMN_GAP = 2;

/**
 * Renders a plain-text table whose column widths come from the data: each column is as wide as its
 * longest cell (header included) plus a two-space gap, and the LAST column is left unpadded so a
 * row carries no trailing whitespace. Returns the header, a divider as wide as the header, then
 * one line per row. Rows shorter than the header read as empty cells.
 */
export function renderTable(
  header: readonly string[],
  rows: readonly (readonly string[])[],
): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: readonly string[]): string =>
    header
      .map((_, i) => {
        const cell = cells[i] ?? "";
        return i === header.length - 1 ? cell : cell.padEnd((widths[i] ?? 0) + COLUMN_GAP);
      })
      .join("");
  const head = line(header);
  return [head, "-".repeat(head.length), ...rows.map(line)];
}

/**
 * The same kind of table without the divider: every column as wide as its widest cell, two spaces
 * between, no trailing space. A cell beyond the header is kept, unpadded.
 */
export function tableLines(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string[] {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)];
}
