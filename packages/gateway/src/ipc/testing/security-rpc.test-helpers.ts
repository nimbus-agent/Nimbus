// The item and sync-state seeds that `security-rpc.test.ts` and `security-rpc.params.test.ts` share.
import type { Database } from "bun:sqlite";

export const TARGET_SCHEMA = 32;

export function seedItem(
  db: Database,
  args: {
    id: string;
    service: string;
    type?: string;
    external_id?: string;
    title?: string;
    body_preview?: string | null;
    metadata?: string;
    modified_at?: number;
    url?: string | null;
  },
): void {
  db.run(
    `INSERT INTO item
       (id, service, type, external_id, title, body_preview, url, canonical_url,
        modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      args.id,
      args.service,
      args.type ?? "code_symbol",
      args.external_id ?? args.id.split(":").slice(1).join(":"),
      args.title ?? "t",
      args.body_preview ?? null,
      args.url ?? null,
      null,
      args.modified_at ?? 1_700_000_000_000,
      null,
      args.metadata ?? "{}",
      1_700_000_000_000,
      0,
    ],
  );
}

export function seedSyncState(db: Database, connectorId: string, depth: string): void {
  db.run(
    `INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth)
     VALUES (?, ?, ?, ?)`,
    [connectorId, Date.now(), null, depth],
  );
}
