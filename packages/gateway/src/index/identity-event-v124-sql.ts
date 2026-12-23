/**
 * V124 - identity events (Phase 12 Wave 3, I73): the security events of the Okta System Log.
 *
 * They are about colleagues, so they are not index items: nothing that lists, searches, embeds or shares items can
 * reach them. Written by `identity-events/store.ts` alone (static D59), kept for 90 days.
 */
export const IDENTITY_EVENT_V124_DESCRIPTION = "identity events: Okta sign-in and admin events";

export const IDENTITY_EVENT_V124_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS identity_event (
  uuid             TEXT PRIMARY KEY,
  published        INTEGER NOT NULL,
  event_type       TEXT NOT NULL,
  result           TEXT,
  reason           TEXT,
  severity         TEXT,
  actor_id         TEXT,
  actor_type       TEXT,
  actor_login      TEXT,
  ip               TEXT,
  country          TEXT,
  as_org           TEXT,
  is_proxy         INTEGER,
  threat_suspected INTEGER NOT NULL DEFAULT 0,
  target_ids       TEXT NOT NULL DEFAULT '[]',
  target_types     TEXT NOT NULL DEFAULT '[]'
)`,
  "CREATE INDEX IF NOT EXISTS identity_event_published ON identity_event(published)",
];
