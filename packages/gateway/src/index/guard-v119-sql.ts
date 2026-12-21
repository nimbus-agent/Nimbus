/**
 * V119 - the customer-data guard (Phase 12 Wave 5, slice 1).
 *
 * `guard_fp` holds salted fingerprints (BLAKE3, never the value) of customer data found in indexed items, one row per
 * (hash, kind, item); `WITHOUT ROWID`, so the 32-byte hash is stored once (in the primary key) rather than in a
 * rowid table plus its key index. Text runs are stored winnowed (`guard/winnow.ts`). `guard_common` holds the
 * fingerprints too common to mean anything. `guard_reveal` is the owner's time-boxed reveal of one item.
 * `guard_allow` is the owner's time-boxed allowance for one repository key. `guard_own_address` holds the
 * owner's own addresses (never customer data). `guard_meta` is key/value bookkeeping.
 *
 * No foreign key (V116's precedent): the item delete paths clean `guard_fp` and `guard_reveal` themselves.
 */
export const GUARD_V119_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS guard_fp (
  hash    BLOB NOT NULL,
  kind    TEXT NOT NULL CHECK (kind IN ('email','phone','name','text')),
  item_id TEXT NOT NULL,
  PRIMARY KEY (hash, kind, item_id)
) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS guard_fp_item ON guard_fp(item_id)`,
  `CREATE TABLE IF NOT EXISTS guard_common (
  hash BLOB PRIMARY KEY
)`,
  `CREATE TABLE IF NOT EXISTS guard_reveal (
  item_id     TEXT PRIMARY KEY,
  expires_at  INTEGER NOT NULL,
  revealed_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS guard_allow (
  repo_key   TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS guard_own_address (
  address TEXT PRIMARY KEY,
  source  TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS guard_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`,
];

export const GUARD_V119_DESCRIPTION = "customer-data guard (Phase 12)";
