/**
 * V116 - normalized security findings (Phase 12, Application Security, slice 1).
 *
 * One row per security finding, keyed by the finding's `item.id`, written by the gateway's own projection
 * of the connectors' security items; the connectors are untouched. `severity` and `status` hold the
 * normalized values and `raw_severity` / `raw_status` the source's own words. `package` is a normalized
 * "ecosystem:name" and is NULL for a finding that is not about a package. `dedupe_key` is set for code,
 * misconfiguration and secret findings only. `security_finding_advisory` maps a finding to each of its
 * advisory ids (a CVE upper-cased, or the source's own id). The migration creates the table empty; the gateway's boot backfill (`finding-backfill.ts`) fills it from the items already indexed.
 */
export const SECURITY_FINDING_V116_SQL = `CREATE TABLE IF NOT EXISTS security_finding (
  item_id         TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  kind            TEXT NOT NULL,
  severity        TEXT NOT NULL,
  raw_severity    TEXT,
  status          TEXT NOT NULL,
  raw_status      TEXT,
  package         TEXT,
  package_version TEXT,
  fixed_version   TEXT,
  repo_urn        TEXT,
  project_ref     TEXT,
  file_path       TEXT,
  line            INTEGER,
  rule            TEXT,
  confidence      TEXT,
  exploit_signal  TEXT,
  dedupe_key      TEXT,
  first_seen      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  resolved_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_security_finding_repo ON security_finding(repo_urn, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_project ON security_finding(project_ref, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_package ON security_finding(package);
CREATE TABLE IF NOT EXISTS security_finding_advisory (
  item_id     TEXT NOT NULL,
  advisory_id TEXT NOT NULL,
  PRIMARY KEY (item_id, advisory_id)
);
CREATE INDEX IF NOT EXISTS idx_security_finding_advisory_id ON security_finding_advisory(advisory_id)`;

export const SECURITY_FINDING_V116_DESCRIPTION = "normalized security findings (Phase 12)";
