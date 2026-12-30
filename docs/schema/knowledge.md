# Schema: knowledge

Part of the [Local Database Schema Reference](../schema-reference.md).

## `glossary_term`

```sql
-- Implicit-knowledge glossary (S1 "Local Brain") — V45, `definition_source` widened by V46.
-- `glossary_term` is the SSoT for the extraction pass: it holds candidates in every status,
-- including `pending` work not yet consolidated and `vetoed` rejections that must never be
-- re-asked. Only `status='consolidated'` rows are projected into the searchable `item` table as
-- `nimbus:glossary_term` (see `glossary/glossary-project.ts`); a term leaving `consolidated`
-- (demoted by the reconciliation sweep, or re-vetoed) has its projected item row deleted.
-- `first_seen_at` / `last_seen_at` are CONTENT dates — MIN/MAX(item.modified_at) across the items
-- citing the term — not row timestamps; they are RECOMPUTED every time the term's statistics are
-- touched, never stamped once on insert, so they track when the team actually used the term
-- rather than when Nimbus happened to notice it. `attempts` / `last_attempt_at` back an
-- exponential retry backoff (capped 24h) over the pending-consolidation queue: a term whose LLM
-- call failed or timed out stays `pending` rather than `vetoed` (an infrastructure failure is not
-- a judgment about the term), and without backoff the same high-scoring failure would be
-- re-selected — and re-fail — every pass forever, starving every lower-scoring term behind it.
-- `stats_verified_at` drives the separate reconciliation sweep (round-robin oldest-first): it is
-- stamped whenever a term's statistics are freshly recomputed (at consolidation, and at each
-- sweep re-verification), so a term whose sources were later deleted or edited away — which the
-- incremental mining scan can never rediscover, since there is no surviving item to re-scan — is
-- still revisited on a bounded cadence and demoted back to `pending` if it now falls below
-- `min_doc_freq`. Every write goes through `dbRun` (I14); see `glossary/glossary-store.ts`.
-- V46 (manual term authoring) widened `definition_source` to also allow `'manual'`: an authored
-- row from `[glossary.terms]`/`[glossary.synonyms]` in `nimbus.toml`, upserted straight to
-- `consolidated` by a pre-pass (`glossary/glossary-manual.ts`) with no LLM call. Manual rows are
-- exempt from the reconciliation sweep's demotion and veto (a human assertion outranks the
-- doc-frequency floor) but NOT from its statistics refresh — `top_sources` still self-heals as
-- cited items are deleted or edited. SQLite cannot alter a CHECK constraint in place, so V46 is a
-- full table rebuild (`glossary_term_v46` built, populated, swapped in), not an in-place edit.
CREATE TABLE IF NOT EXISTS glossary_term (
    term_key          TEXT PRIMARY KEY,      -- normalized: casefold + de-pluralized + backticks stripped
    display_term      TEXT NOT NULL,         -- first surface form observed in the scan batch (overwritten each pass, not frequency-tracked)
    status            TEXT NOT NULL CHECK(status IN ('pending','consolidated','vetoed')),
    definition        TEXT,                  -- NULL until consolidated
    definition_source TEXT CHECK(definition_source IN ('llm','snippet','manual','agent')),  -- V46 added 'manual'; V68 added 'agent'
    doc_freq          INTEGER NOT NULL DEFAULT 0,   -- recomputed from item_fts, never accumulated
    service_spread    INTEGER NOT NULL DEFAULT 0,   -- COUNT(DISTINCT service) among citing items
    score             REAL    NOT NULL DEFAULT 0,   -- log1p(doc_freq) * 1.6^(service_spread-1) * formBoost
    form              TEXT    NOT NULL DEFAULT 'phrase',  -- mining family; re-used by the reconciliation sweep
    first_seen_at     INTEGER NOT NULL,      -- MIN(item.modified_at) over citing items — a CONTENT date
    last_seen_at      INTEGER NOT NULL,      -- MAX(item.modified_at) over citing items — a CONTENT date
    top_sources       TEXT NOT NULL DEFAULT '[]',  -- JSON [{itemId,title,url,service,modifiedAt}], max 5
    synonyms          TEXT NOT NULL DEFAULT '[]',  -- JSON string[] — LLM alsoKnownAs + detected acronym expansions
    near_misses       TEXT NOT NULL DEFAULT '[]',  -- JSON string[] — edit-distance <=2 term keys (no shared-stem matching)
    consolidated_at   INTEGER,               -- NULL until first consolidation; cleared on demotion
    stats_verified_at INTEGER NOT NULL DEFAULT 0,  -- last recompute; drives the reconciliation sweep round-robin
    attempts          INTEGER NOT NULL DEFAULT 0,   -- failed-consolidation count; feeds the retry backoff
    last_attempt_at   INTEGER NOT NULL DEFAULT 0,   -- last consolidation attempt, success or failure
    updated_at        INTEGER NOT NULL,
    capture_id        TEXT,                  -- V68: the capture that currently OWNS the row; NULL on every pass-written row
    definition_local  INTEGER NOT NULL DEFAULT 0 CHECK (definition_local IN (0,1))  -- V75: 1 when the definition was written from a local-only source, so the search copy stays local
);

CREATE INDEX IF NOT EXISTS idx_glossary_term_status_score
    ON glossary_term(status, score DESC);          -- the pending-consolidation batch select
CREATE INDEX IF NOT EXISTS idx_glossary_term_pending_attempt
    ON glossary_term(status, last_attempt_at);      -- the retry-backoff filter
CREATE INDEX IF NOT EXISTS idx_glossary_term_display
    ON glossary_term(display_term);
CREATE INDEX IF NOT EXISTS idx_glossary_term_verified
    ON glossary_term(status, stats_verified_at);    -- the reconciliation sweep's oldest-first select

-- V75 -- glossary_term.definition_local (2026-10-25; role packs P2, PR 2b, spec § 7.1).
-- 1 when the stored definition was written while a non-remote-eligible source type contributed to the
-- term; it pins the term's search copy to `nimbus:glossary_term_local` until the definition itself is
-- rewritten (a statistics refresh never clears it). Existing rows default to 0: every earlier
-- definition was mined from built-in, remote-eligible sources.
-- Authoritative source: packages/gateway/src/index/glossary-definition-local-v75-sql.ts
ALTER TABLE glossary_term ADD COLUMN definition_local INTEGER NOT NULL DEFAULT 0
    CHECK (definition_local IN (0,1));
```

## `glossary_pass_state`

```sql
-- Single-row watermark for the extraction pass. `id` is CHECK'd to 1 so the table can never hold
-- more than one row (the same single-row pattern as other watermark tables in this schema).
CREATE TABLE IF NOT EXISTS glossary_pass_state (
    id            INTEGER PRIMARY KEY CHECK(id = 1),
    watermark_ms  INTEGER NOT NULL DEFAULT 0,   -- not read since V126, which adds arrival_seq
    watermark_id  TEXT    NOT NULL DEFAULT '',  -- the same: the cursor was (modified_at, id),
                                                -- so a batch truncated inside a group of rows sharing
                                                -- one modified_at resumes instead of skipping the rest
    last_pass_at  INTEGER,                      -- wall-clock time of the last completed pass
    last_pass_new INTEGER NOT NULL DEFAULT 0,    -- new candidates discovered by the last pass
    scanned_items INTEGER NOT NULL DEFAULT 0     -- items scanned by the last pass
);
```

## `decision_record`

```sql
-- Implicit ADR extractor (S1 "Local Brain") — V47.
-- `decision_record.id` is content-derived: hash(source_item_id, normalized cue sentence). It is
-- deliberately NOT positional. Keying on the cue's character offset would mean a typo fix earlier
-- in a document re-hashes every later cue, re-queueing extracted rows AND resurrecting `vetoed`
-- ones under new ids — which would defeat the whole reason this table has no foreign key.
-- `source_item_id` carries NO foreign key on purpose. `vetoed` rows are the durable record of
-- model calls already spent; cascading them away on an index reset would re-burn the extraction
-- budget on candidates already rejected. The reconciliation sweep demotes rows whose source is
-- gone instead. `decision_evidence` DOES cascade — it is derived, cheap to recompute, and
-- meaningless without its parent.
-- `priority` and `confidence` are two different numbers on purpose. `priority` is knowable before
-- the model runs (cue strength + source authority) and orders the extraction queue. `confidence`
-- needs corroboration and completeness, so it is 0 for every pending row and must never be used
-- to order that queue. `decided_at` is a CONTENT date — the source item's `modified_at` — never a
-- row timestamp.
CREATE TABLE IF NOT EXISTS decision_record (
    id                TEXT PRIMARY KEY,   -- hash(source_item_id, normalized cue sentence) — content-derived, not positional
    source_item_id    TEXT NOT NULL,      -- references item(id); deliberately NO foreign key — see above
    status            TEXT NOT NULL CHECK(status IN ('pending','extracted','vetoed')),
    statement         TEXT,               -- NULL until extracted
    rationale         TEXT,               -- NULL until extracted
    alternatives      TEXT NOT NULL DEFAULT '[]',  -- JSON string[]
    extraction_source TEXT CHECK(extraction_source IN ('llm','snippet','agent')),  -- V68 added 'agent'
    cue_tier          TEXT NOT NULL CHECK(cue_tier IN ('heading','explicit','weak')),
    cue_text          TEXT NOT NULL,
    priority          REAL NOT NULL DEFAULT 0,   -- knowable pre-extraction: cue strength + source authority; orders the queue
    confidence        REAL NOT NULL DEFAULT 0,   -- 0 for every pending row; needs corroboration — must never order the queue
    decided_at        INTEGER NOT NULL,   -- CONTENT date: source item's modified_at, never a row timestamp
    has_adr           INTEGER NOT NULL DEFAULT 0,
    stats_verified_at INTEGER NOT NULL DEFAULT 0,
    attempts          INTEGER NOT NULL DEFAULT 0,
    last_attempt_at   INTEGER NOT NULL DEFAULT 0,
    updated_at        INTEGER NOT NULL,
    capture_id        TEXT                -- V68: the capture that currently OWNS the row; NULL on every pass-written row
);

CREATE INDEX IF NOT EXISTS idx_decision_status_confidence
    ON decision_record(status, confidence DESC);
CREATE INDEX IF NOT EXISTS idx_decision_pending_priority
    ON decision_record(status, priority DESC, last_attempt_at);
CREATE INDEX IF NOT EXISTS idx_decision_decided_at
    ON decision_record(status, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_decision_verified
    ON decision_record(status, stats_verified_at);
CREATE INDEX IF NOT EXISTS idx_decision_source_item
    ON decision_record(source_item_id);
```

## `decision_evidence`

```sql
-- `kind` includes `'migration'` and `'iac'` for forward-compatibility, but nothing emits them
-- today — the pass does not read the changed-file paths (`pr_changed_file`, V55). They stay in
-- the CHECK so the schema does not need to change the day a connector starts supplying them; the
-- doc should not be read as implying evidence kinds the system can produce now.
CREATE TABLE IF NOT EXISTS decision_evidence (
    decision_id  TEXT NOT NULL REFERENCES decision_record(id) ON DELETE CASCADE,  -- derived data — DOES cascade, unlike source_item_id above
    kind         TEXT NOT NULL CHECK(kind IN ('source','pr','commit','migration','iac','adr')),
    entity_id    TEXT,
    item_id      TEXT,
    evidence_key TEXT NOT NULL,
    label        TEXT NOT NULL,
    url          TEXT, occurred_at INTEGER,
    PRIMARY KEY (decision_id, kind, evidence_key)
);

CREATE INDEX IF NOT EXISTS idx_decision_evidence_decision
    ON decision_evidence(decision_id);
```

## `decision_pass_state`

```sql
-- Single-row watermark for the extraction pass, same pattern as `glossary_pass_state` above.
-- Since V126 the cursor is `arrival_seq` (see V126) and these two are not read. Until then the
-- cursor was COMPOSITE (`watermark_ms` + `watermark_id`), not just a timestamp: a bulk import
-- stamping thousands of rows with one job-level timestamp would otherwise let a batch truncated
-- inside that group skip the remainder permanently. `watermark_id` breaks the tie on `item.id`, a
-- primary key and therefore total.
CREATE TABLE IF NOT EXISTS decision_pass_state (
    id            INTEGER PRIMARY KEY CHECK(id = 1),
    watermark_ms  INTEGER NOT NULL DEFAULT 0,   -- modified_at of the last row the scan consumed
    watermark_id  TEXT    NOT NULL DEFAULT '',  -- item.id tiebreaker within a shared modified_at group
    last_pass_at  INTEGER,                      -- wall-clock time of the last completed pass
    last_pass_new INTEGER NOT NULL DEFAULT 0,    -- new candidates discovered by the last pass
    scanned_items INTEGER NOT NULL DEFAULT 0     -- items scanned by the last pass
);
```

## `premortem_theme`

```sql
-- Pre-mortem recurring-blocker-theme extraction (S1 "Local Brain") — V53.
-- PR A only: schema + a debounced background pass (discover closed epics -> extract themes via a
-- local LLM -> reconcile). No user-facing command ships with this migration — `nimbus pre-mortem`
-- and the `agents.premortem` read brief followed. The discover stage was Jira-only then; it now
-- mines every tracker with an epic in `trackers/registry.ts`: Jira, Linear, monday.com and Azure DevOps.
-- `premortem_theme.id` is CONTENT-DERIVED = hash(service, normalized label), never positional —
-- the same reason `decision_record.id` above is content-derived: a positional key would re-hash
-- every later theme when text earlier in a document changes, orphaning accumulated evidence rows
-- and re-spending the extraction budget on a theme already mined. `service` is the AFFECTED
-- service an epic's work touched (e.g. `billing-api`), never the connector that owns the row
-- (`jira`) — derived by `premortem/epic-services.ts` `affectedServicesForEpic`.
CREATE TABLE IF NOT EXISTS premortem_theme (
    id            TEXT PRIMARY KEY,   -- hash(service, normalized label) — content-derived, not positional
    service       TEXT NOT NULL,      -- the AFFECTED service, never the connector (`jira`)
    label         TEXT NOT NULL,
    normalized    TEXT NOT NULL,
    status        TEXT NOT NULL CHECK(status IN ('extracted','demoted')),
    confidence    REAL NOT NULL DEFAULT 0,   -- derived from evidence count, ceiling 0.86
    first_seen_at INTEGER NOT NULL DEFAULT 0,
    last_seen_at  INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_premortem_theme_service_norm
    ON premortem_theme(service, normalized);
CREATE INDEX IF NOT EXISTS idx_premortem_theme_service_status
    ON premortem_theme(service, status, confidence DESC);
```

## `premortem_theme_evidence`

```sql
-- Evidence rows carry a composite primary key, so re-supplying one on a later pass is a no-op
-- rather than a duplicate — which is what keeps `premortem_theme.confidence` (recomputed from the
-- stored count) honest across repeated passes. No foreign key on `item_id`: items are synced and
-- pruned dynamically, so a periodic sweep (`pruneOrphanedEvidence`) deletes evidence whose source
-- item has left the index and recomputes confidence for every theme that lost a row.
CREATE TABLE IF NOT EXISTS premortem_theme_evidence (
    theme_id     TEXT NOT NULL REFERENCES premortem_theme(id) ON DELETE CASCADE,
    item_id      TEXT NOT NULL,      -- references item(id); deliberately NO foreign key — see above
    evidence_key TEXT NOT NULL,
    label        TEXT NOT NULL,
    url          TEXT,
    occurred_at  INTEGER,            -- CONTENT date (the source epic's resolved_at_ms); omitted, never 0, when absent
    PRIMARY KEY (theme_id, evidence_key)
);

CREATE INDEX IF NOT EXISTS idx_premortem_evidence_theme
    ON premortem_theme_evidence(theme_id);
CREATE INDEX IF NOT EXISTS idx_premortem_evidence_item
    ON premortem_theme_evidence(item_id);
```

## `premortem_pass_state`

```sql
-- Since V126 the cursor is `arrival_seq` (see V126) and `watermark_ms`/`watermark_id` are not read.
-- Single-row watermark for the discover stage, same COMPOSITE-cursor pattern as
-- `decision_pass_state` / `glossary_pass_state` above: `watermark_ms` alone cannot express "resume
-- inside a group of items sharing one modified_at", and a bulk import stamping thousands of rows
-- with one job-level timestamp makes that ordinary. `watermark_id` breaks the tie on `item.id`, a
-- primary key and therefore total. The watermark advances ONLY for a batch whose model call
-- actually ran: no configured model, an unavailable local provider, or a thrown call all leave it
-- untouched so those epics are retried later. A model that DID respond but returned unusable output
-- does advance it — otherwise a persistently bad model would loop on the same epics forever.
CREATE TABLE IF NOT EXISTS premortem_pass_state (
    id            INTEGER PRIMARY KEY CHECK(id = 1),
    watermark_ms  INTEGER NOT NULL DEFAULT 0,   -- modified_at of the last row the scan consumed
    watermark_id  TEXT    NOT NULL DEFAULT '',  -- item.id tiebreaker within a shared modified_at group
    last_pass_at  INTEGER,                      -- wall-clock time of the last completed pass
    last_pass_new INTEGER NOT NULL DEFAULT 0,    -- new themes discovered by the last pass
    scanned_items INTEGER NOT NULL DEFAULT 0     -- items scanned by the last pass
);
```

## `premortem_watcher_proposal`

```sql
-- Written by a LATER PR, not this one — the table lands with V53 because schema precedes its
-- reader. Records every watcher id pre-mortem has ever proposed, so an id present here but ABSENT
-- from `watcher` is one the user deleted deliberately and must never be re-created.
CREATE TABLE IF NOT EXISTS premortem_watcher_proposal (
    watcher_id   TEXT PRIMARY KEY,
    epic_item_id TEXT NOT NULL,
    risk_kind    TEXT NOT NULL,
    service      TEXT NOT NULL,
    proposed_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_premortem_proposal_epic
    ON premortem_watcher_proposal(epic_item_id);
```

## `source_catchup_state`

```sql
-- V74 -- source catch-up cursors + decision_record.scored_kind (2026-10-25; role packs P2, PR 2a).
-- `source_catchup_state` is one cursor per (pass, service:type), so a type that joins the effective
-- source mapping is caught up over its own unmapped window; no seed rows (built-ins are handled in
-- code). `decision_record.scored_kind` is the kind a decision's confidence was scored under (written by `setConfidence`); V74
-- backfills it from a FROZEN literal of the 13 built-in keys (orphans and non-built-in types stay NULL).
-- `idx_item_service_type_modified` served the per-type catch-up scan until V126 (`arrival_seq`).
-- Authoritative source: packages/gateway/src/index/source-catchup-v74-sql.ts
CREATE TABLE source_catchup_state (
    pass         TEXT NOT NULL CHECK(pass IN ('decisions','glossary')),
    service_type TEXT NOT NULL,
    watermark_ms INTEGER NOT NULL DEFAULT 0,
    watermark_id TEXT NOT NULL DEFAULT '',
    done         INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0,1)),
    PRIMARY KEY (pass, service_type)
);
CREATE INDEX idx_item_service_type_modified ON item (service, type, modified_at, id);
ALTER TABLE decision_record ADD COLUMN scored_kind TEXT
    CHECK (scored_kind IS NULL OR scored_kind IN ('message','doc','ticket','commit','note'));
```
