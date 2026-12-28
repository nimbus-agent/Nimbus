/** Text cut into the rows a terminal really shows, so the live area can be kept below its height. */

const segmenter = new Intl.Segmenter();

interface Row {
  /** Where the row starts in the text it was cut from. */
  readonly start: number;
  readonly text: string;
}

function wrapRows(text: string, width: number): Row[] {
  const rows: Row[] = [];
  let start = 0;
  let row = "";
  let used = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    if (segment === "\n" || segment === "\r\n") {
      rows.push({ start, text: row });
      start = index + segment.length;
      row = "";
      used = 0;
      continue;
    }
    const wide = Bun.stringWidth(segment);
    if (used + wide > width && row !== "") {
      rows.push({ start, text: row });
      start = index;
      row = "";
      used = 0;
    }
    row += segment;
    used += wide;
  }
  rows.push({ start, text: row });
  return rows;
}

export function screenRows(text: string, width: number): string[] {
  return wrapRows(text, Math.max(1, width)).map((r) => r.text);
}

/** The last `max` rows of the text; one of them says how many are above. */
export function tailRows(text: string, width: number, max: number): string[] {
  if (max <= 0) {
    return [];
  }
  const rows = screenRows(text, width);
  if (rows.length <= max) {
    return rows;
  }
  const kept = max - 1;
  const above = `… ${String(rows.length - kept)} lines above`;
  return [above, ...rows.slice(rows.length - kept)];
}

export interface CursorRow {
  readonly before: string;
  /** The character the cursor is on; empty in every other row. */
  readonly at: string;
  readonly after: string;
}

/** At most `max` rows of an edited text, around the row with the cursor. */
export function cursorRows(text: string, cursor: number, width: number, max: number): CursorRow[] {
  // Past the last character of a line the cursor stands on a space of its own.
  const space = cursor >= text.length || text[cursor] === "\n" ? " " : "";
  const padded = `${text.slice(0, cursor)}${space}${text.slice(cursor)}`;
  const rows = wrapRows(padded, Math.max(1, width));
  const line = rows.findLastIndex((r) => r.start <= cursor);
  const shown = Math.max(1, max);
  const first = Math.min(Math.max(0, line - shown + 1), Math.max(0, rows.length - shown));
  return rows.slice(first, first + shown).map((row, i) => {
    if (first + i !== line) {
      return { before: row.text, at: "", after: "" };
    }
    const offset = cursor - row.start;
    const rest = row.text.slice(offset);
    const at = segmenter.segment(rest)[Symbol.iterator]().next().value?.segment ?? "";
    return { before: row.text.slice(0, offset), at, after: rest.slice(at.length) };
  });
}

/** The text on one row, cut with `…` when it is too wide. */
export function fitRow(text: string, width: number): string {
  const rows = screenRows(text, width);
  return rows.length === 1 ? (rows[0] ?? "") : `${screenRows(text, width - 1)[0] ?? ""}…`;
}
