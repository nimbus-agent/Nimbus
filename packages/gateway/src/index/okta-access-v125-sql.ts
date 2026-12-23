/**
 * V125 - the Okta part of the access review (Phase 12 Wave 4, invariant I74), written only by `okta-access/store.ts`.
 *
 * Who is assigned to which SAML or WS-Federation application, and the day of the last sign-in to it: a day number in
 * UTC, never a time. `first_seen_at` is when Nimbus first saw the assignment, `created_at` is Okta's own date.
 * `log_read_to` is up to when the log was read, `covered_from` since when it was read without a gap.
 *
 * It also adds `identity_event.origin`, the organization an event is from (I73 (c)). Null: stored before this version.
 */
export const OKTA_ACCESS_V125_DESCRIPTION =
  "access review: Okta application assignments and the day of the last sign-in";

export const OKTA_ACCESS_V125_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS okta_access_run (
  origin       TEXT PRIMARY KEY,
  log_next     TEXT,
  log_read_to  INTEGER,
  covered_from INTEGER,
  sso_seen_on  INTEGER,
  log_gap      TEXT,
  apps_at      INTEGER,
  apps_gap     TEXT,
  other_apps   INTEGER NOT NULL DEFAULT 0,
  notice_at    INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS okta_access_app (
  app_id          TEXT PRIMARY KEY,
  label           TEXT NOT NULL,
  mode            TEXT NOT NULL,
  assigned_at     INTEGER,
  last_attempt_at INTEGER,
  gap             TEXT,
  held_back       INTEGER NOT NULL DEFAULT 0 CHECK (held_back IN (0, 1)),
  noticed_at      INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS okta_access_assignment (
  app_id        TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  user_name     TEXT,
  scope         TEXT CHECK (scope IN ('USER','GROUP')),
  status        TEXT,
  created_at    INTEGER,
  first_seen_at INTEGER NOT NULL,
  last_used_on  INTEGER,
  PRIMARY KEY (app_id, user_id)
)`,
];

export const IDENTITY_EVENT_ORIGIN_V125_ALTER_SQL =
  "ALTER TABLE identity_event ADD COLUMN origin TEXT";
