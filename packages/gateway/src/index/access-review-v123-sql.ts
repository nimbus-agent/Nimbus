/**
 * V123 - the access-review tables (Phase 12 Wave 4, invariant I72), written only by `access/store.ts`.
 *
 * What AWS IAM grants in the account the stored credential belongs to, and when each part was last used. AWS gives no
 * date for an inline policy or an attachment, so `hash_since` and `first_seen_at` are when Nimbus first saw them.
 * `aws_id` is AWS's own id: a role deleted and made again under the same name is another one, and its dates start over.
 * `noticed_at` and `notice_at` are for the notification about a policy's first unused entry: which policies it already
 * covered, and when the last one was shown.
 * An action entry is kept without its resources and conditions; the document itself is kept only as a hash.
 */
export const ACCESS_REVIEW_V123_DESCRIPTION =
  "access review: what AWS grants and when it was last used";

export const ACCESS_REVIEW_V123_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS access_run (
  account           TEXT PRIMARY KEY,
  last_attempt_at   INTEGER NOT NULL,
  inventory_at      INTEGER,
  inventory_gap     TEXT,
  reports_gap       TEXT,
  held_back         INTEGER NOT NULL DEFAULT 0,
  untracked_regions TEXT NOT NULL DEFAULT '[]',
  notice_at         INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS access_principal (
  account       TEXT NOT NULL,
  arn           TEXT NOT NULL,
  aws_id        TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('user','role','group')),
  name          TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, arn)
)`,
  `CREATE TABLE IF NOT EXISTS access_policy (
  account         TEXT NOT NULL,
  policy_key      TEXT NOT NULL,
  aws_id          TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('managed','inline')),
  name            TEXT NOT NULL,
  document_hash   TEXT,
  hash_since      INTEGER NOT NULL,
  default_version TEXT,
  boundary_uses   INTEGER NOT NULL DEFAULT 0,
  holders_unclear INTEGER NOT NULL DEFAULT 0 CHECK (holders_unclear IN (0, 1)),
  noticed_at      INTEGER,
  PRIMARY KEY (account, policy_key)
)`,
  `CREATE TABLE IF NOT EXISTS access_attachment (
  account       TEXT NOT NULL,
  policy_key    TEXT NOT NULL,
  principal     TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, policy_key, principal)
)`,
  `CREATE TABLE IF NOT EXISTS access_entry (
  account       TEXT NOT NULL,
  policy_key    TEXT NOT NULL,
  statement     INTEGER NOT NULL,
  entry         TEXT NOT NULL,
  not_resource  INTEGER NOT NULL DEFAULT 0 CHECK (not_resource IN (0, 1)),
  has_condition INTEGER NOT NULL DEFAULT 0 CHECK (has_condition IN (0, 1)),
  PRIMARY KEY (account, policy_key, statement, entry)
)`,
  `CREATE TABLE IF NOT EXISTS access_subject (
  account         TEXT NOT NULL,
  arn             TEXT NOT NULL,
  last_attempt_at INTEGER,
  report_at       INTEGER,
  gap             TEXT,
  PRIMARY KEY (account, arn)
)`,
  `CREATE TABLE IF NOT EXISTS access_use (
  account      TEXT NOT NULL,
  subject      TEXT NOT NULL,
  service      TEXT NOT NULL,
  action       TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER,
  PRIMARY KEY (account, subject, service, action)
)`,
];
