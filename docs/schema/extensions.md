# Schema: extensions

Part of the [Local Database Schema Reference](../schema-reference.md).

## `extension`

```sql
-- Installed extensions (main columns; V66 onward add more)
CREATE TABLE extension (
    id              TEXT PRIMARY KEY,   -- "com.example.notion"
    version         TEXT NOT NULL,
    install_path    TEXT NOT NULL,
    manifest_hash   TEXT NOT NULL,      -- SHA-256 of nimbus.extension.json
    entry_hash      TEXT NOT NULL,
    installed_at    INTEGER NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    last_verified_at INTEGER NOT NULL,
    tree_digest     TEXT,               -- V66
    source_registry TEXT                -- set for a registry install
);

-- V66 -- extension tree digest (2026-10-11). Additive column on the V10 `extension` table.
-- Authoritative source: packages/gateway/src/index/extension-tree-digest-v66-sql.ts
-- SHA-256 over every file under `install_path` (packages/gateway/src/extensions/tree-digest.ts),
-- computed at install and after an owner-approved auto-update or downgrade swap. NULL for rows
-- that predate V66, and cleared to NULL by any version change that did not recompute it (crash
-- recovery included); `nimbus extension rehash <id>` adopts the bytes on disk, behind the same
-- owner approval as an install. The extension runtime verifies it before
-- every spawn.
ALTER TABLE extension ADD COLUMN tree_digest TEXT;

-- V105 -- installed copies carry their offline-verified build provenance (2026-11-18; offline
-- provenance re-verification, slice 2; I51 bound 6). `provenance_json`: what a registry install showed
-- ({ v: 1, version, registry, packageSha256, provenance, recheck?, checkedAt }); read only for the
-- installed version it names, so an update's new code is never described by the old record.
-- `provenance_bundle`: the Sigstore bundle (canonical JSON, at most 64 KiB), stored only when it was
-- fetched and matched the signed index, for `nimbus extension verify-provenance`. Both NULL for a
-- local install and every row from before V105. Written only by
-- `extensions/registry/installed-provenance.ts` (a source pin).
ALTER TABLE extension ADD COLUMN provenance_json TEXT;
ALTER TABLE extension ADD COLUMN provenance_bundle TEXT;
```

## `extension_dependency`

```sql
-- Extension dependency graph (Phase 5 T2 PR 4 — V31 migration)
-- One row per (extension, dependency) edge from the manifest `dependsOn` field.
-- The reverse index powers the `nimbus extension remove` reverse-dep guard and
-- `extension.info --deps`. Solved by the backtracking DFS in dependency-graph.ts.
CREATE TABLE extension_dependency (
    extension_id  TEXT    NOT NULL,
    depends_on_id TEXT    NOT NULL,
    range         TEXT    NOT NULL,        -- semver range constraint
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (extension_id, depends_on_id)
);
CREATE INDEX idx_extension_dependency_reverse
    ON extension_dependency(depends_on_id);
```

## `extension_run_grant`

```sql
-- V70 -- extension run grants (2026-10-16; extension runtime PR 2 of 4). One row per extension:
-- what the local owner approved it to RUN with, bound to bytes and resolved grants, never to a name.
-- Authoritative source: packages/gateway/src/index/extension-run-grant-v70-sql.ts
--   extension_id      PK, REFERENCES extension(id) ON DELETE CASCADE
--   service_id        the `ext_<slug>` id the extension would run under; UNIQUE; computed once at
--                     first approval and kept on re-approval, never recomputed
--   version           the extension version that was approved
--   tree_digest       the V66 tree digest that was approved
--   permissions_json  the RESOLVED (canonical-path) network/read/write grants shown to the owner
--   model_access      0 or 1; 1 when approved with `nimbus extension approve <id> --model`
--   approved_at       epoch ms
-- `deleteExtensionById` deletes the grant explicitly rather than relying on the ON DELETE CASCADE,
-- which fires only on a connection with foreign keys enabled (LocalIndex enables them; another
-- connection may not). Only extensions/run-grant-store.ts and the DDL file name the table (static
-- D33(b)). The row records an approval; PR 3 (2026-10-17) spawns an approved extension on first use, re-verifying this row before every spawn.
CREATE TABLE IF NOT EXISTS extension_run_grant (
    extension_id     TEXT PRIMARY KEY REFERENCES extension(id) ON DELETE CASCADE,
    service_id       TEXT NOT NULL UNIQUE,
    version          TEXT NOT NULL,
    tree_digest      TEXT NOT NULL,
    permissions_json TEXT NOT NULL,
    model_access     INTEGER NOT NULL DEFAULT 0 CHECK(model_access IN (0, 1)),
    approved_at      INTEGER NOT NULL
);

-- V72 -- extension run-grant credentials (2026-10-19; Readwise unbundling, gateway PR 2). One canonical,
-- key-sorted JSON object per grant: credential name -> { env, vaultKey }, resolved at approval (a
-- continuity binding's legacy Vault key, else `ext.<serviceId>.<name>`). Names and Vault keys only --
-- never a value. A pre-V72 grant reads '{}', the same as an extension declaring no credentials.
-- Authoritative source: packages/gateway/src/index/extension-run-grant-credentials-v72-sql.ts
ALTER TABLE extension_run_grant ADD COLUMN credentials_json TEXT NOT NULL DEFAULT '{}';
```

## `extension_registry`

```sql
-- V71 -- extension registries (2026-10-18; registry client PR 3). One row per registry the owner added,
-- pinning its root key and the newest index accepted from it. The three `extension.source_*` columns
-- record where an installed extension came from; NULL for a local-path install. Removing a registry
-- deletes only its row -- installed extensions keep their source columns (provenance, not a link).
-- Authoritative source: packages/gateway/src/index/extension-registry-v71-sql.ts
--   name               PK, owner-chosen
--   url                UNIQUE
--   root_key           the pinned root public key
--   root_fingerprint   shown to the owner at add time
--   last_sequence      newest accepted index sequence (rollback anchor)
--   last_generated_at  that index's generated_at
--   added_at           epoch ms
--   last_fetched_at    epoch ms, NULL until the first fetch
CREATE TABLE IF NOT EXISTS extension_registry (
    name              TEXT PRIMARY KEY,
    url               TEXT NOT NULL UNIQUE,
    root_key          TEXT NOT NULL,
    root_fingerprint  TEXT NOT NULL,
    last_sequence     INTEGER NOT NULL,
    last_generated_at TEXT NOT NULL,
    added_at          INTEGER NOT NULL,
    last_fetched_at   INTEGER
);
-- ALTER TABLE extension ADD COLUMN source_registry TEXT, source_root_fingerprint TEXT,
--   source_channel TEXT CHECK(source_channel IN ('stable','beta'))
```

## `connector_migration`, `builtin_registry_state`

```sql
-- V73 -- connector migration, built-in registry state, dropped sync items (2026-10-20; Readwise
-- unbundling, gateway PR 5). Three additive changes in one step. `connector_migration` is one row per
-- bundled connector being moved to a registry-installed extension (UNIQUE on legacy_service_id, so a
-- legacy connector is migrated at most once). `builtin_registry_state` is I44's anti-rollback floor for
-- the BUILT-IN official registry, keyed by its reserved name `nimbus-official` and bound to the root
-- key it was recorded under (a re-pinned root starts a fresh floor, as an owner row does); that
-- registry is not a row of `extension_registry`, so `registry list` stays the owner's list, and only
-- `extensions/registry/builtin-registry.ts` writes the table. `sync_telemetry.items_dropped` counts
-- extension sync items a run refused (NOT NULL DEFAULT 0, so existing rows and inserts are unchanged).
-- Authoritative source: packages/gateway/src/index/connector-migration-v73-sql.ts
CREATE TABLE connector_migration (
    id                TEXT PRIMARY KEY,
    legacy_service_id TEXT NOT NULL,
    extension_id      TEXT NOT NULL,
    version           TEXT,
    tree_digest       TEXT,
    stage_path        TEXT,
    state             TEXT NOT NULL CHECK (state IN ('awaiting_approval','approved','declined','failed')),
    error             TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_connector_migration_legacy_service ON connector_migration (legacy_service_id);
CREATE TABLE builtin_registry_state (
    name              TEXT PRIMARY KEY,
    root_key          TEXT NOT NULL,
    last_sequence     INTEGER NOT NULL,
    last_generated_at TEXT,
    last_fetched_at   INTEGER
);
ALTER TABLE sync_telemetry ADD COLUMN items_dropped INTEGER NOT NULL DEFAULT 0;
```

## `trust_feed_state`, `trust_statement`

```sql
-- V76 -- the marketplace trust layer (2026-10-26; Phase 9.5 project 3, PR 1).
-- `trust_feed_state`: the Nimbus trust feed's floor (pinned root, highest sequence, and the SHA-256 of
-- the document accepted at it, so different content at that sequence is refused). `trust_statement`:
-- one row per accepted statement, keyed by the SHA-256 of its signed bytes; blocks are a monotonic
-- union. A registry-signed statement, and only one, carries that registry's name and root fingerprint
-- as its scope. `last_index_sha256` lets the registry floors refuse an index re-served at an accepted
-- sequence with different content (NULL until the next accepted fetch adopts one).
-- `publisher_key_fingerprint` names the key that verified an installed copy (NULL until backfilled).
-- `trust_ack_json` lists the statement ids an owner acknowledged when re-approving a blocked extension.
-- Authoritative source: packages/gateway/src/index/trust-layer-v76-sql.ts
CREATE TABLE trust_feed_state (
    name                 TEXT PRIMARY KEY,
    root_key             TEXT NOT NULL,
    last_sequence        INTEGER NOT NULL,
    last_document_sha256 TEXT NOT NULL,
    last_generated_at    TEXT NOT NULL,
    last_fetched_at      INTEGER,
    last_attempted_at    INTEGER
);
CREATE TABLE trust_statement (
    statement_id           TEXT PRIMARY KEY,
    kind                   TEXT NOT NULL
        CHECK (kind IN ('key.revoke','extension.takedown','key.rotate','publisher.verified')),
    statement_json         TEXT NOT NULL,
    signer_fingerprint     TEXT NOT NULL,
    signer_role            TEXT NOT NULL CHECK (signer_role IN ('publisher','nimbus','registry')),
    scope_registry         TEXT,
    scope_root_fingerprint TEXT,
    source                 TEXT NOT NULL,          -- 'snapshot' | 'feed' | 'registry:<name>'
    publisher_id           TEXT NOT NULL,
    key_fingerprint        TEXT,                   -- key.revoke subject; key.rotate fromKey
    to_key_fingerprint     TEXT,                   -- key.rotate only
    extension_id           TEXT,                   -- extension.takedown only
    first_seen_at          INTEGER NOT NULL,
    CHECK ((signer_role = 'registry' AND scope_registry IS NOT NULL AND scope_root_fingerprint IS NOT NULL)
        OR (signer_role IN ('publisher','nimbus') AND scope_registry IS NULL AND scope_root_fingerprint IS NULL))
);
CREATE INDEX idx_trust_statement_publisher ON trust_statement(publisher_id, kind);
CREATE INDEX idx_trust_statement_extension ON trust_statement(extension_id) WHERE extension_id IS NOT NULL;
CREATE INDEX idx_trust_statement_source ON trust_statement(source);
ALTER TABLE extension_registry ADD COLUMN last_index_sha256 TEXT;
ALTER TABLE builtin_registry_state ADD COLUMN last_index_sha256 TEXT;
ALTER TABLE extension ADD COLUMN publisher_key_fingerprint TEXT;
ALTER TABLE extension_run_grant ADD COLUMN trust_ack_json TEXT NOT NULL DEFAULT '[]';
```

## `trust_statement_source`

```sql
-- V77 -- every source a trust statement arrived from (2026-10-27; trust layer PR 3b).
-- `trust_statement` keeps one row per statement with its first source; this table holds one row per
-- (statement, source). A publisher-signed statement counts only for extensions installed from a
-- registry whose index carried it, or everywhere once the feed or snapshot did (`trust-blocks.ts`
-- `publisherStatementInScope`), so a hostile third-party registry cannot block or rotate a publisher's
-- extensions installed from elsewhere. Backfilled from each existing statement's first source
-- (current `publisher.verified` rows excluded: verification is replaced, not accumulated).
-- Named only by the trust store and this DDL (static rule D37).
-- Authoritative source: packages/gateway/src/index/trust-statement-source-v77-sql.ts
CREATE TABLE trust_statement_source (
    statement_id  TEXT NOT NULL,
    source        TEXT NOT NULL
        CHECK (source IN ('feed', 'snapshot') OR source LIKE 'registry:_%'),
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (statement_id, source)
);
CREATE INDEX idx_trust_statement_source_source ON trust_statement_source(source);
```

## `registry_liveness_state`

```sql
-- V80 -- the floor for each registry's liveness.json (2026-11-02; quality layer PR 5a-1).
-- One row per registry name: the liveness key the verified index named when the file was accepted,
-- the highest sequence accepted and the digest of the document accepted at it. A lower sequence, or
-- different content at an equal one, is refused and reads as "no checks available"; it blocks
-- nothing else. A different key replaces the row; `registry remove` deletes it. No backfill.
-- Authoritative source: packages/gateway/src/index/registry-liveness-v80-sql.ts
CREATE TABLE registry_liveness_state (
    registry             TEXT PRIMARY KEY,
    liveness_key         TEXT NOT NULL,
    last_sequence        INTEGER NOT NULL,
    last_document_sha256 TEXT NOT NULL,
    last_generated_at    TEXT NOT NULL,
    last_fetched_at      INTEGER NOT NULL
);
```

## `extension_network_observation`, `extension_observation_coverage`, `extension_observation_applied`

```sql
-- V81 -- locally observed extension network evidence (2026-11-03; quality layer PR 6b-1).
-- Nothing here is read to make an enforcement decision; nothing leaves the machine. All three cascade with `extension`.
CREATE TABLE extension_network_observation (
  extension_id TEXT NOT NULL REFERENCES extension(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  destination TEXT NOT NULL,
  port INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('used','refused','unmatched')),
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (extension_id, version, destination, port, outcome)
);
CREATE TABLE extension_observation_coverage (
  extension_id TEXT NOT NULL REFERENCES extension(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  os TEXT NOT NULL CHECK (os IN ('linux','darwin','win32')),
  runs INTEGER NOT NULL,
  observed_ms INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  dropped INTEGER NOT NULL,
  network_observed INTEGER NOT NULL CHECK (network_observed IN (0,1)),
  -- 1 once a run's observation stopped at its one-day bound (1440 window files); sticky.
  stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0,1)),
  PRIMARY KEY (extension_id, version)
);
CREATE TABLE extension_observation_applied (
  run_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  extension_id TEXT NOT NULL REFERENCES extension(id) ON DELETE CASCADE,
  applied_at INTEGER NOT NULL,
  PRIMARY KEY (run_key, seq)
);
```

## `extension_observation_notice`

```sql
-- V82 -- the rate state of the observation warning (2026-11-03; quality layer PR 6b-3).
-- At most one notification per extension and version per 24 hours. Cascades with `extension`.
CREATE TABLE extension_observation_notice (
  extension_id TEXT NOT NULL REFERENCES extension(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  last_notified_at INTEGER NOT NULL,
  PRIMARY KEY (extension_id, version)
);
```
