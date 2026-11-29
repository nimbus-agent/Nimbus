import type { Database } from "bun:sqlite";

/**
 * The one answer to "is this connector connected": a `sync_state` row EXISTS and says a credential
 * is configured. Row existence alone is wrong: the scheduler creates a `configured = 0` row for
 * every registered-but-unconfigured connector on its first tick (`connectors/health.ts`), so a
 * fresh or upgraded install has a row for ~90 connectors nobody set up.
 *
 * A configured connector whose last attempt failed (`error`, `unauthenticated`, `rate_limited`)
 * IS connected: it is "connected but failing", which `connector list` / `doctor` report on their
 * own and which a briefing must not describe as "not connected".
 */
export const CONNECTED_SYNC_STATE_SQL = "configured != 0 AND health_state != 'not_configured'";

export function isConnectorConnected(db: Database, connectorId: string): boolean {
  return (
    db
      .query(`SELECT 1 AS n FROM sync_state WHERE connector_id = ? AND ${CONNECTED_SYNC_STATE_SQL}`)
      .get(connectorId) !== null
  );
}

/** `connected` per `isConnectorConnected`; `lastSyncMs` is `last_sync_at`, and only a connected connector has one. */
export function connectedSyncTime(
  db: Database,
  connectorId: string,
): { connected: boolean; lastSyncMs: number | null } {
  const row = db
    .query(
      `SELECT last_sync_at FROM sync_state WHERE connector_id = ? AND ${CONNECTED_SYNC_STATE_SQL}`,
    )
    .get(connectorId) as { last_sync_at: number | null } | null;
  return { connected: row !== null, lastSyncMs: row?.last_sync_at ?? null };
}
