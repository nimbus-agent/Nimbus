/**
 * V121 - honeytokens (Phase 12 Wave 4): fake credentials planted in a local file, and the sightings of them.
 *
 * `honeytoken` is one planted decoy; `honeytoken_value` holds the keyed BLAKE3 of each of its values (an AWS decoy
 * has two), never the value, so a copy of the index does not say which strings are decoys. `salt_check` is the
 * keyed hash of a fixed text: it tells whether the Vault still holds the salt the hashes were made with.
 * `honeytoken_alert` is one open alert per (decoy, place, detail); repeats raise `count`.
 */
export const HONEYTOKEN_V121_DESCRIPTION = "honeytokens: planted decoys and their sightings";

export const HONEYTOKEN_V121_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS honeytoken (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('github','aws')),
  file       TEXT NOT NULL,
  planted_at INTEGER NOT NULL,
  removed_at INTEGER,
  salt_check BLOB NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS honeytoken_value (
  hash          BLOB PRIMARY KEY,
  honeytoken_id TEXT NOT NULL,
  part          TEXT NOT NULL CHECK (part IN ('github_token','aws_key_id','aws_secret'))
)`,
  `CREATE TABLE IF NOT EXISTS honeytoken_alert (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  honeytoken_id TEXT NOT NULL,
  place         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  count         INTEGER NOT NULL DEFAULT 1,
  acked_at      INTEGER
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS honeytoken_alert_open
  ON honeytoken_alert(honeytoken_id, place, detail) WHERE acked_at IS NULL`,
];
