import type { Database } from "bun:sqlite";

/** An indexed item's `<service>:<type>`, the key its source kind and authority are looked up by. */
export function serviceTypeOf(db: Database, itemId: string): string {
  const r = db.query("SELECT service, type FROM item WHERE id = ?").get(itemId) as {
    service: string;
    type: string;
  } | null;
  return r === null ? "unknown:unknown" : `${r.service}:${r.type}`;
}
