# Schema: items and search

Part of the [Local Database Schema Reference](../schema-reference.md).

## `item`

```sql
-- Core metadata index — the unified V3 `item` table.
-- Authoritative source: packages/gateway/src/index/unified-item-v3-sql.ts
--
-- The `type` column stores the connector's raw value VERBATIM. The vocabulary
-- lives in @nimbus-dev/sdk (`KnownItemType`) and is an OPEN enum
-- (`KnownItemType | (string & {})`), so a new connector can emit a new type
-- without a schema or SDK change. Never coerce an unrecognised type into a
-- recognised one — doing exactly that silently relabelled 55% of a live index
-- as "file" until #780 removed the coercion.
CREATE TABLE item (
    id            TEXT PRIMARY KEY,   -- "<service>:<external_id>"
    service       TEXT NOT NULL,      -- "google_drive" | "gmail" | "github" | "jenkins" | ...
    type          TEXT NOT NULL,      -- open enum; see above
    external_id   TEXT NOT NULL,      -- native id, NOT unique across services
    title         TEXT NOT NULL,
    body          TEXT,               -- V48: up to 16 KiB for PROSE_HEAVY_TYPES, else 512 (index/body-caps.ts)
    body_preview  TEXT,               -- V48: derived 512-char prefix of `body`, never written independently
    body_complete INTEGER NOT NULL DEFAULT 0,  -- V48: 1 only when a connector declared a full `body` that fit under its type's cap
    url           TEXT,
    canonical_url TEXT,
    modified_at   INTEGER NOT NULL,   -- Unix ms
    author_id     TEXT,               -- references person(id)
    metadata      TEXT,               -- JSON blob: service-specific fields
    synced_at     INTEGER NOT NULL,
    pinned        INTEGER NOT NULL DEFAULT 0,
    UNIQUE(service, external_id)
);

CREATE INDEX idx_item_service ON item(service);
CREATE INDEX idx_item_type ON item(type);
CREATE INDEX idx_item_modified_at ON item(modified_at);
```

## `item_fts`

```sql
-- Full-text search (FTS5) — kept in sync by AFTER INSERT/DELETE/UPDATE triggers
-- on `item` (item_fts_insert / item_fts_delete / item_fts_update).
-- V48 repointed the indexed body column from `body_preview` (512-char cap) to
-- `body` (up to 16 KiB for PROSE_HEAVY_TYPES) — see body-store-v48-sql.ts. The
-- migration seeds `body = body_preview` before rebuilding so no existing row's
-- keyword coverage regresses.
CREATE VIRTUAL TABLE item_fts USING fts5(
    title, body,
    content='item', content_rowid='rowid'
);
```

## `vec_items_384`, `vec_items_1536`

```sql
-- Vector search (sqlite-vec)
-- Dimension-qualified to support multi-model coexistence side by side.
-- Phase 3: vec_items_384 (float[384], all-MiniLM-L6-v2).
CREATE VIRTUAL TABLE vec_items_384 USING vec0(
    embedding FLOAT[384]
);
-- Phase 5 T6 PR 3 (V30): vec_items_1536 (float[1536], text-embedding-3-small).
-- Per-(service, type) routing in embedding/routing.ts:PROSE_HEAVY_TYPES
-- dispatches prose-heavy items to OpenAI in hybrid mode; everything else
-- stays on the 384-dim local table. Dim-aware delete triggers
-- (embedding_chunk_ad_delete_vec384 / _vec1536) fan deletes to the matching
-- vec table only.
CREATE VIRTUAL TABLE vec_items_1536 USING vec0(
    embedding FLOAT[1536]
);
-- embedding_chunk table (metadata per chunk) references vec_items_*.rowid
-- and tracks model + dims to support multi-model coexistence.
```

## `api_endpoint`

```sql
-- OpenAPI / AsyncAPI endpoint shadow (Phase 5 Wave A PR 1) — V25 migration.
-- One row per indexed endpoint, keyed by `item.id`. The `item.service`
-- column is always "openapi" for these rows; `service_name` here is the
-- inferred service that owns the endpoint (from the spec's enclosing
-- directory, info.title slug, or sha8 fallback).
CREATE TABLE api_endpoint (
    id            TEXT PRIMARY KEY,
    service_name  TEXT NOT NULL,
    path          TEXT NOT NULL,
    method        TEXT NOT NULL,        -- "GET"/"POST"/... or "PUBLISH"/"SUBSCRIBE" for AsyncAPI
    operation_id  TEXT,
    tags_json     TEXT NOT NULL DEFAULT '[]',
    deprecated    INTEGER NOT NULL DEFAULT 0,
    spec_file     TEXT NOT NULL,        -- absolute path
    spec_version  TEXT NOT NULL,        -- "openapi-3.1.0" / "swagger-2.0" / "asyncapi-2.6.0"
    last_modified INTEGER NOT NULL,
    created_at    INTEGER NOT NULL,
    CHECK (deprecated IN (0, 1))
);
CREATE INDEX idx_api_endpoint_service_path_method
    ON api_endpoint(service_name, path, method);
CREATE INDEX idx_api_endpoint_spec_file
    ON api_endpoint(spec_file);
```

## `obsidian_notes`

```sql
-- Obsidian vault note shadow (Phase 5 Wave A PR 2) — V26 migration.
-- One row per indexed Markdown note, keyed by `item.id`. Body content
-- lives in the standard `item` / `item_fts` tables (via upsertIndexedItem);
-- this shadow table holds structured metadata only.
--
-- Caveat: `vault_id = sha256(absoluteVaultRootPath).slice(0, 12)`. Moving
-- a vault re-issues every note id at the new path (delete-then-upsert).
-- Any user-attached metadata (manual pins, manual graph edges in the UI)
-- is orphaned. A future `nimbus connector obsidian remap-vault` migration
-- command may bridge old and new IDs; out of scope for PR 2.
CREATE TABLE obsidian_notes (
    id                TEXT PRIMARY KEY,
    vault_id          TEXT NOT NULL,
    vault_name        TEXT NOT NULL,
    path              TEXT NOT NULL,        -- relative to vault root, forward-slashed
    title             TEXT NOT NULL,
    frontmatter_json  TEXT NOT NULL DEFAULT '{}',
    tags_json         TEXT NOT NULL DEFAULT '[]',
    wikilinks_json    TEXT NOT NULL DEFAULT '[]',
    daily_note_date   TEXT,                 -- ISO date or NULL
    last_modified     INTEGER NOT NULL,
    created_at        INTEGER NOT NULL
);
CREATE INDEX idx_obsidian_notes_vault_path
    ON obsidian_notes(vault_id, path);
CREATE INDEX idx_obsidian_notes_daily_note_date
    ON obsidian_notes(daily_note_date)
    WHERE daily_note_date IS NOT NULL;
```

## `pr_changed_file`

```sql
-- PR changed-file paths plus their fetch-coverage record (S1 "Local Brain") — V55.
-- Keyed on `item.id` (already `itemPrimaryKey(service, externalId)`) rather than on
-- `(service, pr_external_id)`: the pair is redundant, and the cascade gives pruning for free.
-- ONE ROW PER TOUCHED PATH: a rename writes TWO rows (old path and new), a deletion writes ONE, so
-- a single index on `path` answers "did this PR touch X" with no special cases. `status` is
-- descriptive only — nothing correctness-bearing branches on it; membership in this table is what
-- decides a predicate. `counterpart_path` records a rename's other half for display only.
-- `local_file_id` ships UNPOPULATED in this delivery: the column, its foreign key, and its
-- `ON DELETE SET NULL` behaviour all exist, but nothing writes it yet — the spec assigns that to
-- the ownership pass, deliberately deferred because nothing in this delivery reads it (a negation
-- query matches on `path` alone). A NULL here means "not yet linked," never "no local file exists."
CREATE TABLE IF NOT EXISTS pr_changed_file (
    item_id          TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
    repo_full        TEXT NOT NULL,
    path             TEXT NOT NULL,
    status           TEXT NOT NULL,   -- descriptive only: 'added' | 'removed' | 'renamed' | 'modified'
    counterpart_path TEXT,            -- rename's other-half path, display only
    local_file_id    TEXT REFERENCES graph_entity(id) ON DELETE SET NULL,  -- UNPOPULATED — see above
    PRIMARY KEY (item_id, path)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_pr_changed_file_path ON pr_changed_file(path);
CREATE INDEX IF NOT EXISTS idx_pr_changed_file_local ON pr_changed_file(local_file_id);
```

## `pr_files_state`

```sql
-- The coverage record. Its cascade matters in the opposite direction from storage hygiene: a
-- coverage row outliving its PR would claim "we know this PR's files" after the file rows were
-- cascaded away — asserting verification the index no longer holds. `truncated` is the second of
-- the two independent fail-closed mechanisms `selectPrsNotTouching` relies on (the first is the
-- `JOIN` to this table itself) — see `prfiles/pr-changed-file-store.ts`.
CREATE TABLE IF NOT EXISTS pr_files_state (
    item_id        TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
    fetched_at_ms  INTEGER NOT NULL,
    api_file_count INTEGER NOT NULL,
    stored_count   INTEGER NOT NULL,
    truncated      INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
```

## Lineage relation types in `graph_relation_type`

```sql
-- Data-warehouse / BI lineage relation types (Phase 6 Slice 7) — V40.
-- Not a new table: seeds three directed edge types into graph_relation_type (the V12 vocab table),
-- which graph_relation.type is FK-constrained to. These back the cross-warehouse lineage graph
-- (`upstream_refs` aligns with the path vocabulary agents/impact.ts already uses).
INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES
    ('upstream_refs', 1),
    ('derived_from', 1),
    ('monitors', 1);
```

## `query_latency_log`

```sql
-- Query latency log (Phase 3.5) — batch-written from in-memory ring buffer
CREATE TABLE query_latency_log (
    id          INTEGER PRIMARY KEY,
    latency_ms  REAL NOT NULL,
    query_type  TEXT NOT NULL,   -- 'fts' | 'vector' | 'hybrid' | 'sql'
    recorded_at INTEGER NOT NULL
);
```

## `slow_query_log`

```sql
-- Slow query log (Phase 3.5) — queries of 500 ms or more (fixed, not a config key)
CREATE TABLE slow_query_log (
    id          INTEGER PRIMARY KEY,
    query_text  TEXT,
    latency_ms  REAL NOT NULL,
    query_type  TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
);
```

## V94 — item history (Phase 10 IC1, 2026-11-12)

Authoritative source: `packages/gateway/src/index/item-history-v94-sql.ts`. Written only by `index/item-history.ts` (static D46(b)), inside `upsertIndexedItem` and `deleteItemByPrimaryKey`; deleted by `deleteItemHistoryForService` (an owner erasure) and by the daily batched prune. No foreign key and no trigger, by design: deleting an item must not erase the history that says it existed. No backfill: nothing earlier is recoverable. `observed_at_ms` is the sync's clock (`syncedAt`), not the provider's; `source_at_ms` is the provider's own time for the change when the item already carries one (a PR's `merged_at`). The third index serves the prune, which has no leading equality.

```sql
CREATE TABLE IF NOT EXISTS item_history (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  service TEXT NOT NULL,
  type TEXT NOT NULL,
  key TEXT NOT NULL,             -- a tracked metadata key, or the pseudo-keys __created / __deleted
  old_value TEXT,                -- normalised, capped at 256 code points
  new_value TEXT,
  observed_at_ms INTEGER NOT NULL,
  source_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS item_history_item ON item_history (item_id, observed_at_ms);
CREATE INDEX IF NOT EXISTS item_history_type ON item_history (service, type, observed_at_ms);
CREATE INDEX IF NOT EXISTS item_history_observed ON item_history (observed_at_ms);
```

## V108 — warehouse schema history (Phase 10, the Data Incident Brief's schema diff, 2026-11-25)

Authoritative source: `packages/gateway/src/index/schema-history-v108-sql.ts`. Written only by `index/schema-history.ts` (static D24 rule `schema-history-confined`), inside `upsertIndexedItem`'s transaction for a Snowflake `data_model` or a BigQuery `table`; read by `index/schema-diff.ts`; deleted by `connector remove` and `nimbus data delete` and pruned by `[index] schema_history_retention_days` (the newest row of each table is kept). No foreign key, no trigger, no backfill; re-runnable. Chains after V107.

```sql
CREATE TABLE IF NOT EXISTS schema_history (
  id INTEGER PRIMARY KEY,
  service TEXT NOT NULL,
  data_model_key TEXT NOT NULL CHECK (length(data_model_key) BETWEEN 1 AND 512),
  observed_at_ms INTEGER NOT NULL,   -- the sync's own time
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  column_count INTEGER CHECK (column_count IS NULL OR column_count >= 0),
  columns_json TEXT CHECK (columns_json IS NULL OR length(columns_json) <= 1048576),  -- [{name,type,nullable}] sorted by name; NULL when incomplete
  CHECK ((complete = 1 AND columns_json IS NOT NULL AND column_count IS NOT NULL) OR (complete = 0 AND columns_json IS NULL))
);
CREATE INDEX IF NOT EXISTS schema_history_table ON schema_history (service, data_model_key, id);
CREATE INDEX IF NOT EXISTS schema_history_key_time ON schema_history (data_model_key, observed_at_ms);
CREATE INDEX IF NOT EXISTS schema_history_observed ON schema_history (observed_at_ms);
```

A row is written only when the observation CHANGES what the table's latest row says (a first observation is a baseline; an unchanged set and a repeated incomplete one write nothing). A diff is computed at read time between two adjacent COMPLETE rows.

## V111 — repository files (Phase 8 S1b, 2026-11-30)

Authoritative source: `packages/gateway/src/index/repo-file-v111-sql.ts` (`simpleStep(110, 111, …)` in `index/migrations/step-table.ts`).

```sql
CREATE TABLE IF NOT EXISTS repo_file (
  repo_urn TEXT NOT NULL,          -- <provider>:<providerId>, the ServiceConfig.repos form
  path TEXT NOT NULL,              -- one of the allowlisted CODEOWNERS / catalog-info.yaml paths
  status TEXT NOT NULL CHECK (status IN ('found', 'missing', 'over_cap', 'error')),
  content TEXT,                    -- only for 'found' (the store refuses it otherwise)
  size_bytes INTEGER,
  detail TEXT,                     -- why, for 'error' (a fixed string, never a request message)
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (repo_urn, path)
) WITHOUT ROWID;
```

One row per (repository, allowlisted path) the GitHub and GitLab syncs fetched from the default branch of a repository a declared service binds. A repository with no row was never fetched. Not the `item` table: never embedded or full-text indexed. Written only by `servicecatalog/repo-file-store.ts` (static rule `repo-file-confined`).

## V112 — item ref lookup indexes (Phase 8.5, 2026-12-03)

Authoritative source: `packages/gateway/src/index/resolve-ref-v112-sql.ts` (`simpleStep(111, 112, …)` in `index/migrations/step-table.ts`).

```sql
CREATE INDEX IF NOT EXISTS idx_item_ref_branch ON item (
  type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.branch'), service
) WHERE json_valid(metadata);

CREATE INDEX IF NOT EXISTS idx_item_ref_number ON item (
  service, type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.number')
) WHERE json_valid(metadata)
  AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.number') END = 'integer';
```

Make `items.resolve` by repository and branch, or by repository and number, an index probe rather than a table scan. The `CASE` guard on the number index exists because `metadata` is free-form and can be malformed, `json_type` throws on malformed JSON, and SQLite does not promise `AND` short-circuit order. The resolver's queries repeat both predicates byte for byte, or SQLite will not use the index.

## V113 — the item parent link (Phase 8.5, reviews you receive, 2026-12-03)

Authoritative source: `packages/gateway/src/index/item-parent-v113-sql.ts` (`migrateIndexedV112ToV113` in `index/migrations/column-steps.ts`).

```sql
ALTER TABLE item ADD COLUMN parent_item_id TEXT;   -- behind a PRAGMA table_info(item) probe
CREATE INDEX IF NOT EXISTS idx_item_parent ON item(parent_item_id) WHERE parent_item_id IS NOT NULL;
UPDATE item SET resolve_key = NULL WHERE type = 'review' AND resolve_key IS NOT NULL;
```

`parent_item_id` links a review or comment row (`review`, `reviewer_state`, `review_comment`) to its pull request's item id. It is a plain column, not a foreign key, and the partial index holds only the rows that have a parent.

- **Upsert.** `upsertIndexedItem` takes an optional `parentItemId`. On conflict, `parent_item_id = COALESCE(excluded.parent_item_id, item.parent_item_id)`, so a write without a parent (GitHub's events feed re-writing a review) keeps the stored one.
- **No resolve key for a child.** A child's URL is its pull request's URL plus a fragment, and the resolve key drops the fragment, so every review shared its pull request's key and `items.resolve` answered `ambiguous` for any pull request the owner reviewed. A row with a parent, given or stored, is written with `resolve_key` NULL, and the step clears the key on existing `review` rows.
- **Delete.** `deleteItemByPrimaryKey` also deletes the item's direct children in the same service, each through the same per-item cleanup (graph entities, history, FTS). One level only, and a self-parented row is not followed. `listChildItems` (`index/item-children.ts`) lists children, always scoped to one service.
- **No backfill.** Rows written before V113 have no parent until they are next written.

## V120 — the item author index (2026-12-22)

Authoritative source: `packages/gateway/src/index/item-author-v120-sql.ts` (`simpleStep(119, 120, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE INDEX IF NOT EXISTS idx_item_author_id ON item(author_id) WHERE author_id IS NOT NULL;
```

`people.get`'s item count (`people/person-store.ts`), the person linker's re-point (`people/linker.ts`) and prune's referenced-author list (`people/prune.ts`) each scanned all of `item`. Partial, because most items have no author; SQLite uses it for `author_id = ?`, which implies `author_id IS NOT NULL`. No backfill: `CREATE INDEX` builds it from existing rows.

## V126 — the order in which items arrived (2026-12-27)

Authoritative source: `packages/gateway/src/index/item-arrival-v126-sql.ts` (`migrateIndexedV125ToV126` in `index/migrations/arrival-step.ts`, registered in `steps-v114-plus.ts`). Watchers and the glossary, decisions and pre-mortem passes kept their place by `item.modified_at`, so an item that arrived after the place had passed its own time was never looked at. `item_arrival.seq` grows with each new or changed item, whatever its time.

- Three triggers on `item` keep it, so no writer can forget to. An update gives a new number only when the title, body, time, metadata, type or service really changed.
- `arrival_seq` is the place of each reader. The step numbers the items in the order the old cursors walked, and turns each cursor into the number of the item it stood on. A watcher starts at the newest item, so an upgrade announces nothing. `watermark_ms` and `watermark_id` stay in their tables and are no longer read.
- `watcher_fired_item` holds what a watcher fired for, a row for each of an item's own times. A fire deletes the watcher's rows that are older than the 7 days an event may be old.

```sql
CREATE TABLE IF NOT EXISTS item_arrival (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL UNIQUE,
  service TEXT NOT NULL,
  type    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_item_arrival_service_type ON item_arrival(service, type, seq);
CREATE INDEX IF NOT EXISTS idx_item_arrival_type ON item_arrival(type, seq);
CREATE TABLE IF NOT EXISTS watcher_fired_item (
  watcher_id  TEXT NOT NULL REFERENCES watcher(id) ON DELETE CASCADE,
  item_id     TEXT NOT NULL,
  modified_at INTEGER NOT NULL,
  PRIMARY KEY (watcher_id, item_id, modified_at)
);
CREATE INDEX IF NOT EXISTS idx_watcher_fired_item_item ON watcher_fired_item(item_id);
-- on decision_pass_state, glossary_pass_state, premortem_pass_state, source_catchup_state and watcher:
ALTER TABLE watcher ADD COLUMN arrival_seq INTEGER NOT NULL DEFAULT 0;
```
