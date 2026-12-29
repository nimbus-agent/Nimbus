import type { SchemaColumn } from "./schema-history-source.ts";

/** A stored column list; null when there is none or it cannot be read. */
export function storedColumns(text: string | null): SchemaColumn[] | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? (v as SchemaColumn[]) : null;
  } catch {
    return null;
  }
}
