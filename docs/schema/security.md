# Schema: security

Part of the [Local Database Schema Reference](../schema-reference.md).

## V116 — normalized security findings (Phase 12 Wave 1, 2026-12-13)

Authoritative source: `packages/gateway/src/index/security-finding-v116-sql.ts` (`simpleStep(115, 116, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE TABLE IF NOT EXISTS security_finding (
  item_id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL,
  severity TEXT NOT NULL, raw_severity TEXT, status TEXT NOT NULL, raw_status TEXT,
  package TEXT, package_version TEXT, fixed_version TEXT, repo_urn TEXT, project_ref TEXT,
  file_path TEXT, line INTEGER, rule TEXT, confidence TEXT, exploit_signal TEXT, dedupe_key TEXT,
  first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_security_finding_repo ON security_finding(repo_urn, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_project ON security_finding(project_ref, status);
CREATE INDEX IF NOT EXISTS idx_security_finding_package ON security_finding(package);
CREATE TABLE IF NOT EXISTS security_finding_advisory (
  item_id TEXT NOT NULL, advisory_id TEXT NOT NULL, PRIMARY KEY (item_id, advisory_id)
);
CREATE INDEX IF NOT EXISTS idx_security_finding_advisory_id ON security_finding_advisory(advisory_id);
```

- **A derived projection.** One row per Snyk, Semgrep, SonarQube, Wiz, Trivy, GitGuardian or GitHub security alert item, keyed by the item's `id`, written only by `security/findings/finding-store.ts` from the item upsert and delete hook. The item index stays the source of truth.
- **Normalized next to raw.** `severity` and `status` hold the normalized values; `raw_severity` and `raw_status` keep the source's own words. `package` is `ecosystem:name`, NULL for a finding that is not about a package. `dedupe_key` is set for code, misconfiguration and secret findings only.
- **No foreign key.** A finding row is deleted by the store when its item is deleted (the item hook, `nimbus data delete`, connector removal).
- **Backfill at boot.** The migration creates the tables empty; `backfillSecurityFindings` fills them once (the `_meta` marker `security_findings_backfilled`), stamping each row with its item's own `synced_at`.

## V119 — the customer-data guard tables (Phase 12 Wave 5, slice 1, 2026-12-21)

Authoritative source: `packages/gateway/src/index/guard-v119-sql.ts` (`simpleStep(118, 119, …)` in `index/migrations/steps-v114-plus.ts`). The per-install fingerprint salt is a Vault item, `guard.fingerprint.salt` (`guard/guard-salt.ts`, `ensureGuardSalt`, resolved by `bootGuard` after the index is opened, so a newer index is refused first, and held as `PlatformServices.guardSalt`).

- `guard_fp(hash BLOB, kind TEXT CHECK (kind IN ('email','phone','name','text')), item_id TEXT, PRIMARY KEY (hash, kind, item_id)) WITHOUT ROWID` plus `guard_fp_item(item_id)`: salted fingerprints of customer data found in an item, never the value. Every email, phone and name; text runs only as their winnowed subset (window 4, `guard/winnow.ts`).
- `guard_common(hash BLOB PRIMARY KEY)`: fingerprints too common to mean anything.
- `guard_reveal(item_id TEXT PRIMARY KEY, expires_at INTEGER, revealed_at INTEGER)`: the owner's time-boxed reveal of one item. There is no `revealed_by`: the only approver is the local owner, and the `guard.reveal` audit row records the approval.
- `guard_allow(repo_key TEXT PRIMARY KEY, expires_at INTEGER)`: the owner's time-boxed allowance for one repository key.
- `guard_own_address(address TEXT PRIMARY KEY, source TEXT)`: the owner's own addresses.
- `guard_meta(key TEXT PRIMARY KEY, value TEXT)`: bookkeeping. Keys: `built_at`, `salt_id`, `algo_version` and the counts `count_marked`, `count_email`, `count_phone`, `count_name`, `count_text` (written by a completed rebuild); `stale` (a failed refresh); and, while a rebuild runs or after it stopped, `rebuild_in_progress`, `rebuild_cursor`, `rebuild_salt_id`, `rebuild_algo_version` and `rebuild_count_*`.

No table has a foreign key to `item`; the delete paths clean up. Slice 1 writes `guard_fp` and `guard_common` (the item write path, the rebuild, the own-address refresh; the item delete paths and `nimbus data delete` remove `guard_fp` rows), `guard_own_address` (Gmail sync) and `guard_meta` (the rebuild and a failed refresh); it reads `guard_own_address` and `guard_meta` (boot, `guard.status`) and counts unexpired `guard_reveal` rows for `guard.status`. Slice 2 writes and reads `guard_reveal` (`guard.reveal`, the masker) and reads `guard_fp` and `guard_common` (the masker, `guard/mask.ts`). Slice 3 reads them for the commit check too (`guard.checkStaged`), writes `guard_allow` only after the owner approves `guard.allow` (`guard.allowCommit`), and deletes it when a commit spends it or it is found expired (`guard.consumeAllow`); the set of match keys an allowance covers is kept in the gateway's memory, not in this table.

## V121 — honeytokens (Phase 12 Wave 4, 2026-12-23)

Authoritative source: `packages/gateway/src/index/honeytoken-v121-sql.ts` (`simpleStep(120, 121, …)` in `index/migrations/steps-v114-plus.ts`). Read and written only by `honeytoken/store.ts`. A decoy's value is never stored: `hash` is its BLAKE3 keyed with the Vault item `honeytoken.salt`, and `salt_check` tells whether the Vault still holds that salt. A removed decoy keeps its `honeytoken` row, so an old alert still says what was seen.

```sql
CREATE TABLE IF NOT EXISTS honeytoken (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('github','aws')),
  file       TEXT NOT NULL,
  planted_at INTEGER NOT NULL,
  removed_at INTEGER,
  salt_check BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS honeytoken_value (
  hash          BLOB PRIMARY KEY,
  honeytoken_id TEXT NOT NULL,
  part          TEXT NOT NULL CHECK (part IN ('github_token','aws_key_id','aws_secret'))
);
CREATE TABLE IF NOT EXISTS honeytoken_alert (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  honeytoken_id TEXT NOT NULL,
  place         TEXT NOT NULL,
  detail        TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  count         INTEGER NOT NULL DEFAULT 1,
  acked_at      INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS honeytoken_alert_open
  ON honeytoken_alert(honeytoken_id, place, detail) WHERE acked_at IS NULL;
```

## V122 — supply chain (Phase 12 Wave 4, 2026-12-23)

Authoritative source: `packages/gateway/src/index/supply-chain-v122-sql.ts` (`simpleStep(121, 122, …)` in `index/migrations/steps-v114-plus.ts`). Written only by `supplychain/store.ts` (D56). `steps_json` holds, per step, when it last worked and why it did not. The two `*_release_tag` columns name the release a step last succeeded for. `package_evidence` is shared by every repository that uses the version, and a row no repository names any more is deleted with the repository. These are not items: no search, no embedding, no federation.

```sql
CREATE TABLE IF NOT EXISTS supply_repo_state (
  repo                  TEXT PRIMARY KEY,
  last_attempt_at       INTEGER NOT NULL,
  latest_release_tag    TEXT,
  changes_release_tag   TEXT,
  artifacts_release_tag TEXT,
  sbom_report_id        TEXT,
  steps_json            TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS sbom_artifact (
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
);
CREATE TABLE IF NOT EXISTS sbom_component (
  id                INTEGER PRIMARY KEY,
  repo              TEXT NOT NULL,
  purl              TEXT,
  ecosystem         TEXT,
  name              TEXT NOT NULL,
  version           TEXT,
  license_concluded TEXT,
  license_declared  TEXT
);
CREATE INDEX IF NOT EXISTS sbom_component_repo ON sbom_component(repo);
CREATE INDEX IF NOT EXISTS sbom_component_purl ON sbom_component(purl);
CREATE TABLE IF NOT EXISTS sbom_change (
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
);
CREATE INDEX IF NOT EXISTS sbom_change_repo ON sbom_change(repo);
CREATE INDEX IF NOT EXISTS sbom_change_purl ON sbom_change(purl);
CREATE TABLE IF NOT EXISTS package_evidence (
  purl          TEXT PRIMARY KEY,
  state         TEXT NOT NULL CHECK (state IN ('attested','partial','unverified','none','not_covered')),
  reason        TEXT,
  repository    TEXT,
  files_asked   INTEGER NOT NULL DEFAULT 0,
  files_total   INTEGER NOT NULL DEFAULT 0,
  roots_version TEXT NOT NULL,
  checked_at    INTEGER NOT NULL
);
```

## V123 — access review (Phase 12 Wave 4, 2026-12-23)

Authoritative source: `packages/gateway/src/index/access-review-v123-sql.ts` (`simpleStep(122, 123, …)` in `index/migrations/steps-v114-plus.ts`). Written only by `access/store.ts` (D58). `hash_since` and `first_seen_at` are when Nimbus first saw that document and that attachment; they start again when `aws_id` changes, after more than 7 days without an inventory, and after an inventory with an untracked Region on. `untracked_regions` is a JSON list of the Regions the account has on and IAM records no use in. `noticed_at` (a policy) and `notice_at` (the account) say what the notification about unused permissions already covered (`packages/gateway/src/access/watch.ts`). `policy_key` is a managed policy's ARN, or the holder's ARN, `#` and the name of an inline policy. In `access_use` an empty `action` is the service as a whole, and a null `last_used_at` means IAM listed it and recorded no use.

```sql
CREATE TABLE IF NOT EXISTS access_run (
  account           TEXT PRIMARY KEY,
  last_attempt_at   INTEGER NOT NULL,
  inventory_at      INTEGER,
  inventory_gap     TEXT,
  reports_gap       TEXT,
  held_back         INTEGER NOT NULL DEFAULT 0,
  untracked_regions TEXT NOT NULL DEFAULT '[]',
  notice_at         INTEGER
);
CREATE TABLE IF NOT EXISTS access_principal (
  account       TEXT NOT NULL,
  arn           TEXT NOT NULL,
  aws_id        TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('user','role','group')),
  name          TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, arn)
);
CREATE TABLE IF NOT EXISTS access_policy (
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
);
CREATE TABLE IF NOT EXISTS access_attachment (
  account       TEXT NOT NULL,
  policy_key    TEXT NOT NULL,
  principal     TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, policy_key, principal)
);
CREATE TABLE IF NOT EXISTS access_entry (
  account       TEXT NOT NULL,
  policy_key    TEXT NOT NULL,
  statement     INTEGER NOT NULL,
  entry         TEXT NOT NULL,
  not_resource  INTEGER NOT NULL DEFAULT 0 CHECK (not_resource IN (0, 1)),
  has_condition INTEGER NOT NULL DEFAULT 0 CHECK (has_condition IN (0, 1)),
  PRIMARY KEY (account, policy_key, statement, entry)
);
CREATE TABLE IF NOT EXISTS access_subject (
  account         TEXT NOT NULL,
  arn             TEXT NOT NULL,
  last_attempt_at INTEGER,
  report_at       INTEGER,
  gap             TEXT,
  PRIMARY KEY (account, arn)
);
CREATE TABLE IF NOT EXISTS access_use (
  account      TEXT NOT NULL,
  subject      TEXT NOT NULL,
  service      TEXT NOT NULL,
  action       TEXT NOT NULL DEFAULT '',
  last_used_at INTEGER,
  PRIMARY KEY (account, subject, service, action)
);
```

## V124 — identity events (Phase 12 Wave 3, 2026-12-23)

Authoritative source: `packages/gateway/src/index/identity-event-v124-sql.ts` (`simpleStep(123, 124, …)` in `index/migrations/steps-v114-plus.ts`). One row for each event the Okta sync keeps. Written and erased only by `identity-events/store.ts` (I73, D59); rows go 90 days after `published`. `target_ids` and `target_types` are JSON arrays of the same length, at most 20 long. A null `is_proxy` means Okta did not say.

```sql
CREATE TABLE IF NOT EXISTS identity_event (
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
);
CREATE INDEX IF NOT EXISTS identity_event_published ON identity_event(published);
```
