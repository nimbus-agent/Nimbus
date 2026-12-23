/**
 * V122 - the supply-chain tables (Phase 12 Wave 4, invariant I70), written only by `supplychain/store.ts`.
 *
 * `supply_repo_state` is one listed repository: what each step last did (`steps_json`), and the release each
 * release-bound step last SUCCEEDED for, so an old release's rows are never shown for a new one.
 * `sbom_artifact` is a file of the latest release. Its CHECK holds the rule of the phase: a file is signed only
 * when its attestation verified AND that attestation is in the public log.
 * `package_evidence` is what npm or PyPI said about one version, shared by every repository that uses it.
 */
export const SUPPLY_CHAIN_V122_DESCRIPTION =
  "supply chain: dependency changes, release files and package evidence";

export const SUPPLY_CHAIN_V122_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS supply_repo_state (
  repo                  TEXT PRIMARY KEY,
  last_attempt_at       INTEGER NOT NULL,
  latest_release_tag    TEXT,
  changes_release_tag   TEXT,
  artifacts_release_tag TEXT,
  sbom_report_id        TEXT,
  steps_json            TEXT NOT NULL DEFAULT '{}'
)`,
  `CREATE TABLE IF NOT EXISTS sbom_artifact (
  repo        TEXT NOT NULL,
  release_tag TEXT NOT NULL,
  name        TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  is_signed   INTEGER NOT NULL DEFAULT 0 CHECK (is_signed IN (0, 1)),
  state       TEXT NOT NULL CHECK (state IN ('verified','unverified','none')),
  reason      TEXT,
  instance    TEXT CHECK (instance IN ('public-good','github')),
  logged      INTEGER NOT NULL DEFAULT 0 CHECK (logged IN (0, 1)),
  commit_sha  TEXT,
  workflow    TEXT,
  level       TEXT,
  checked_at  INTEGER NOT NULL,
  PRIMARY KEY (repo, name),
  CHECK (is_signed = 0 OR (state = 'verified' AND logged = 1))
)`,
  `CREATE TABLE IF NOT EXISTS sbom_component (
  id                INTEGER PRIMARY KEY,
  repo              TEXT NOT NULL,
  purl              TEXT,
  ecosystem         TEXT,
  name              TEXT NOT NULL,
  version           TEXT,
  license_concluded TEXT,
  license_declared  TEXT
)`,
  `CREATE INDEX IF NOT EXISTS sbom_component_repo ON sbom_component(repo)`,
  `CREATE INDEX IF NOT EXISTS sbom_component_purl ON sbom_component(purl)`,
  `CREATE TABLE IF NOT EXISTS sbom_change (
  id                INTEGER PRIMARY KEY,
  repo              TEXT NOT NULL,
  release_tag       TEXT NOT NULL,
  change            TEXT NOT NULL CHECK (change IN ('added','removed')),
  manifest          TEXT NOT NULL,
  ecosystem         TEXT NOT NULL,
  purl              TEXT,
  name              TEXT NOT NULL,
  version           TEXT,
  license           TEXT,
  source_repository TEXT,
  scope             TEXT NOT NULL CHECK (scope IN ('runtime','development','unknown')),
  advisories_json   TEXT NOT NULL DEFAULT '[]'
)`,
  `CREATE INDEX IF NOT EXISTS sbom_change_repo ON sbom_change(repo)`,
  `CREATE INDEX IF NOT EXISTS sbom_change_purl ON sbom_change(purl)`,
  `CREATE TABLE IF NOT EXISTS package_evidence (
  purl          TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN ('attested','partial','unverified','none','not_covered')),
  reason        TEXT,
  repository    TEXT,
  files_asked   INTEGER NOT NULL DEFAULT 0,
  files_total   INTEGER NOT NULL DEFAULT 0,
  roots_version TEXT NOT NULL,
  checked_at    INTEGER NOT NULL
)`,
];
