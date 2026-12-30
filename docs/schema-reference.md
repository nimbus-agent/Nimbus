# Local Database Schema Reference

The SQLite tables that back the local index, audit log, sync state, embeddings, and extension registry. This is **reference material** — extracted from [`architecture.md`](./architecture.md) so the architecture narrative stays focused on the system's shape rather than every column. Read it when you need exact column names, or when authoring a migration (pair with the [`nimbus-db-migrations`](../.claude/commands/nimbus-db-migrations.md) skill).

> **Canonical migration list:** `packages/gateway/src/index/migrations/step-table.ts` holds the authoritative `INDEXED_SCHEMA_STEPS` array, which `runner.ts` beside it applies — each step pairs a `migrateIndexedV<N>ToV<M>` function with the SQL constants imported from sibling `packages/gateway/src/index/` `*-v<N>-sql.ts` files. The runner wraps each step in a single transaction, writes a pre-migration backup to `<dataDir>/backups/pre-migration-V<N>-<timestamp>.db`, records success in the `_schema_migrations` ledger, and rolls back on a thrown migration. **Latest applied migration: V126** (`CURRENT_SCHEMA_VERSION` in `packages/gateway/src/index/local-index.ts`). V91–V97, V100–V102, V107–V116 and V118–V126 have their own `## V<N>` sections below, and V98, V99, V105 and V106 are in the SQL block; V86–V90, V103, V104 and V117 are documented only in their `*-v<N>-sql.ts` files. **V85** (`connector-write-iac-v85-sql.ts` -- ONE table, `connector_write_iac_grant (kind, value, approved_at)`, PRIMARY KEY (kind, value), kind in workdir, cloud, region, net: what `nimbus connector writes enable iac` approved, replaced whole on every enable, dropped by `disable iac`; V84 was `connector-write-approved-v84-sql.ts` -- no table, ONE column: `connector_write_enablement.approved_tool_ids`, the write tool ids the owner approved by name, default `'[]'` so an opt-in written before V84 offers nothing until re-enabled, below. V78 to V83 are in the DDL below. V77 was `trust-statement-source-v77-sql.ts` -- ONE table, `trust_statement_source`: every source a trust statement arrived from, so a publisher-signed statement counts only for extensions installed from a registry whose index carried it, or everywhere once the Nimbus feed carried it, below. V76 was `trust-layer-v76-sql.ts` -- the marketplace trust layer: TWO tables, `trust_feed_state` (the trust feed's anti-rollback floor) and `trust_statement` (accepted revocations, takedowns, rotations and verifications), plus `last_index_sha256` on `extension_registry` and `builtin_registry_state`, `extension.publisher_key_fingerprint` and `extension_run_grant.trust_ack_json`, below. V75 was `glossary-definition-local-v75-sql.ts` -- no table, ONE column: `glossary_term.definition_local`, 1 when the stored definition was written while a non-remote-eligible source type contributed, which pins the term's search copy to `nimbus:glossary_term_local`, below. V74 was `source-catchup-v74-sql.ts` -- `source_catchup_state` cursors plus `decision_record.scored_kind`, below. V73 was `connector-migration-v73-sql.ts` -- TWO tables, `connector_migration` (one row per bundled-connector-to-extension migration) and `builtin_registry_state`, plus ONE column, `sync_telemetry.items_dropped`, below. V72 was `extension-run-grant-credentials-v72-sql.ts` -- no table, ONE column: `extension_run_grant.credentials_json`, the credentials an approved extension runs with, below. V71 was `extension-registry-v71-sql.ts` -- ONE table, `extension_registry` (the registries the owner subscribed to, root key pinned, `last_sequence` as the rollback anchor), plus three nullable provenance columns on `extension`, below. V70 was `extension-run-grant-v70-sql.ts` -- ONE table, `extension_run_grant`: what the local owner approved an installed extension to run with, below. V69 was `capture-action-v69-sql.ts` -- the MCP capture sink's act door, which rebuilds `capture` for the `action` kind.) **V68** (`capture-native-v68-sql.ts` adds no table — `decision_record` and `glossary_term` are REBUILT to admit `'agent'` provenance and gain a nullable `capture_id`, the evidence held aside and restored because `decision_record` is an FK parent; seeds five `captured_*` relation types.) **V67** (`capture-v67-sql.ts` -- the MCP capture sink queue, `capture`, below; V66 was `extension-tree-digest-v66-sql.ts` -- a nullable `tree_digest` column on `extension`, no new table; V65 was `user-mcp-grants-v65-sql.ts` -- additive `user_mcp_connector` grant columns; V64 was `oncall-push-v64-sql.ts` -- the on-call pushed brief: `pushed_brief` and the singleton `oncall_push_state`, below; V63 was `fleet-subjects-v63-sql.ts` -- spec § 6 -- NO new table: `fleet_brief` is REBUILT rather than altered, since SQLite cannot add a `NOT NULL` column without a default and a default would write a placeholder into history -- it gains `subject_key TEXT NOT NULL`, backfilled to `job_id`, which is true history rather than a placeholder, since for a config-named job the subject IS the job. The rebuild keeps `run_id ... REFERENCES fleet_run(id) ON DELETE CASCADE` -- a rebuild is exactly where that cascade would silently disappear -- and recreates all four `fleet_brief` indexes, REDEFINING `idx_fleet_brief_job` to `(job_id, subject_key, created_at DESC)` and adding `idx_fleet_brief_subject (subject_key, created_at DESC)` so `nimbus fleet briefs --subject <key>` without `--job` -- a legitimate cross-job question, since two jobs can sweep the same subject -- is not a table scan. `fleet_job_state` gains nullable `sweep_kind` / `sweep_cursor` (a KEY, the last PROCESSED subject, never an ordinal -- an ordinal shifts when a subject is added or removed) / `sweep_subjects_total` / `sweep_empty_reason`; `fleet_run` gains `subjects_in_scope` / `subjects_attempted` / `subjects_completed` (`INTEGER NOT NULL DEFAULT 0`), keeping the row self-describing when one job produces many briefs -- a config-named job counts as ONE subject in all three, so the completed/attempted ratio means the same thing whatever mix of job kinds a run carried. No new invariant, no new static rule -- S2 overnight agent fleets, PR 2b of 2, subject enumeration. Full column detail below.) **V62** (`vec-join-index-v62-sql.ts` -- NO new table: two indexes, `idx_embedding_chunk_vec_rowid` on `embedding_chunk(vec_rowid)` and `idx_session_memory_vec_rowid` on `session_memory(vec_rowid)`. These indexes are one of two fixes for the quadratic vector-search plan behind issue #1396, and the two are not symmetric: the other fix, `CROSS JOIN` in `search/vec-store.ts` and `memory/session-memory-store.ts`, removes the quadratic term on its own (verified at 20,000 items: 33.3ms at limit 20 / 432.4ms at limit 500 with these indexes dropped, against tens of seconds under the pre-fix plan), while these indexes alone change nothing -- SQLite still drives the join from the ordinary table and never reaches an index it has no reason to consult (measured at 8,000 items: 49.3s without the index, 83.4s with it, identical plan). Once `CROSS JOIN` pins the KNN as the outer loop, these indexes remove the RESIDUAL cost that loop leaves behind -- each per-KNN-row probe would otherwise still be a range scan over `idx_embedding_chunk_model` / `idx_session_memory_session`, an O(k*N) cost that grows with both the result limit and corpus size -- turning it into an O(log n) point lookup, which on the same 20,000-item corpus lands at 16.9ms / 22.1ms (a 2x gap at limit 20 that widens to 19x at limit 500). Measured at 8,000 items, on a V62 schema for both legs (the harness builds via `LocalIndex.ensureSchema`, so the index is present throughout and only the pre-fix `INNER JOIN` query text is verbatim): 86,063ms -> 6ms for the vector query, and 69,896ms -> 28ms for `LocalIndex.searchRankedAsync` end to end. These two indexes are not free on the write side: `idx_embedding_chunk_vec_rowid` sits on `embedding_chunk`, the hottest write table in the backfill path (one row per chunk), and `idx_session_memory_vec_rowid` on `session_memory` (one row per turn) -- small and clearly worth it, but a real cost given this fix's own origin story was backfill contention. No new invariant and no new table, so no column detail follows below.) **V61** (`generated-tool-v61-sql.ts` -- spec § 4 -- ONE table, `generated_tool`, `WITHOUT ROWID`: the durable record that the LOCAL owner approved persisting a model-generated tool, so it survives a gateway restart, plus the partial index `idx_generated_tool_healthy ... WHERE disabled_reason IS NULL`. The load-bearing design rule: the ROW governs EXISTENCE, disk-plus-signature governs CONTENT -- a `saved/<toolId>` directory on disk with no row here is an orphan, swept at boot and never adopted, because a valid signature proves an artifact was approved ONCE, not that it is approved NOW. `pubkey` is stored PER ROW rather than read from current Vault state at load time, so a Vault key rotation reports as the disclosed `pubkey_rotated` reason instead of masquerading as tampering (`signature_mismatch`); `artifact_json` holds the canonical byte string that was signed, VERBATIM, so verification never has to re-canonicalise. Invariant **I40** and static rule **D29(d)** govern it, and its repository module is `toolgen/toolgen-saved-repo.ts` (insert/get/list/delete plus the disable-reason and artifact-cache updates). What uses it: `nimbus tool save` writes the row, the signature and schema verification read it back, boot reconciliation verifies each row and sweeps orphan directories, the load pass registers healthy saved tools, and `toolgen.revoke` deletes the row and the directory together. (This sentence previously read "nothing writes a row yet" — true when the table landed three tasks ahead of its first writer, and left stale until the PR review caught it. The one function that had no production caller then, `spawnSavedTool`, gained one on 2026-09-15: `toolgen.invoke` / `nimbus tool run` spawn a saved tool through it. The MODEL could not invoke a generated tool then; since 2026-11-18 (I60) it can call a saved tool the owner listed, each call approved.) Full column detail below.) **V60** (`fleet-v60-sql.ts` -- spec § 9 -- THREE tables backing the overnight agent fleet, `fleet_job_state` / `fleet_run` / `fleet_brief`, all `WITHOUT ROWID`; full column detail below. Config stays the SSoT for what a job IS and these tables record what HAPPENED, the same split `sync/scheduler-state-repository.ts` already uses. `fleet_run` is deliberately SELF-DESCRIBING -- `jobs_in_scope` is persisted rather than recomputed, so `unattempted = jobs_in_scope - jobs_attempted - jobs_skipped_not_due` still resolves after the config that produced the run has been edited -- and `jobs_skipped_not_due` is a separate column from `jobs_attempted` so "not scheduled yet" can never be read as "stopped short". New invariant **I38**, static rule **D28** -- S2 overnight agent fleets, PR 1 of 2.) **V59** (`media-grant-v59-sql.ts` -- spec § 18.3 -- ONE table, `media_grant`: one row per `(artifact, modality, vendor)` grant of consent to send an image to a remote vision model; `WITHOUT ROWID`; `modality` CHECK'd to `image`/`av`, though the store's own write path refuses ever writing an `av` row -- audio and video have no remote tier by construction, never merely by convention. The partial unique index `idx_media_grant_active ... WHERE revoked_at IS NULL` is load-bearing: it forbids two simultaneous active grants for the same triple while still permitting a re-grant after revocation, so revocation stays an append-only audit trail rather than a terminal state. New invariant **I37**, static rule **D27** -- S2 multimodal I/O, PR 4 of 4.) **V58** (`media-pass-v58-sql.ts` -- spec § 6.2 -- ONE table, `media_pass_cursor`: `pass_id` PK, a nullable `service`/`modality` scope, `last_item_id`, `processed_count` and `updated_at`, `WITHOUT ROWID`. It is SQLite-backed rather than in-memory for one reason: a BUDGETED pass over a large media library is only worth budgeting if it resumes across a gateway restart, and an in-memory cursor restarts the library from the top every time the gateway does. The per-root media GRANTS were deliberately NOT here -- they landed in V59 (`media-grant-v59-sql.ts`, above). Schema is forward-only, so a table created three PRs before anything reads it is drift waiting to happen. No new invariant -- S2 multimodal I/O, slice 1 of 4.) **V57** (`computer-use-v57-sql.ts` -- spec § 8.3 -- TWO tables, `cu_session` and `cu_action`, backing the local computer-use loop (invariant **I35**, static rule **D26**). A deliberate split of duty against `audit_log`, mirroring I33's own split between the code body it records in full and the output it records as digests: the DECISIONS -- what was approved, what happened -- ride the chained `audit_log` as permanent `computer.action` rows; these two tables carry the bulky REPLAY BODY, which ages out. `cu_session` is one row per session: `lane` CHECK'd to `'browser'`/`'terminal'`/`'screen'`, of which `browser` and `terminal` now both have a session GATE and a DRIVER (the raw-CDP browser driver landed 2026-08-31, the pipe-backed terminal lane 2026-09-01) and `screen` has neither -- the value set is known now and widening a CHECK later is a table rebuild, the same reasoning that froze `EGRESS_SOURCE_TYPES` complete -- the approved `envelope_json` verbatim, and `tainted_at`, the one-way taint-latch timestamp (NULL until the first untrusted observation) -- a durable FORENSIC record of when untrusted content entered the session, not an enforcement mechanism: the envelope's immutability (origins can never grow, budgets can never rise) is enforced separately, at construction, by `CuSession` deep-freezing the envelope and both origin arrays when the session opens, independent of whether the latch has been set. `cu_action` is one row per actuation, `UNIQUE (session_id, seq)`, `session_id REFERENCES cu_session(id) ON DELETE CASCADE`. `observed_target` and `model_description` are DELIBERATELY separate columns: `observed_target` is what the classifier read -- a fact the gateway derived from the live DOM -- and `model_description` is what the model SAID it was doing -- attacker-influenceable, recorded for forensics, never an input to any decision; collapsing the two would destroy the one distinction the whole design turns on, inside the exact record an incident responder reads. `dom_before`/`dom_after` hold the browser lane's before/after DOM snapshot, the higher-fidelity replay record precisely because there is no lower-fidelity one: **no screenshot PIXEL or BLOB column exists on either table, on purpose** -- screenshot pixels are never persisted, on any lane, at any point. `screenshot_digest` is the sole screenshot-derived field and holds a BLAKE3 digest only, computed with the source bytes discarded in the same expression. (The earlier wording said no screenshot column existed "of any kind" and then documented `screenshot_digest` two clauses later; the claim worth making is about pixels, not about the word.) A snapshot above `[computer_use] snapshot_max_bytes` (default 262144) is stored truncated, with `dom_truncated`/`dom_original_bytes` recording the clip so a reader can never mistake a clipped snapshot for a complete one -- the same `truncated` convention `pr_files_state` above and `exec` already use; `[computer_use] snapshot_retention_days` (default 7) NULLs both DOM columns past the window on a daily prune pass, while the `audit_log` decision row survives permanently -- deliberately NOT folded into `egress.prune`, since that HITL-gated tombstone is the sole mutation `egress_ledger`'s chain-integrity claim rests on, and widening it to service an unrelated table would dilute that claim. Both tables are `WITHOUT ROWID`. No new IPC method beyond the `computer.*` namespace itself (see `architecture.md`'s IPC catalogue) -- S2 computer-use; full column detail below. V56 (`connector-configured-v56-sql.ts` -- adds `sync_state.configured`, so a connector nobody ever set up stops reporting itself `healthy` with a recent `lastSyncAt`; see the `sync_state` DDL below for why it is a new column rather than a widened `health_state` CHECK). V55 (`pr-changed-file-v55-sql.ts` — adds `pr_changed_file` + `pr_files_state`, both keyed on `item.id` (`REFERENCES item(id) ON DELETE CASCADE`) and both `WITHOUT ROWID`. `pr_changed_file` stores ONE ROW PER TOUCHED PATH — a rename writes TWO rows (old path and new), a deletion writes ONE — so a single index on `path` answers a membership question with no special-casing; `status` is descriptive only, never load-bearing for a predicate. Its `local_file_id` column (`REFERENCES graph_entity(id) ON DELETE SET NULL`) links a changed path to the ownership graph, but ships **unpopulated in this delivery** — the column, its foreign key, and its `SET NULL` behaviour all exist, but the ownership pass that would write it is deliberately deferred, since nothing in this delivery reads it (a negation query matches on `path` alone); a `NULL` here means "not yet linked," not "no local file exists." `pr_files_state` is the per-PR fetch-coverage record (`fetched_at_ms` / `api_file_count` / `stored_count` / `truncated`), written once per PR by the bounded per-tick driver `runPrFilePass` (`prfiles/pr-file-fetch.ts` — `MAX_PRS_PER_TICK = 10` rows recorded per tick, attempted against a `PR_ATTEMPT_BUDGET_MULTIPLIER`-times-larger candidate selection so a permanently-failing newest-first head cannot pin coverage at zero) across three forge mappers — GitHub `pulls/{n}/files`, GitLab MR diffs, Bitbucket diffstat — so coverage grows over many sync ticks rather than completing on the first sync. Ships the fail-closed negation primitive, `selectPrsNotTouching` (`prfiles/pr-changed-file-store.ts`) — a PR is excluded for TWO independent reasons, enforced by two independent SQL mechanisms: it has no `pr_files_state` row (the `JOIN` finds nothing), or its row has `truncated = 1` (`s.truncated = 0` in the `WHERE` clause; on an uncovered PR that column is `NULL`, and `NULL = 0` evaluates to `NULL`, which `WHERE` treats as not-true, so an uncovered PR is excluded by both mechanisms at once) — but no predicate language (`--negate`, `--touches`) ships in this delivery; that is a later PR (W6-B) calling this primitive. `nimbus status` gains a `PR file coverage: <covered> / <totalPrs>` line, its `(<N> truncated)` suffix present only when truncated PRs exist, omitted entirely when no PRs are indexed. No new IPC method — `ALLOWED_METHODS` stays 105 — S1 "Local Brain"; full column detail below. V54 (`entity-metadata-v54-sql.ts` — adds no table or column; it rewrites existing `graph_entity.metadata` values, `UPDATE`-in-place, for the six co-owned entity types (`source_file` / `directory` / `person` / `service` / `workspace` / `repo`), wrapping a value as `{"ownership": <existing value>}` only where it is non-null, `json_valid`, a JSON **object** and not already namespaced — a malformed or scalar value is left exactly as it is — so `graph_entity`'s single flat metadata column becomes a per-writer namespace map. Fixes a last-writer-wins bug: `graph/graph-populator.ts`'s code-symbol sync and `ownership/ownership-pass.ts`'s owner-count pass write the same `source_file` entities (byte-identical `file:<repoRoot>:<path>` ids, deliberately), and the flat `upsertGraphEntity`'s `metadata = excluded.metadata` let either one silently NULL the other's data — `nimbus owners` alternated between its real output and an "owner breakdown not recorded" line, with no error and no gap note. Both writers now go through the new `upsertGraphEntityNamespaced`, which merges via two sequential `json_patch` calls (a `null` patch clearing the writer's own namespace, then a set patch replacing it) rather than the flat overwrite; `graph_entity`'s column set is unchanged, so there is no new table shape to add below. `service` and `label` are still last-writer-wins on these types — deliberately out of scope. The residual clobber is no longer the flat statement (co-owned types no longer reach it) but `upsertGraphEntityNamespaced`'s own `SET label = excluded.label, service = excluded.service`, which namespaces `metadata` alone; `ownership-pass.ts` already derives file scope from its own `contains` edges rather than relying on the `service` column. A static audit rule (`scripts/structure-audit/check-nimbus-invariants.ts`) rejects a flat `upsertGraphEntity` write on a co-owned type outside `relationship-graph.ts` itself — exempting `.test.ts` files and resolving literal `type:` arguments only, the same two bounds the `NonCoOwnedType<T>` compiler guard has — S1 "Local Brain". V53 (`premortem-v53-sql.ts` — `premortem_theme` / `premortem_theme_evidence` / `premortem_pass_state` / `premortem_watcher_proposal`, the schema for a debounced background pass that mines recurring blocker themes per service from closed epics; `premortem_watcher_proposal` is written by a later PR, not this one — the table lands here because schema precedes its reader; no user-facing command ships with V53, and the discover stage was Jira-only then (see below) — S1 "Local Brain"; full column detail below. **Note:** V50–V52 are not narrated in this reference — V51 added the ownership relation types (`owns` / `contains` / `tracks_remote`) + `ownership_pass_state`, and V52 added `item.resolve_key`; both landed without a `schema-reference.md` update, and V53 closes that gap only for itself, not retroactively. V49 (`depth-default-v49-sql.ts` — `UPDATE sync_state SET depth = 'full' WHERE depth = 'summary'`, which makes the per-connector depth setting real before connector-index-depth enforcement starts honouring it, deliberately leaving `metadata_only` rows untouched, S1 "Local Brain"; V48 `item.body` + `item.body_complete`, with `item_fts` repointed from `body_preview` to `body` — the full-body store, lifting the 512-character cap to 16 KiB for `PROSE_HEAVY_TYPES`, S1 "Local Brain"; V47 `decision_record` + `decision_evidence` + `decision_pass_state` — implicit ADR extractor, S1 "Local Brain"; V46 full-table rebuild of `glossary_term` widening `definition_source` to `CHECK(... IN ('llm','snippet','manual'))` for manual term authoring — S1 "Local Brain"; V45 `glossary_term` + `glossary_pass_state` implicit-knowledge glossary — S1 "Local Brain"; V44 `egress_ledger` provable-locality ledger, I29/D22 — S1 "Local Brain"; V43 `share_inbox` — Slice 8d; V42 `tool_call_log.params_json` — Slice 8b recipe; V41 `share_records` — Slice 8 Share & Virality; V40 lineage relation types `upstream_refs`/`derived_from`/`monitors` into `graph_relation_type` — Slice 7; V39 `tribal_clusters` — Slice 6c; V38 `federation_known_namespaces` — Slice 6a; V37 `gdpr_purge_job`/`gdpr_purge_request` — federation right-to-erasure; V36 `org_policy_state`/`policy_anchor_pin` — Slice 4 policy; V35 `team_vault_entries`/`team_vault_grants`/`hitl_delegations` — Slice 2 Team Vault + quorum HITL; V34 identity / SCIM tables — Phase 6 Slice 3; V33 added `federation_namespaces` / `federation_namespace_filters` / `federation_grants` + a nullable `audit_log.federation_json` column — Phase 6 Slice 1; V32 added `git_blame_line` — security scan v2; V31 added `extension_dependency` — Phase 5 T2 PR 4). Migrations are append-only and forward-only — no `down()` function. See [`.claude/commands/nimbus-db-migrations.md`](../.claude/commands/nimbus-db-migrations.md) for the authoring contract (numbering, batched backfill, FTS5 / vec0 cautions).
>
> The SQL block below is the **shape**, not a snapshot of every column. Phase 6+ tables will land as new migrations and new item types — `dora_metric` (Phase 19), `posture_finding` / `security_incident` (Phase 12; `security_finding` landed in V116 and `sbom_artifact` in V122, below), `llm_trace` / `ml_model` / `vector_index` / `ai_spend_event` (Phase 13). See [`roadmap.md` § Planned](./roadmap.md#planned) for the phase index.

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

-- Full audit trail — append-only; written before each action executes.
-- BLAKE3-chained for tamper evidence (row_hash / prev_hash added by V18);
-- session_id added by V24. Verified by `nimbus audit verify`.
CREATE TABLE audit_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp   INTEGER NOT NULL,
    action_type TEXT NOT NULL,
    action_json TEXT NOT NULL,      -- JSON
    hitl_status TEXT NOT NULL,      -- "approved"|"rejected"|"not_required"|"standing_approved"
    row_hash    TEXT,               -- BLAKE3(prev_hash || canonical_row_bytes) — V18
    prev_hash   TEXT                -- chain link to previous row — V18
);

-- Sync state per connector (Phase 3.5: extended health model)
CREATE TABLE sync_state (
    connector_id    TEXT PRIMARY KEY,
    last_sync_at    INTEGER,
    next_sync_token TEXT,
    -- Phase 3.5 health columns
    health_state    TEXT NOT NULL DEFAULT 'healthy'
                    CHECK(health_state IN
                      ('healthy','degraded','error','rate_limited','unauthenticated','paused')),
    retry_after     INTEGER,        -- unix ms; non-null when health_state = 'rate_limited'
    backoff_until   INTEGER,        -- unix ms; non-null when in exponential backoff
    backoff_attempt INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,           -- last error message, truncated to 512 chars
    -- Phase 4 WS1: LLM context window discovered during model sync
    context_window_tokens INTEGER,
    -- V56: has a credential for this connector ever been stored?
    -- Separate from health_state on purpose. That column carries a column-level CHECK pinned to
    -- six values, and SQLite cannot widen a CHECK without rebuilding the table -- a drop-and-
    -- rename of the scheduler core table holding live cursors, which the append-only migration
    -- rule forbids. The two also answer different questions: health_state records how the last
    -- REAL attempt went, and removing a credential does not retroactively change that.
    -- getConnectorHealth derives the single `not_configured` state consumers read, so nothing
    -- downstream needs to know there are two columns. DEFAULT 1 because rows exist only for
    -- connectors the scheduler actually ran.
    configured      INTEGER NOT NULL DEFAULT 1
);

-- Connector health transition history (Phase 3.5) — last 7 days retained
CREATE TABLE connector_health_history (
    id           INTEGER PRIMARY KEY,
    connector_id TEXT NOT NULL,
    from_state   TEXT,
    to_state     TEXT NOT NULL,
    reason       TEXT,
    occurred_at  INTEGER NOT NULL   -- unix ms
);
CREATE INDEX idx_chh_connector_occurred
    ON connector_health_history(connector_id, occurred_at DESC);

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

-- Query latency log (Phase 3.5) — batch-written from in-memory ring buffer
CREATE TABLE query_latency_log (
    id          INTEGER PRIMARY KEY,
    latency_ms  REAL NOT NULL,
    query_type  TEXT NOT NULL,   -- 'fts' | 'vector' | 'hybrid' | 'sql'
    recorded_at INTEGER NOT NULL
);

-- Slow query log (Phase 3.5) — queries of 500 ms or more (fixed, not a config key)
CREATE TABLE slow_query_log (
    id          INTEGER PRIMARY KEY,
    query_text  TEXT,
    latency_ms  REAL NOT NULL,
    query_type  TEXT NOT NULL,
    recorded_at INTEGER NOT NULL
);

-- Local LLM model registry (Phase 4 WS1 — V16 migration)
CREATE TABLE llm_models (
    id               INTEGER PRIMARY KEY,
    provider         TEXT NOT NULL       CHECK(provider IN ('ollama','llamacpp','remote')),
    model_name       TEXT NOT NULL,
    parameter_count  INTEGER,
    context_window   INTEGER,
    quantization     TEXT,               -- "Q4_K_M" etc.
    vram_estimate_mb INTEGER,
    last_seen_at     INTEGER NOT NULL,   -- unix ms
    UNIQUE(provider, model_name)
);

-- Multi-agent sub-task results (Phase 4 WS1 — V17 migration)
CREATE TABLE sub_task_results (
    id           INTEGER PRIMARY KEY,
    session_id   TEXT NOT NULL,
    parent_id    TEXT NOT NULL,         -- id of the run that started the sub-task
    task_index   INTEGER NOT NULL,
    task_type    TEXT NOT NULL,
    status       TEXT NOT NULL
                 CHECK(status IN ('pending','running','done','rejected','error')),
    result_json  TEXT,
    error_text   TEXT,
    model_used   TEXT,
    tokens_in    INTEGER,
    tokens_out   INTEGER,
    started_at   INTEGER,               -- unix ms
    completed_at INTEGER,               -- unix ms
    created_at   INTEGER NOT NULL
);
CREATE INDEX idx_str_session_parent ON sub_task_results(session_id, parent_id);

-- Workflow dry run and params override (Phase 4 WS5-D — V23 migration)
ALTER TABLE workflow_run ADD COLUMN dry_run INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_run ADD COLUMN params_override_json TEXT;

-- Audit session rehydration (Phase 4 WS6 — V24 migration)
ALTER TABLE audit_log ADD COLUMN session_id TEXT;
CREATE INDEX idx_audit_log_session_id ON audit_log(session_id);

-- Tool-call audit log (Phase 5 T6 PR 2 — V29 migration)
-- Forensic complement to invariant I11 (the <tool_output> envelope on the
-- LLM-facing path). Written at both wrapToolOutput sites (engine/agent.ts
-- wrapToolForLlm + connectors/lazy-mesh/mesh/tool-audit.ts, called by mesh.ts listTools) via writeToolCallLog
-- in db/tool-call-log.ts (best-effort — never breaks the LLM-facing path).
-- Envelopes >64 KiB are truncated with a "...[truncated, N bytes total]" marker.
-- Read surface: audit.toolCalls IPC (read-only, IPC-only — NOT LAN-callable per
-- I5, NOT in Tauri ALLOWED_METHODS per I7, NOT exposed via the HTTP API).
CREATE TABLE tool_call_log (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id      TEXT,                                       -- NULL when no agentRequestContext.run in scope
    tool_id         TEXT NOT NULL,                              -- "github_repo_pr_list" | "searchLocalIndex" | ...
    service         TEXT NOT NULL,                              -- "github" | "filesystem" | "local" | ...
    called_at       INTEGER NOT NULL,                           -- unix ms when the wrapped tool was invoked
    duration_ms     INTEGER NOT NULL,                           -- wall-clock ms from invocation to envelope emission
    result_envelope TEXT NOT NULL,                              -- full <tool_output>...</tool_output> (capped 64 KiB)
    status          TEXT NOT NULL CHECK(status IN ('ok','error'))
);
CREATE INDEX idx_tool_call_log_session   ON tool_call_log(session_id);
CREATE INDEX idx_tool_call_log_tool_time ON tool_call_log(tool_id, called_at);
CREATE INDEX idx_tool_call_log_called_at ON tool_call_log(called_at);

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

-- Federation (Phase 6 Slice 1): the consent-scoped federated query primitive. V33.
-- A namespace is a named, filtered slice of the local index a peer can query.
CREATE TABLE federation_namespaces (
    namespace_id TEXT PRIMARY KEY,
    name         TEXT NOT NULL UNIQUE,   -- e.g. "project:zurich"
    owner_self   INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
);

-- The declared filter set that bounds what a namespace exposes (query-gate compiles ONLY these).
CREATE TABLE federation_namespace_filters (
    namespace_id TEXT NOT NULL,
    filter_kind  TEXT NOT NULL,          -- CHECK IN ('service','type','tag')
    filter_value TEXT NOT NULL,
    PRIMARY KEY (namespace_id, filter_kind, filter_value)
);

-- Per-peer RBAC grant on a namespace; revocation is live-checked on every inbound query.
CREATE TABLE federation_grants (
    namespace_id     TEXT NOT NULL,
    peer_id          TEXT NOT NULL,
    role             TEXT NOT NULL,       -- CHECK IN ('owner','editor','viewer')
    standing_consent INTEGER NOT NULL DEFAULT 0,
    granted_at       INTEGER NOT NULL,
    revoked_at       INTEGER              -- NULL = active; set on revoke
    , PRIMARY KEY (namespace_id, peer_id)
);

-- Team Vault + multi-user/quorum HITL (Phase 6 Slice 2) — V35.
-- Metadata + RBAC only. Secret bytes live in the OS Vault under `teamvault.<entry>.<key>`,
-- NEVER in these tables. Quorum/delegation in-flight state is session-only. (I19, I20, I21.)
CREATE TABLE team_vault_entries (
    entry      TEXT PRIMARY KEY,
    service    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
);
-- Per-(entry, peer, tool) "use" grant; revocation is live-checked on every team-credentialed invoke.
CREATE TABLE team_vault_grants (
    entry      TEXT NOT NULL,
    peer_id    TEXT NOT NULL,
    tool_id    TEXT NOT NULL,
    mode       TEXT NOT NULL CHECK(mode IN ('use')),
    granted_at INTEGER NOT NULL,
    revoked_at INTEGER,                 -- NULL = active; set on revoke
    PRIMARY KEY (entry, peer_id, tool_id)
);
CREATE INDEX idx_tv_grants_peer ON team_vault_grants(peer_id);
-- Delegated-HITL grants: a live, in-scope, identity-valid delegate may approve on the owner's behalf (I20).
CREATE TABLE hitl_delegations (
    delegation_id TEXT PRIMARY KEY,
    delegate_peer TEXT NOT NULL,
    scope_kind    TEXT NOT NULL CHECK(scope_kind IN ('action_type','service')),
    scope_value   TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL,
    revoked_at    INTEGER
);
CREATE INDEX idx_hitl_deleg_peer ON hitl_delegations(delegate_peer);

-- Signature-verified org policy + pinned trust anchor (Phase 6 — policy) — V36.
-- Singleton rows (id = 1). Enforcement reads the resolved `EnforcedPolicy`, never raw `toml` (I22).
CREATE TABLE org_policy_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    toml       TEXT NOT NULL,
    sig        TEXT NOT NULL,
    org        TEXT NOT NULL,
    version    INTEGER NOT NULL,
    issued_at  TEXT,
    fetched_at INTEGER NOT NULL,
    source     TEXT NOT NULL
);
CREATE TABLE policy_anchor_pin (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    pubkey    TEXT NOT NULL,
    pinned_at INTEGER NOT NULL,
    source    TEXT NOT NULL
);

-- GDPR purge ledger (Phase 6 — federation right-to-erasure) — V37.
-- A purge job fans a delete request out to each peer; per-peer rows track retry + completion.
CREATE TABLE gdpr_purge_job (
    job_id         TEXT PRIMARY KEY,
    external_id    TEXT NOT NULL,
    opened_at      INTEGER NOT NULL,
    closed_at      INTEGER,
    completion_sig TEXT
);
CREATE TABLE gdpr_purge_request (
    job_id          TEXT NOT NULL,
    peer_id         TEXT NOT NULL,
    status          TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_ms INTEGER,
    deletion_record TEXT,
    PRIMARY KEY (job_id, peer_id)
);
CREATE INDEX idx_gdpr_request_pending ON gdpr_purge_request(status);

-- Asker-side known-namespaces cache (Phase 6 Slice 6a — cross-colleague agents) — V38.
-- Remote namespaces this gateway has successfully queried, so ghost/conflicts/huddle can fan out
-- ambiently without a namespace-discovery primitive. Append-only; keyed on the stable peer_id.
CREATE TABLE federation_known_namespaces (
    peer_id       TEXT NOT NULL,
    namespace     TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_used_at  INTEGER NOT NULL,
    PRIMARY KEY (peer_id, namespace)
);

-- Tribal-knowledge cluster ledger (Phase 6 Slice 6c) — V39.
-- One row per detected repeated-question cluster; survives restarts, dedups suggestions, and
-- tracks capture/dismiss + cooldown. The HITL-gated capture write itself is governed by I25.
CREATE TABLE tribal_clusters (
    cluster_id              TEXT PRIMARY KEY,
    representative_question TEXT NOT NULL,
    representative_vec      BLOB,
    occurrence_count        INTEGER NOT NULL DEFAULT 1,
    first_seen              INTEGER NOT NULL,
    last_seen               INTEGER NOT NULL,
    status                  TEXT NOT NULL DEFAULT 'pending',
    channel_id              TEXT NOT NULL,
    platform                TEXT NOT NULL,
    suggested_at            INTEGER,
    cooldown_until          INTEGER,
    captured_page_ref       TEXT
);
CREATE INDEX idx_tribal_clusters_status  ON tribal_clusters(status);
CREATE INDEX idx_tribal_clusters_channel ON tribal_clusters(channel_id);

-- Data-warehouse / BI lineage relation types (Phase 6 Slice 7) — V40.
-- Not a new table: seeds three directed edge types into graph_relation_type (the V12 vocab table),
-- which graph_relation.type is FK-constrained to. These back the cross-warehouse lineage graph
-- (`upstream_refs` aligns with the path vocabulary agents/impact.ts already uses).
INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES
    ('upstream_refs', 1),
    ('derived_from', 1),
    ('monitors', 1);

-- Share & Virality ledger (Phase 6 Slice 8) — V41.
-- Persists redacted, signed shareable artifacts (transcripts / `--as-recipe` DAGs) with their
-- redaction set + provenance so a share can be listed, re-fetched by content hash, and pruned.
-- No row-level cloud data — only the share envelope. Outbound emit is gated by I27 (share-gate);
-- the body is signed with the Vault-only `share.signing.privkey`.
CREATE TABLE share_records (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    content_hash       TEXT NOT NULL UNIQUE,
    kind               TEXT NOT NULL,         -- "transcript" | "recipe"
    session_id         TEXT,
    created_at         INTEGER NOT NULL,
    expires_at         INTEGER,
    redaction_set_json TEXT NOT NULL,         -- the applied redaction set (audit-logged)
    provenance_json    TEXT NOT NULL,
    body_json          TEXT NOT NULL,         -- the redacted, shareable body
    sig_json           TEXT NOT NULL,         -- Ed25519 signature over the body
    sink               TEXT NOT NULL
);
CREATE INDEX idx_share_records_session ON share_records(session_id);
CREATE INDEX idx_share_records_created ON share_records(created_at);

-- Recipe params capture (Phase 6 Slice 8b) — V42.
-- Adds the SECRET-redacted JSON of each tool call's input params to tool_call_log (V29), so a
-- session can be reconstructed as a declarative recipe DAG with real per-step params. Nullable +
-- no backfill: rows logged before V42 read back NULL. Secrets stripped at write via redactAuditPayload.
ALTER TABLE tool_call_log ADD COLUMN params_json TEXT;

-- Sovereign-mesh share inbox (Phase 6 Slice 8d) — V43.
-- One dual-purpose table keyed by recipient pubkey. `direction='pending'` = a sender-side forward
-- queued for a not-yet-paired recipient (drained on first pair); `direction='received'` = an inbound,
-- INERT forwarded share (viewable/replayable; never merged into the index, never executed — no HITL).
-- `share_json` is the full signed ShareFile (body + sig + forwarding envelope). Forwarding reuses I27.
-- Append-only; manual prune only.
CREATE TABLE share_inbox (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_pubkey TEXT NOT NULL,
    content_hash     TEXT NOT NULL,
    direction        TEXT NOT NULL,        -- "pending" | "received"
    share_json       TEXT NOT NULL,        -- full signed ShareFile (self-contained artifact)
    origin_label     TEXT NOT NULL,        -- denormalized for the attribution chip
    hops             INTEGER NOT NULL,     -- denormalized hop count for the attribution chip
    received_at      INTEGER NOT NULL,
    status           TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_share_inbox_unique
    ON share_inbox(recipient_pubkey, content_hash, direction);
CREATE INDEX idx_share_inbox_recipient ON share_inbox(recipient_pubkey);
CREATE INDEX idx_share_inbox_status    ON share_inbox(status);

-- Egress ledger (S1 "Local Brain" — provable-locality primitive) — V44.
-- An always-on, append-only, BLAKE3-chained ledger of every outbound action the executor
-- AUTHORIZES. Written from `engine/executor.ts` `gate()` BEFORE `connectors.dispatch` — a denied
-- gate records a `result_status='blocked'` row; an append failure aborts the action (fail-closed,
-- never dispatches). `destination` is the `serviceOf()` action-type prefix (NEVER a raw URL with a
-- query-string secret); `payload_summary` is `redactAuditPayload(action.payload)` capped at 256
-- bytes (a debugging aid, not the security boundary). `source_type='prune'` is the single tombstone
-- row class (the only sanctioned mutation — HITL-gated `egress.prune` — continues the chain rather
-- than leaving a silent gap). Chain reuses db/audit-chain.ts genesis + BLAKE3; offline verify is
-- timing-safe (I10). Append-only; manual prune only. See I29 / static D22.
CREATE TABLE egress_ledger (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp       INTEGER NOT NULL,
    source_type     TEXT NOT NULL,          -- "task" | "sync" | "model" | "prune" | ...
    source_id       TEXT,
    destination     TEXT NOT NULL,          -- serviceOf() action-type prefix (e.g. "github")
    method          TEXT NOT NULL,          -- the action type
    payload_summary TEXT NOT NULL,          -- redactAuditPayload, capped 256 bytes
    hitl_status     TEXT NOT NULL CHECK(hitl_status IN
                      ('approved','not_required','rejected','standing_approved')),
    result_status   TEXT NOT NULL CHECK(result_status IN ('authorized','blocked')),
    row_hash        TEXT NOT NULL,          -- BLAKE3(prev_hash || canonical_row_bytes)
    prev_hash       TEXT NOT NULL           -- chain link to previous row (genesis = 64×'0')
);
CREATE INDEX idx_egress_ledger_ts     ON egress_ledger(timestamp);
CREATE INDEX idx_egress_ledger_source ON egress_ledger(source_type, source_id);
CREATE INDEX idx_egress_ledger_dest   ON egress_ledger(destination);
-- `source_id` vocabulary for `source_type = 'task'` (Phase 28 AD4, no DDL change): the row of an outside agent's
-- connector action AND of each of its before-state reads, prepare read and change-set discard carries
-- `agent:<captureId>` (`cap_` plus 32 hex), never the client's label (the label is in the unhashed
-- `payload_summary` as `{"agent":{"label":...}}`). The range is written only by the gateway for an agent action:
-- a request's own session id (a client string) that starts with `agent:` is stored as `session:<id>`.
-- The index above serves `source_id >= 'agent:' AND < 'agent;'`.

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

-- Pre-mortem recurring-blocker-theme extraction (S1 "Local Brain") — V53.
-- PR A only: schema + a debounced background pass (discover closed epics -> extract themes via a
-- local LLM -> reconcile). No user-facing command ships with this migration — `nimbus pre-mortem`
-- and the `agents.premortem` read brief followed. The discover stage was Jira-only then; it now
-- mines every tracker with an epic in `trackers/registry.ts`: Jira, Linear and monday.com.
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

-- Computer-use session envelopes (S2, browser lane; invariant I35, static D26). One row per
-- session opened by `computer.sessionOpen`. `lane` carries all three lane values even though only
-- `browser` (raw-CDP driver, 2026-08-31) and `terminal` (2026-09-01) have a session gate and a
-- driver; `screen` has neither -- the value set is known now, and widening a CHECK
-- later is a table rebuild. `envelope_json` is the OWNER-APPROVED envelope, verbatim -- lane,
-- the full navigateOrigins/scriptOrigins lists, the action and wall-clock budgets -- never
-- reconstructed from other columns. `tainted_at` is the one-way taint latch: NULL until the first
-- untrusted observation -- a forensic record, not an enforcement mechanism. The envelope's
-- immutability is enforced separately, at construction: `CuSession` deep-freezes the envelope and
-- both origin arrays when the session opens, so origins can never grow and budgets can never rise,
-- independent of this column.
CREATE TABLE IF NOT EXISTS cu_session (
    id            TEXT PRIMARY KEY,
    lane          TEXT NOT NULL CHECK(lane IN ('browser','terminal','screen')),
    envelope_json TEXT NOT NULL,
    opened_at     INTEGER NOT NULL,
    closed_at     INTEGER,
    close_reason  TEXT,
    tainted_at    INTEGER,
    actions_used  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The action stream -- the REPLAY BODY, as distinct from the PERMANENT decision recorded in
-- `audit_log`'s chained `computer.action` rows (I33's own split, reused). `observed_target` (what
-- the classifier read, a gateway-derived FACT) and `model_description` (what the model SAID it was
-- doing, an untrusted CLAIM recorded for forensics only) are separate columns on purpose --
-- collapsing them would destroy the one distinction invariant I35's consent prompt turns on, in
-- the exact record an incident responder reads. `dom_before`/`dom_after` are the browser lane's
-- before/after DOM snapshot; `dom_truncated`/`dom_original_bytes` exist so a clipped snapshot can
-- never be mistaken for a complete one (both NULLed by `[computer_use] snapshot_retention_days`
-- retention -- the audit_log row survives). `screenshot_digest` is the ONLY screenshot-shaped
-- column on either table: a BLAKE3 digest, computed and the source bytes discarded in the same
-- expression -- pixels are NEVER persisted, on any lane, at any point.
CREATE TABLE IF NOT EXISTS cu_action (
    id                 TEXT PRIMARY KEY,
    session_id         TEXT NOT NULL REFERENCES cu_session(id) ON DELETE CASCADE,
    seq                INTEGER NOT NULL,
    kind               TEXT NOT NULL,
    classification     TEXT NOT NULL CHECK(classification IN ('observing','actuating')),
    observed_target    TEXT NOT NULL,
    model_description  TEXT,
    hitl_status        TEXT NOT NULL,
    outcome            TEXT NOT NULL,
    dom_before         TEXT,
    dom_after          TEXT,
    dom_truncated      INTEGER NOT NULL DEFAULT 0 CHECK(dom_truncated IN (0, 1)),
    dom_original_bytes INTEGER,
    screenshot_digest  TEXT,
    timestamp          INTEGER NOT NULL,
    UNIQUE (session_id, seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_cu_action_session ON cu_action(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_cu_action_time ON cu_action(timestamp);

-- V60 -- the overnight agent fleet (invariant I38, static rule D28).
-- Authoritative source: packages/gateway/src/index/fleet-v60-sql.ts
-- V63 additions (subject enumeration, spec § 6) below are sourced from
-- packages/gateway/src/index/fleet-subjects-v63-sql.ts.
--
-- `fleet_job_state` holds ONLY what config cannot. `nimbus.toml`'s [[fleet.job]] blocks stay the
-- source of truth for what a job IS; this table records what HAPPENED to it. Same split as
-- sync/scheduler-state-repository.ts. `backoff_until` is set from `consecutive_failures` by an
-- exponential curve (1 h base, doubling, capped at 24 h) computed in fleet-store.ts, not here.
--
-- V63 (spec § 6) adds the sweep cursor, nullable because a config-named job never sweeps:
--   sweep_kind            -- the SweepKind last enumerated under. If it differs from the job's
--     current configured kind, the cursor is treated as absent and overwritten -- a kind change
--     resets rotation rather than reading a stale cursor against a different subject space.
--   sweep_cursor          -- the last PROCESSED subject KEY, never an ordinal -- an ordinal shifts
--     when a subject is added or removed and would silently skip or repeat subjects.
--   sweep_subjects_total  -- the subject count at the last enumeration; reported by `fleet.list`.
--   sweep_empty_reason    -- the enumerator's reason when the last enumeration was empty, else
--     NULL; an accurately empty sweep is not a failure and must not back off.
-- Written only by `recordSweepEnumeration`/`advanceSweepCursor`, never by
-- `recordJobSuccess`/`recordJobFailure`, which use an explicit `ON CONFLICT ... DO UPDATE SET`
-- column list that leaves these four untouched.
CREATE TABLE IF NOT EXISTS fleet_job_state (
    job_id                TEXT PRIMARY KEY,   -- the [[fleet.job]] `name`
    last_attempt_at       INTEGER,            -- Unix ms; NULL until the job has been tried once
    last_success_at       INTEGER,            -- Unix ms; drives the interval check, NOT last_attempt_at
    consecutive_failures  INTEGER NOT NULL DEFAULT 0,
    backoff_until         INTEGER,            -- Unix ms; the job is not due before this
    last_error            TEXT,
    sweep_kind            TEXT,
    sweep_cursor          TEXT,
    sweep_subjects_total  INTEGER,
    sweep_empty_reason    TEXT
) WITHOUT ROWID;

-- One row per RUN. Deliberately SELF-DESCRIBING: every number a run reported must stay derivable
-- from the row alone, months later, after the config that produced it has been edited. That is why
-- `jobs_in_scope` is persisted rather than recomputed from today's config, and why "not due" is a
-- separate column from "attempted".
--
--     unattempted = jobs_in_scope - jobs_attempted - jobs_skipped_not_due
--
-- Column by column:
--   host_power / host_idle_ms / host_source -- the admission probe, verbatim. `host_source` is
--     'measured' or 'power_only'; 'power_only' means user-idle could NOT be measured on this host
--     (Linux always, headless anything) and the run admitted on power alone. `host_idle_ms` is NULL
--     in that case. A run row therefore never implies an idle check that was not performed.
--   outcome -- 'completed' (the whole scope was worked through), 'yielded' (admission flipped
--     mid-run and the scheduler stopped early -- NOT a failure), 'deferred' (admission refused
--     before any job ran), 'failed'. NULL while the run is still open.
--   jobs_in_scope -- the whole configured set, or 1 for a targeted `nimbus fleet run <job>`.
--   jobs_skipped_not_due -- in scope but outside its interval or inside its backoff. Separate from
--     `jobs_attempted` on purpose: a reader must be able to tell "not scheduled yet, working as
--     configured" from "wanted to run and was stopped short".
--   remote_calls_made -- how many NON-LOCAL synthesis calls this run actually spent, recorded
--     beside the cap it HAD. **No CLI subcommand reads this column today** -- `nimbus fleet` has no
--     per-run view (that is PR 2's digest); it is queryable directly and is I38's PER-RUN
--     budget disclosure. The PER-BRIEF half is `fleetRemoteWithheld`, which
--     `fleet/fleet-invoker.ts` writes onto each brief's `synthesis_json` when the wrapper withheld
--     a remote provider for that job (the wrapper's own door 1 is silent, so the brief alone would
--     read `no_eligible_provider`, indistinguishable from "no provider was configured").
--   remote_call_budget -- the EFFECTIVE cap this run had, not the raw config number. The two
--     differ when `[fleet] allow_remote = false`, where the effective cap is 0 whatever
--     `remote_call_budget` says in nimbus.toml. The budget is PER RUN and is reset at each run
--     boundary; without that reset a configured 5 would have meant five calls for the gateway's
--     entire lifetime.
--   subjects_in_scope / subjects_attempted / subjects_completed -- V63 (spec § 6): a run's SUBJECT
--     accounting, distinct from the job counters above because a sweep job fans out into many
--     subjects per run. A config-named job counts as ONE subject in all three, so the
--     completed/attempted ratio means the same thing whatever mix of job kinds a run carried.
CREATE TABLE IF NOT EXISTS fleet_run (
    id                   TEXT PRIMARY KEY,
    started_at           INTEGER NOT NULL,
    ended_at             INTEGER,
    host_power           TEXT NOT NULL CHECK (host_power IN ('ac','battery','unknown')),
    host_idle_ms         INTEGER,
    host_source          TEXT NOT NULL CHECK (host_source IN ('measured','power_only')),
    outcome              TEXT CHECK (outcome IN ('completed','yielded','deferred','failed')),
    jobs_in_scope        INTEGER NOT NULL DEFAULT 0,
    jobs_attempted       INTEGER NOT NULL DEFAULT 0,
    jobs_completed       INTEGER NOT NULL DEFAULT 0,
    jobs_skipped_not_due INTEGER NOT NULL DEFAULT 0,
    remote_calls_made    INTEGER NOT NULL DEFAULT 0,
    remote_call_budget   INTEGER NOT NULL DEFAULT 0,
    subjects_in_scope    INTEGER NOT NULL DEFAULT 0,
    subjects_attempted   INTEGER NOT NULL DEFAULT 0,
    subjects_completed   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- The precomputed brief itself. `run_id`'s cascade is LIVE, not decorative: index/local-index.ts
-- runs `PRAGMA foreign_keys = ON`, and a cascade written against a database that never enabled them
-- is a silent no-op that leaves orphans forever. `expires_at` is enforced on the READ path
-- (fleet-store.ts filters `expires_at > now` in listBriefs/getBrief) as well as by the retention
-- prune -- a read surface that still returned an expired brief would make retention a lie. The
-- physical delete runs at GATEWAY BOOT (platform/assemble/fleet-boot.ts's assembleFleetRuntime) and again at
-- the END OF EVERY RUN (FleetScheduler's `close`, on every exit path including `deferred`, since
-- every exit opened a row), never on a timer of its own. The boot pass runs UNCONDITIONALLY -- with
-- the fleet disabled, and even when [fleet] failed to parse -- because rows written while it was
-- enabled exist either way. `pruneRuns` runs FIRST in both places and the cascade takes each run's
-- briefs with it, which is what stops fleet_run growing a row per 60-second tick: openRun happens
-- before the admission check, so an enabled fleet writes one row per tick whether or not a job ran,
-- and waiting for a restart to collect them meant ~43,000 rows on a gateway up a month. Org policy's `retentionMinDays` can RAISE `[fleet] retention_days` but
-- never lower it, and the floor is applied before the scheduler stamps `expires_at`, not only to
-- the prune -- flooring only the prune would leave an org-mandated 30-day brief marked to expire
-- in 7 and deleted by the next pass.
-- `brief_markdown` is nullable: a job can complete with findings and no synthesised body.
--
-- `subject_key` (V63, spec § 6) was added by REBUILDING this table -- SQLite cannot add a
-- `NOT NULL` column without a default, and a default would write a placeholder into history.
-- Backfilled to `job_id`, which is true history rather than a placeholder: for a config-named job
-- the subject IS the job. The rebuild keeps the `run_id ... ON DELETE CASCADE` above -- a rebuild
-- is exactly where that cascade would silently disappear -- and all four indexes are recreated
-- after the rename, with `idx_fleet_brief_job` REDEFINED to `(job_id, subject_key, created_at DESC)`
-- -- `subject_key` FOLLOWS `job_id` rather than leading, so the index still serves a job-scoped
-- query -- and a new
-- `idx_fleet_brief_subject` added so `nimbus fleet briefs --subject <key>` without `--job` -- a
-- legitimate cross-job question, since two jobs can sweep the same subject -- is not a table scan.
CREATE TABLE IF NOT EXISTS fleet_brief (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES fleet_run(id) ON DELETE CASCADE,
    job_id         TEXT NOT NULL,
    subject_key    TEXT NOT NULL,   -- V63; backfilled to job_id for every pre-V63 row
    agent_method   TEXT NOT NULL,   -- e.g. "agents.catchup"
    brief_markdown TEXT,
    findings_json  TEXT NOT NULL,
    synthesis_json TEXT,            -- the SynthesisAttempt provenance; see remote_calls_made
                                    -- above for why it does NOT disclose budget exhaustion
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_fleet_brief_run ON fleet_brief (run_id);
CREATE INDEX IF NOT EXISTS idx_fleet_brief_job ON fleet_brief (job_id, subject_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_brief_subject ON fleet_brief (subject_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fleet_brief_expires ON fleet_brief (expires_at);
CREATE INDEX IF NOT EXISTS idx_fleet_run_started ON fleet_run (started_at DESC);

-- V61 -- saved (persisted) generated tools (invariant I40, static rule D29(d)). The save gate
-- (`nimbus tool save`) writes the row; the live Ed25519 signature is re-verified at boot, at
-- registry load, and immediately before every spawn (`nimbus tool run`), and revocation drops the
-- row. Since 2026-11-18 the model can call a saved tool the owner listed (I60).
-- Authoritative source: packages/gateway/src/index/generated-tool-v61-sql.ts
--
-- The row governs EXISTENCE; disk plus signature govern CONTENT. A `saved/<toolId>` directory on
-- disk with no row here is an orphan and is swept at boot, never adopted, because a valid
-- signature proves an artifact was approved ONCE, not that it is approved NOW.
CREATE TABLE IF NOT EXISTS generated_tool (
    tool_id         TEXT PRIMARY KEY,
    tool_name       TEXT NOT NULL,
    description     TEXT NOT NULL,
    artifact_json   TEXT NOT NULL,   -- the canonical bytes that were signed, stored VERBATIM so
                                      -- verification never has to re-canonicalise
    artifact_digest TEXT NOT NULL,
    signature       TEXT NOT NULL,
    pubkey          TEXT NOT NULL,   -- PER ROW: a Vault key rotation then reads as the disclosed
                                      -- pubkey_rotated reason rather than masquerading as tamper
    approved_at     INTEGER NOT NULL,
    saved_at        INTEGER NOT NULL,
    last_loaded_at  INTEGER,
    disabled_reason TEXT             -- a SavedToolDisabledReason, or NULL when healthy
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_generated_tool_healthy
    ON generated_tool (tool_id) WHERE disabled_reason IS NULL;

-- V64 -- the on-call pushed brief (PR 1 of 3, 2026-10-02). Gated by [oncall.push] (default off).
-- Authoritative source: packages/gateway/src/index/oncall-push-v64-sql.ts
-- Only oncall-push/push-store.ts names either table.
--
-- `incident_id` is the PRIMARY KEY on purpose: one brief per incident, so the table itself is the
-- dedup and no time cursor exists to drift. A failed assembly is stored (status 'failed' plus a
-- failure_code) rather than dropped, and `nimbus oncall pushed <id> --retry` re-assembles it.
-- Retention (`[oncall.push] retention_days`, default 90) prunes by created_at; a GDPR purge does
-- NOT sweep this table.
CREATE TABLE IF NOT EXISTS pushed_brief (
    incident_id    TEXT PRIMARY KEY,
    session_id     TEXT,
    status         TEXT NOT NULL CHECK (status IN ('ok','failed')),
    failure_code   TEXT,
    brief_markdown TEXT,
    brief_json     TEXT,
    created_at     INTEGER NOT NULL,
    delivery_json  TEXT NOT NULL DEFAULT '{}',
    retried_at     INTEGER
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_pushed_brief_created_at ON pushed_brief (created_at);

-- Singleton: holds the boot-reconciled `enabled_at`, the floor (minus a 5-minute grace) below
-- which an incident is never pushed, so enabling never backfills history.
CREATE TABLE IF NOT EXISTS oncall_push_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    enabled_at INTEGER NOT NULL
);

-- V65 -- owner-approved grants for user MCP servers (2026-10-06). Additive columns on the V11
-- `user_mcp_connector` table; defaults keep every existing row at deny-all.
-- Authoritative source: packages/gateway/src/index/user-mcp-grants-v65-sql.ts
-- `read_paths_json` / `net_hosts_json` are JSON string arrays that become the spawn manifest's
-- filesystem.read / network; `model_access` (set by `--model`) is read by
-- the engine agent's tool offer (`listModelAccessibleUserMcpIds`): only those servers' tools are
-- offered to the model, and only on the local owner's turns.
ALTER TABLE user_mcp_connector ADD COLUMN read_paths_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE user_mcp_connector ADD COLUMN net_hosts_json  TEXT NOT NULL DEFAULT '[]';
ALTER TABLE user_mcp_connector ADD COLUMN model_access    INTEGER NOT NULL DEFAULT 0;

-- V98 -- the directories a user MCP server may WRITE beneath (Phase 28 AD5b-2, 2026-11-15; I15).
-- Authoritative source: packages/gateway/src/index/user-mcp-write-v98-sql.ts
-- A JSON array of canonical directory paths (at most four), approved by a person at registration
-- (`nimbus connector add --mcp ... --write <dir>`) and checked again at every spawn. Written once,
-- by `insertUserMcpConnector` (a registration has no update path). The default keeps every
-- existing row at no write directory; the runner guards the ALTER with a column probe.
ALTER TABLE user_mcp_connector ADD COLUMN write_paths_json TEXT NOT NULL DEFAULT '[]';

-- V66 -- extension tree digest (2026-10-11). Additive column on the V10 `extension` table.
-- Authoritative source: packages/gateway/src/index/extension-tree-digest-v66-sql.ts
-- SHA-256 over every file under `install_path` (packages/gateway/src/extensions/tree-digest.ts),
-- computed at install and after an owner-approved auto-update or downgrade swap. NULL for rows
-- that predate V66, and cleared to NULL by any version change that did not recompute it (crash
-- recovery included); `nimbus extension rehash <id>` adopts the bytes on disk, behind the same
-- owner approval as an install. The extension runtime verifies it before
-- every spawn.
ALTER TABLE extension ADD COLUMN tree_digest TEXT;

-- V67 -- the MCP capture sink queue (I28). One row per capture an MCP client submitted through
-- mcp-sink/capture-gate.ts. kind is note|decision|term|link; a note is live|revoked, every other
-- kind proposed|accepted|rejected|revoked (CHECK). revoke sets state = 'revoked' and decided_at,
-- clears payload_json and item_id, and leaves every other column unchanged; the CHECK enforces only
-- the payload_json half. Only mcp-sink/capture-store.ts
-- names the table (static D32(a)).
-- Authoritative source: packages/gateway/src/index/capture-v67-sql.ts
CREATE TABLE IF NOT EXISTS capture (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL CHECK(kind IN ('note','decision','term','link')),
    state         TEXT NOT NULL CHECK(state IN ('live','proposed','accepted','rejected','revoked')),
    item_id       TEXT,
    payload_json  TEXT,
    payload_bytes INTEGER NOT NULL,
    client_label  TEXT,
    session_id    TEXT NOT NULL,
    native_ref    TEXT,
    created_at    INTEGER NOT NULL,
    decided_at    INTEGER,
    CHECK (
      (kind = 'note' AND state IN ('live','revoked'))
      OR (kind <> 'note' AND state IN ('proposed','accepted','rejected','revoked'))
    ),
    CHECK ((state = 'revoked') = (payload_json IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_capture_state_created ON capture(state, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capture_created ON capture(created_at);
CREATE INDEX IF NOT EXISTS idx_capture_item_id ON capture(item_id) WHERE item_id IS NOT NULL;

-- V99 -- where a proposer label came from (Phase 28 AD7a, 2026-11-15; D-AD-13).
-- Authoritative source: packages/gateway/src/index/capture-label-source-v99-sql.ts
-- `declared` is the MCP client's own `clientInfo.name`; `kit` is the `--agent <name>` value of the
-- server entry that started `nimbus mcp-server`. Both are the connecting process's claim: shown as
-- UNVERIFIED and read by no decision. The default keeps every earlier row at `declared`; the
-- runner guards the ALTER with a column probe.
ALTER TABLE capture ADD COLUMN label_source TEXT NOT NULL DEFAULT 'declared'
  CHECK (label_source IN ('declared', 'kit'));

-- V68 -- capture provenance (I28, PR 2). decision_record.extraction_source and
-- glossary_term.definition_source admit 'agent'; both tables gain a nullable capture_id (above).
-- Both are REBUILT (SQLite cannot widen a CHECK); decision_evidence is held aside and restored
-- because decision_record is its FK parent. Seeds graph_relation_type rows captured_relates_to,
-- captured_fixes, captured_caused_by, captured_supersedes, captured_documents (all directed).
-- Authoritative source: packages/gateway/src/index/capture-native-v68-sql.ts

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

-- V72 -- extension run-grant credentials (2026-10-19; Readwise unbundling, gateway PR 2). One canonical,
-- key-sorted JSON object per grant: credential name -> { env, vaultKey }, resolved at approval (a
-- continuity binding's legacy Vault key, else `ext.<serviceId>.<name>`). Names and Vault keys only --
-- never a value. A pre-V72 grant reads '{}', the same as an extension declaring no credentials.
-- Authoritative source: packages/gateway/src/index/extension-run-grant-credentials-v72-sql.ts
ALTER TABLE extension_run_grant ADD COLUMN credentials_json TEXT NOT NULL DEFAULT '{}';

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

-- V75 -- glossary_term.definition_local (2026-10-25; role packs P2, PR 2b, spec § 7.1).
-- 1 when the stored definition was written while a non-remote-eligible source type contributed to the
-- term; it pins the term's search copy to `nimbus:glossary_term_local` until the definition itself is
-- rewritten (a statistics refresh never clears it). Existing rows default to 0: every earlier
-- definition was mined from built-in, remote-eligible sources.
-- Authoritative source: packages/gateway/src/index/glossary-definition-local-v75-sql.ts
ALTER TABLE glossary_term ADD COLUMN definition_local INTEGER NOT NULL DEFAULT 0
    CHECK (definition_local IN (0,1));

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

-- V106 -- `incident_proposal.executed_at_ms`: the stable time an action finished running (2026-11-23;
-- `nimbus incident undo` with no id). Set once by `finishProposal` when a claimed proposal becomes
-- `executed`; NULL for a proposal that never ran and for an executed row from before V106 that was
-- already undone. Backfilled from `updated_at_ms` for executed rows with no undo. Written only by
-- `incident/proposal-store.ts` (static D46(c)). Authoritative source:
-- packages/gateway/src/index/incident-executed-at-v106-sql.ts
ALTER TABLE incident_proposal ADD COLUMN executed_at_ms INTEGER;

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

-- V82 -- the rate state of the observation warning (2026-11-03; quality layer PR 6b-3).
-- At most one notification per extension and version per 24 hours. Cascades with `extension`.
CREATE TABLE extension_observation_notice (
  extension_id TEXT NOT NULL REFERENCES extension(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  last_notified_at INTEGER NOT NULL,
  PRIMARY KEY (extension_id, version)
);

-- V83 -- the owner's opt-in for model connector writes (2026-11-04; Phase 9.7 PR A4).
-- One row per connector service the owner enabled; absent = no write of that service is offered
-- to the model. max_wave is the widest migration wave offered (2, 3 or 4). Written only behind
-- the HITL-gated connector.writes.enable approval; removing a row only narrows.
CREATE TABLE connector_write_enablement (
  service TEXT PRIMARY KEY,
  max_wave INTEGER NOT NULL CHECK (max_wave IN (2, 3, 4)),
  enabled_at INTEGER NOT NULL,
  -- V84 (2026-11-05; Phase 9.7 PR B0a): the tool ids the owner approved by name, a sorted JSON
  -- array. The model is offered a row only when its tool id is here (checked at listing and per
  -- call); a pre-V84 row gets '[]' and offers nothing until the owner re-enables the service.
  approved_tool_ids TEXT NOT NULL DEFAULT '[]'
);
```

**SQLite write boundary.** Every production write goes through `dbRun` / `dbExec` / `dbStmtRun` in `packages/gateway/src/db/write.ts` (invariant `I14`). The wrappers translate `SQLITE_FULL` into a typed `DiskFullError`; the static-audit gate `D12` (`bun run audit:invariants`) fails the build on any direct `db.run(` / `db.exec(` outside the wrapper.

## V101 — signed workflow import provenance and the replay floor (S4 workflow import, I59, 2026-11-16)

Authoritative source: `packages/gateway/src/index/workflow-import-v101-sql.ts`. V100 is incident records (IC3); V101 chains after it. Written ONLY by `automation/workflow-import-store.ts` (static D50(a)), whose `recordImport` is called only by `automation/workflow-import.ts` inside the import's one transaction. Every store function checks `user_version >= 101`, so `workflow list` works on an older database. Re-runnable (`CREATE ... IF NOT EXISTS` only); no backfill.

```sql
CREATE TABLE IF NOT EXISTS workflow_import (
  signer_fingerprint TEXT NOT NULL,           -- 32 hex: the first 32 of SHA-256 of the signer's public key
  bundle_name        TEXT NOT NULL,
  issued_at          INTEGER NOT NULL,        -- the replay floor: only ever raised (the exporter's clock)
  bundle_sha256      TEXT NOT NULL,           -- SHA-256 of the canonical signed body
  steps_sha256       TEXT NOT NULL,           -- workflowStepsSha256 of what was stored (the hash rules and runs use)
  signer_pubkey      TEXT NOT NULL,           -- base64, for display
  author_label       TEXT,                    -- UNVERIFIED text the bundle wrote about itself, at most 64 characters
  workflow_id        TEXT NOT NULL,           -- the workflow row it produced; NO foreign key (the floor outlives it)
  imported_at        INTEGER NOT NULL,
  import_count       INTEGER NOT NULL DEFAULT 1,
  approval_audit_id  INTEGER NOT NULL,        -- the audit row of the owner's `workflow.import` approval
  import_seq         INTEGER NOT NULL DEFAULT 0, -- transaction order of the last import that wrote the row (MAX + 1 on every insert and update)
  PRIMARY KEY (signer_fingerprint, bundle_name),
  CHECK (length(signer_fingerprint) = 32),
  CHECK (length(steps_sha256) = 64 AND length(bundle_sha256) = 64)
);
CREATE INDEX IF NOT EXISTS workflow_import_workflow ON workflow_import (workflow_id);
CREATE INDEX IF NOT EXISTS workflow_import_name ON workflow_import (bundle_name);
```

Why a table and not columns on `workflow`: the replay floor must survive `workflow.delete`; `workflow` is read by the runner, the scheduler, standing-rule derivation and approval learning, and a provenance column there would let every one of those reads drift; and a separate table keeps "nothing in the rule or run path reads provenance" greppable (static D50(d)). `workflow list` derives a `source` per workflow at read time, for the owner's own `cli` or `ui` connection only: `imported from <fp12>` (the newest row by `import_seq DESC`, the transaction order of imports, never the clock or the rowid an upsert keeps, whose `steps_sha256` equals the current content hash), `imported from <fp12>, edited since` (a different hash) or `local`. The label is a hash comparison and never an authority. The table holds no connector data, so `nimbus data delete`, `connector remove` and `data export` leave it alone.

## V100 — incident records and their versions (Phase 10 IC3, 2026-11-16)

Authoritative source: `packages/gateway/src/index/incident-record-v100-sql.ts`. V97 to V99 are the agent door (`connector_write_door_approval`, the `capture` rebuild, `capture.label_source`); V100 chains after them. Written ONLY by `incident/incident-store.ts` (static D46(d)); the records of an erased service, with their versions and the pushed briefs built from them, are deleted by `incident/incident-erasure.ts` in the eraser's own transaction. Re-runnable (`CREATE ... IF NOT EXISTS` only); no backfill: the next engine pass, or `nimbus incident show`, assembles.

```sql
CREATE TABLE IF NOT EXISTS incident_record (
  id               TEXT PRIMARY KEY,           -- 'inc_' + the first 16 hex of SHA-256(trigger_item_id): stable across a re-assembly
  trigger_item_id  TEXT NOT NULL UNIQUE,       -- the trigger item: one record per item (a collision is a hard error)
  trigger_service  TEXT NOT NULL,              -- pagerduty | jira | sentry | montecarlo | bigeye | prometheus | grafana | datadog | cloudwatch (no CHECK: SQLite cannot alter one)
  trigger_type     TEXT NOT NULL,
  service          TEXT,                       -- the bound Nimbus service, NULL when unbound
  title            TEXT NOT NULL,              -- capped, single-lined
  severity         TEXT,                       -- the NORMALISED label (sev1, p1, fatal); Bigeye has none
  opened_at_ms     INTEGER,                    -- the source's own open time; NULL when it records none (Bigeye)
  status           TEXT NOT NULL CHECK (status IN ('open', 'closed', 'unknown')),
  version          INTEGER NOT NULL CHECK (version >= 1),
  assembled_at_ms  INTEGER NOT NULL,           -- when the stored version's content was assembled
  checked_at_ms    INTEGER NOT NULL,           -- when the engine last re-assembled it, changed or not
  record_sha256    TEXT NOT NULL,              -- the hash of the factual core (version, assembly time, freshness excluded)
  cited_services   TEXT NOT NULL,              -- a sorted JSON array of the services whose items the record cites (erasure)
  record_json      TEXT NOT NULL CHECK (length(CAST(record_json AS BLOB)) <= 131072),
  markdown         TEXT NOT NULL CHECK (length(CAST(markdown AS BLOB)) <= 131072)
);
CREATE INDEX IF NOT EXISTS incident_record_open      ON incident_record (status, opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_service   ON incident_record (service, opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_opened    ON incident_record (opened_at_ms DESC, id);
CREATE INDEX IF NOT EXISTS incident_record_retention ON incident_record (opened_at_ms, assembled_at_ms);
CREATE INDEX IF NOT EXISTS incident_record_checked   ON incident_record (status, checked_at_ms, id);
CREATE TABLE IF NOT EXISTS incident_record_version (
  record_id       TEXT NOT NULL REFERENCES incident_record(id) ON DELETE CASCADE,
  version         INTEGER NOT NULL CHECK (version >= 1),
  assembled_at_ms INTEGER NOT NULL,
  record_sha256   TEXT NOT NULL,
  cited_services  TEXT NOT NULL,
  record_json     TEXT NOT NULL CHECK (length(CAST(record_json AS BLOB)) <= 131072),
  PRIMARY KEY (record_id, version)
) WITHOUT ROWID;
```

Why the shape: there is NO foreign key to `item` (an upstream deletion must not erase the record that says the incident existed, as for `item_history`); every list query orders `opened_at_ms DESC, id` and each index ends in `id`, so SQLite sorts NULL last with no temporary B-tree (the migration test asserts the plans); the retention predicate is written as two arms (`opened_at_ms IS NOT NULL AND opened_at_ms < ?` OR `opened_at_ms IS NULL AND assembled_at_ms < ?`), never a `COALESCE`, which defeats the index; the engine's refresh selection reads `incident_record_checked` once per status, since an `IN (...)` of two statuses needs a sort; version N's `record_json` is immutable once written, the version table keeps no Markdown (re-rendered by the same pure renderer), and the store deletes versions itself before the record because `PRAGMA foreign_keys` is set per connection and the cascade is only a backstop. A pushed brief is tied to a record by `pushed_brief.incident_id = incident_record.trigger_item_id` (the V64 primary key), so the push needs no schema change.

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

## V120 — the item author index (2026-12-22)

Authoritative source: `packages/gateway/src/index/item-author-v120-sql.ts` (`simpleStep(119, 120, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE INDEX IF NOT EXISTS idx_item_author_id ON item(author_id) WHERE author_id IS NOT NULL;
```

`people.get`'s item count (`people/person-store.ts`), the person linker's re-point (`people/linker.ts`) and prune's referenced-author list (`people/prune.ts`) each scanned all of `item`. Partial, because most items have no author; SQLite uses it for `author_id = ?`, which implies `author_id IS NOT NULL`. No backfill: `CREATE INDEX` builds it from existing rows.

## V119 — the customer-data guard tables (Phase 12 Wave 5, slice 1, 2026-12-21)

Authoritative source: `packages/gateway/src/index/guard-v119-sql.ts` (`simpleStep(118, 119, …)` in `index/migrations/steps-v114-plus.ts`). The per-install fingerprint salt is a Vault item, `guard.fingerprint.salt` (`guard/guard-salt.ts`, `ensureGuardSalt`, resolved by `bootGuard` after the index is opened, so a newer index is refused first, and held as `PlatformServices.guardSalt`).

- `guard_fp(hash BLOB, kind TEXT CHECK (kind IN ('email','phone','name','text')), item_id TEXT, PRIMARY KEY (hash, kind, item_id)) WITHOUT ROWID` plus `guard_fp_item(item_id)`: salted fingerprints of customer data found in an item, never the value. Every email, phone and name; text runs only as their winnowed subset (window 4, `guard/winnow.ts`).
- `guard_common(hash BLOB PRIMARY KEY)`: fingerprints too common to mean anything.
- `guard_reveal(item_id TEXT PRIMARY KEY, expires_at INTEGER, revealed_at INTEGER)`: the owner's time-boxed reveal of one item. There is no `revealed_by`: the only approver is the local owner, and the `guard.reveal` audit row records the approval.
- `guard_allow(repo_key TEXT PRIMARY KEY, expires_at INTEGER)`: the owner's time-boxed allowance for one repository key.
- `guard_own_address(address TEXT PRIMARY KEY, source TEXT)`: the owner's own addresses.
- `guard_meta(key TEXT PRIMARY KEY, value TEXT)`: bookkeeping. Keys: `built_at`, `salt_id`, `algo_version` and the counts `count_marked`, `count_email`, `count_phone`, `count_name`, `count_text` (written by a completed rebuild); `stale` (a failed refresh); and, while a rebuild runs or after it stopped, `rebuild_in_progress`, `rebuild_cursor`, `rebuild_salt_id`, `rebuild_algo_version` and `rebuild_count_*`.

No table has a foreign key to `item`; the delete paths clean up. Slice 1 writes `guard_fp` and `guard_common` (the item write path, the rebuild, the own-address refresh; the item delete paths and `nimbus data delete` remove `guard_fp` rows), `guard_own_address` (Gmail sync) and `guard_meta` (the rebuild and a failed refresh); it reads `guard_own_address` and `guard_meta` (boot, `guard.status`) and counts unexpired `guard_reveal` rows for `guard.status`. Slice 2 writes and reads `guard_reveal` (`guard.reveal`, the masker) and reads `guard_fp` and `guard_common` (the masker, `guard/mask.ts`). Slice 3 reads them for the commit check too (`guard.checkStaged`), writes `guard_allow` only after the owner approves `guard.allow` (`guard.allowCommit`), and deletes it when a commit spends it or it is found expired (`guard.consumeAllow`); the set of match keys an allowance covers is kept in the gateway's memory, not in this table.

## V118 — the policy freeze flag (Phase 12 Wave 5, `nimbus panic`, 2026-12-21)

Authoritative source: `packages/gateway/src/index/policy-freeze-v118-sql.ts` (`migrateIndexedV117ToV118` in `index/migrations/column-steps.ts`, registered in `steps-v114-plus.ts`).

```sql
ALTER TABLE policy_anchor_pin ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1));
```

- **What it means.** `frozen = 1` after the owner ran `nimbus policy freeze` on this peer because the pinned anchor may be in someone else's hands. While it is 1 the gate keeps enforcing the last valid policy (also after a restart: `rehydrate()` verifies the persisted copy against the still-pinned key) and every policy ingestion path refuses an update, whatever key signed it (I22).
- **Who writes it.** Only `policy/policy-store.ts`: `setFrozen` sets it; `pinAnchorPubkey` (so `nimbus policy trust <newKey>`) writes 0, which is the unfreeze. Deleting the pin is never the freeze: an empty pin boots ungoverned.
- **Re-runnable.** SQLite has no `ADD COLUMN IF NOT EXISTS`, so the `ALTER` is guarded by a `PRAGMA table_info` probe. No backfill: the default gives every existing pin 0.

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

- **A derived projection.** One row per Snyk, Semgrep, SonarQube, Wiz, Trivy or GitGuardian scanner item, keyed by the item's `id`, written only by `security/findings/finding-store.ts` from the item upsert and delete hook. The item index stays the source of truth.
- **Normalized next to raw.** `severity` and `status` hold the normalized values; `raw_severity` and `raw_status` keep the source's own words. `package` is `ecosystem:name`, NULL for a finding that is not about a package. `dedupe_key` is set for code, misconfiguration and secret findings only.
- **No foreign key.** A finding row is deleted by the store when its item is deleted (the item hook, `nimbus data delete`, connector removal).
- **Backfill at boot.** The migration creates the tables empty; `backfillSecurityFindings` fills them once (the `_meta` marker `security_findings_backfilled`), stamping each row with its item's own `synced_at`.

## V115 — session titles and pins (Phase 8.5, 2026-12-06)

Authoritative source: `packages/gateway/src/index/session-meta-v115-sql.ts` (`simpleStep(114, 115, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE TABLE IF NOT EXISTS session_meta (
  session_id  TEXT PRIMARY KEY,
  title       TEXT,
  pinned_at   INTEGER,
  updated_at  INTEGER NOT NULL
);
```

- **Why a table of its own.** A session exists only as a `session_id` on `session_memory` chunks (V10); a title is per session, not per chunk. One row per titled or pinned session; the store deletes a row that has neither.
- **No foreign key.** `session_memory` has no session row to point at. The store keeps the two consistent: `deleteSession` and the no-id clear delete labels in the same transaction as the chunks, and the TTL prune deletes unpinned labels with no chunks left.
- **A pin is retention.** `pinned_at IS NOT NULL` excludes the session's chunks from the `[session] memory_ttl_hours` prune and from a no-id clear.
- **No backfill.** A new, empty table.

## V114 — the audit decision index (Phase 8.5, consent history, 2026-12-04)

Authoritative source: `packages/gateway/src/index/audit-decision-v114-sql.ts` (`simpleStep(113, 114, …)` in `index/migrations/steps-v114-plus.ts`).

```sql
CREATE INDEX IF NOT EXISTS idx_audit_log_decision ON audit_log(id)
  WHERE hitl_status IN ('approved','rejected','standing_approved');
```

- **Why partial.** `audit.consentHistory` reads the newest decided rows in `id` order. A partial index on `id` is read in order, stops at the page limit, and holds only decided rows, so a page costs the same whatever share of the table is decided. A composite `(hitl_status, id)` index cannot serve `IN (...)` with `ORDER BY id DESC` in order. The read's query repeats the `IN` term byte for byte so SQLite can prove the index applies.
- **Write cost.** Only a decided row adds an index entry. `not_required` rows, the bulk of the table, add none.
- **No backfill.** No table or column changes. Building the index reads `audit_log` once at upgrade, in the step's transaction.
- **Later rebuilds keep it.** V87's table rebuild snapshots every index of `audit_log` and re-creates it verbatim.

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

## V110 — cost line consumed quantity and priced flag (Phase 7, the Cost Pack, slice 8, 2026-11-28)

Authoritative source: `packages/gateway/src/index/cost-line-quantity-v110-sql.ts` (the step is `migrateIndexedV109ToV110` in `index/migrations/column-steps.ts`, which reads the columns once and adds only the missing ones, so it is re-runnable).

```sql
ALTER TABLE cost_line ADD COLUMN consumed_quantity REAL;   -- FOCUS ConsumedQuantity; a measure, not in the grain
ALTER TABLE cost_line ADD COLUMN consumed_unit TEXT CHECK (consumed_unit IS NULL OR length(consumed_unit) BETWEEN 1 AND 32);
ALTER TABLE cost_line ADD COLUMN priced INTEGER NOT NULL DEFAULT 1 CHECK (priced IN (0, 1));
```

No backfill: a line from before V110 is priced and has no quantity. A `priced = 0` line (a CI source with no owner-set rate) has `billed_cost` 0 and `effective_cost` NULL (the store refuses anything else), and the cost views name its quantity as unpriced instead of adding it to a money total. Written only by `finops/cost-line-store.ts` (D24 `cost-line-confined`).

## V109 — cost lines (Phase 7, the Cost Pack, 2026-11-26)

Authoritative source: `packages/gateway/src/index/cost-line-v109-sql.ts`. One normalised, FOCUS-shaped DAILY cost line per (source, provider, billing account, billing period, charge day, grain); `grain_hash` is SHA-256 of the canonical JSON of (sub-account, service, region, resource-or-sku, charge category, currency, sorted tags, repo, workflow, model). Both tables are written only by `finops/cost-line-store.ts` (static D24 rule `cost-line-confined`): `nimbus cost import` replaces, per (source, provider, billing account, billing period), every stored line on exactly the charge days the file contains, and records the accepted import in `cost_import` in the same transaction; an import whose id `cost_import` already holds writes nothing (so replaying an older export never overwrites a later restatement). Lines are deleted by `connector remove` and `nimbus data delete` (by source, with that source's `cost_import` rows), `nimbus cost import --remove <importId>` (its lines and its `cost_import` row, so it can be imported again), and pruned by `[finops] retain_days` (the prune keeps the `cost_import` rows, so a replay of a pruned export stays a no-op). Not the `item` table, never embedded, never full-text indexed. No foreign key, no trigger, no backfill; re-runnable. Chains after V108.

```sql
CREATE TABLE IF NOT EXISTS cost_line (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,              -- 'focus' for a file import, else the connector service id
  provider TEXT NOT NULL,            -- aws | azure | gcp | github | openai | anthropic | ...
  billing_account_id TEXT NOT NULL,
  billing_period TEXT NOT NULL,      -- YYYY-MM
  charge_day TEXT NOT NULL,          -- YYYY-MM-DD (UTC day of ChargePeriodStart)
  sub_account_id TEXT, sub_account_name TEXT,
  service_name TEXT NOT NULL, service_category TEXT, region_id TEXT,
  resource_id TEXT, resource_name TEXT, sku_id TEXT,
  charge_category TEXT NOT NULL,     -- usage | purchase | tax | credit | adjustment
  billed_cost REAL NOT NULL, effective_cost REAL,
  currency TEXT NOT NULL,            -- amounts are never summed across currencies
  tags_json TEXT NOT NULL,           -- sorted string map
  repo TEXT, workflow TEXT, model TEXT,
  import_id TEXT NOT NULL,
  grain_hash TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_line_grain ON cost_line (source, provider, billing_account_id, billing_period, charge_day, grain_hash);
CREATE INDEX IF NOT EXISTS cost_line_source_day ON cost_line (source, charge_day);
CREATE INDEX IF NOT EXISTS cost_line_source_account_day ON cost_line (source, provider, sub_account_id, charge_day);

-- The import ledger: one row per accepted import.
CREATE TABLE IF NOT EXISTS cost_import (
  import_id TEXT PRIMARY KEY,        -- focus:<16 hex>, the file's content hash
  source TEXT NOT NULL,              -- 'focus'
  provider TEXT NOT NULL,            -- the accepted lines' providers, sorted and comma-joined
  file_sha256 TEXT NOT NULL,         -- 64 hex
  imported_at INTEGER NOT NULL       -- epoch ms of the (last) accepted import
);
```

(The DDL file also carries length and value CHECKs on `source`, `provider`, `billing_period`, `charge_day`, `charge_category`, `currency`, `tags_json`, `import_id` and `file_sha256`.)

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

## V107 — long-term episodic memory (Phase 10, owner ruling OR-S4-MEM, I61, 2026-11-23)

Authoritative source: `packages/gateway/src/index/episodic-memory-v107-sql.ts`. Written and read ONLY by `memory/episodic-store.ts` (static D52(a)). No foreign key, no trigger, no backfill; re-runnable. Chains after V106.

```sql
CREATE TABLE IF NOT EXISTS episodic_pending_turn (   -- the owner's message and the final answer, until summarised
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 200),
  owner_text TEXT NOT NULL,
  answer_text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodic_pending_session ON episodic_pending_turn(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_episodic_pending_created ON episodic_pending_turn(created_at);
CREATE TABLE IF NOT EXISTS episodic_memory (          -- one summary per ended session
  id TEXT PRIMARY KEY,                                -- mem_ + 16 hex
  session_id TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 4000),
  turn_count INTEGER NOT NULL CHECK (turn_count >= 1),
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  embedding BLOB                                      -- 384 float32 from the LOCAL embedder, NULL when none
);
CREATE INDEX IF NOT EXISTS idx_episodic_memory_created ON episodic_memory(created_at);
```

## V102 — the incident remediation proposals (Phase 10 IC5a, 2026-11-17)

Authoritative source: `packages/gateway/src/index/incident-proposal-v102-sql.ts`. It follows V101, the signed workflow import (above), and adds the two tables below. Re-runnable (`CREATE ... IF NOT EXISTS` only); no backfill. NO foreign key to `incident_record`, by design: a pruned record must not erase the fact that Nimbus acted. An OWNER erasure (`connector remove`, `nimbus data delete`) deletes the proposals of the records it erases (`incident/incident-erasure.ts`); retention pruning keeps them. Written ONLY by `incident/proposal-store.ts` (static D46(c)).

```sql
CREATE TABLE IF NOT EXISTS incident_proposal (
  id              TEXT PRIMARY KEY,   -- 'prp_' + 16 hex of SHA-256(record id, kind, tool id, canonical input): version-independent
  record_id       TEXT NOT NULL,      -- the incident_record it was derived for
  record_version  INTEGER NOT NULL CHECK (record_version >= 1),   -- the record version it was last derived from
  kind            TEXT NOT NULL,      -- rollback_deploy | repeat_last | acknowledge | close
  tool_id         TEXT NOT NULL,      -- the connector write tool (a row of the write table)
  input_json      TEXT NOT NULL CHECK (length(CAST(input_json AS BLOB)) <= 8192),    -- the exact tool input the action is built from
  evidence_json   TEXT NOT NULL CHECK (length(CAST(evidence_json AS BLOB)) <= 16384), -- item ids, the rule, blast radius, confidence terms, dry-run line
  confidence      INTEGER CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 100)),  -- NULL: not scored (acknowledge, close)
  reversibility   TEXT NOT NULL CHECK (reversibility IN ('reversible', 'irreversible', 'unknown')), -- the DECLARED class
  status          TEXT NOT NULL CHECK (status IN ('proposed', 'executing', 'executed', 'failed', 'denied', 'expired', 'superseded')),
  created_at_ms   INTEGER NOT NULL,
  expires_at_ms   INTEGER NOT NULL,   -- created + 2 hours (TTL)
  updated_at_ms   INTEGER NOT NULL,
  action_id       TEXT UNIQUE,        -- 'act_' + 16 hex, minted at the claim; what `nimbus incident undo` takes
  captured_json   TEXT CHECK (captured_json IS NULL OR length(CAST(captured_json AS BLOB)) <= 4096), -- the before-state values the inverse needs
  undo_status     TEXT CHECK (undo_status IS NULL OR undo_status IN ('undoing', 'undone')),            -- a declined or failed undo goes back to NULL
  undone_at_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS incident_proposal_record ON incident_proposal (record_id, status, id);

CREATE TABLE IF NOT EXISTS incident_engine_state (
  key           TEXT PRIMARY KEY,     -- 'advisory' (value 'on' or 'off'; absent = off)
  value         TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
```

Status moves are single conditional statements: `proposed` to `executing` (the claim, which also checks the TTL), then `executed`, `failed` or `denied`; `proposed` to `expired` (past its TTL) or `superseded` (a re-derivation no longer offers it). Only an explicit owner LISTING revives an `expired`, `superseded`, `denied` or `failed` proposal that is still derived; `executing` and `executed` are never revived; an `executing` row older than 30 minutes becomes `failed`, and an `undoing` one older than that is released to NULL (a crashed gateway). The engine's record JSON (`INCIDENT_ENGINE_VERSION` 2) gains `prior.incidents[].actions`, the count of `executed` proposals of that earlier incident.

## V97 — the agent door's approval list and the capture rebuild (Phase 28 AD3a-1, 2026-11-13)

`connector_write_door_approval(service, door, tool_id, approved_at, definition_sha256, suspended_at, suspended_sha256, PRIMARY KEY (service, door, tool_id)) WITHOUT ROWID`: one row per write tool the owner approved by name for an outside agent (`door` is `'agent'`; no value CHECK, the store's type is the guard), with the SHA-256 of the tool's listed definition at approval (CHECK length 64). `suspended_at` is set once (sticky) when a later listing no longer matches; `suspended_sha256` is the hash observed then, or NULL when the tool was listed but its schema could not be read (since AD3a-2a a tool that a listing merely omits is not marked, owner ruling OR-AD-14); a hash without a time is refused by a CHECK. Written only by `connectors/connector-writes/door-approval-store.ts` (static D49(b)). No backfill: nothing is approved for any agent after an upgrade.

`capture` is rebuilt (the V69 pattern; every column named on both sides of the copy, row count checked, the three indexes recreated, re-runnable by a `legacy` column probe): it gains `legacy INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1))` with `CHECK (legacy = 0 OR kind = 'action')`, and the error-code CHECK now reads `kind = 'action' AND state IN ('failed','rejected') AND length(error_code) <= 64`. Since AD3a-2a (no migration) the capture gate wrote `legacy = 1` for a proposal accepted under the deprecation window (the type the earlier door accepted, with no approval by name); since AD3b nothing writes or reads the column (a row queued before then keeps the stored value, which is not consulted: such a row is refused at approval only if its type is still not approved for agents by name, and one whose type is now approved proceeds through the same checks as any other), and `finalizeAction` stores a fixed code on a `rejected` action (`ERR_AGENT_TOOL_SUSPENDED` and the guard, before-state, prepare and credential codes); the action payload cap is 320 KiB for a bound row (a commit, an apply) and 64 KiB for every other action, as for the other kinds.

## V96 — alert sources, deploy edge types and the one-shot regraph marker (Phase 10 IC2, 2026-11-12)

Authoritative source: `packages/gateway/src/index/incident-alert-sources-v96-sql.ts`. V95 is LAN forward secrecy's `lan_peers.proto_version` (FS1); V96 chains after it.

```sql
INSERT OR IGNORE INTO graph_relation_type (name, directed) VALUES ('deployed', 1), ('built_by', 1);
CREATE INDEX IF NOT EXISTS idx_deployment_items_sha ON deployment_items (sha);
INSERT OR IGNORE INTO _meta (key, value) VALUES ('regraph_pending_ic2', '1');
```

The marker is raw SQL on purpose (`ALLOWED_META_KEYS` guards the IPC-reachable accessors); `graph/regraph-once.ts` reads it at boot, re-grafts deployments, incidents, error issues and data-quality tests, and deletes it.

## V95 — `lan_peers.proto_version` (Phase 10 FS1, 2026-11-12)

Authoritative source: `packages/gateway/src/index/lan-peer-proto-v95-sql.ts`. V94 is the incident engine's item history; V95 chains after it. The ALTER is guarded by a column probe (a step must be re-runnable). Written only by `LocalIndex.markLanPeerProto` (after a v2 handshake completed with that peer) and read by `isKnownPeer`, `lanLinkFor` and `lan.getStatus`; never lowered (`MAX`), and `addLanPeer`'s upsert does not touch it.

```sql
ALTER TABLE lan_peers ADD COLUMN proto_version INTEGER NOT NULL DEFAULT 1 CHECK (proto_version IN (1, 2));
-- 1 = never completed a Noise IK session with this gateway (a peer from before FS1, which FS3 refuses until it is upgraded); 2 = one completed (I56)
```

Every row that exists at the migration was made over the old wire and starts at 1.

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

## V93 — morning briefing runs and deadline notices (Phase 10 MB5, 2026-11-12)

Authoritative source: `packages/gateway/src/index/briefing-v93-sql.ts`. Written only by `briefing/briefing-store.ts`. `slot_at` and `error_msg` are additions to the spec's table; the start of a run is `fired_by`, never `trigger` (static D44(d)). `item` is not a foreign-key parent, so the trigger is the cascade. No backfill.

```sql
CREATE TABLE IF NOT EXISTS briefing_run (
  id TEXT PRIMARY KEY,
  fired_at INTEGER NOT NULL,
  fired_by TEXT NOT NULL CHECK (fired_by IN ('schedule','manual')),
  status TEXT NOT NULL CHECK (status IN ('ok','skipped','failed')),
  headline TEXT NOT NULL,            -- the toast body: counts only
  markdown TEXT, counts_json TEXT,
  toast_outcome TEXT,                -- delivered|not_delivering|rate_limited|unavailable|failed|demo
  slot_at INTEGER,                   -- the scheduled instant a schedule run or skip answers
  error_msg TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS briefing_run_slot ON briefing_run (slot_at) WHERE slot_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS briefing_run_fired ON briefing_run (fired_at DESC);
CREATE TABLE IF NOT EXISTS deadline_notice (
  item_id TEXT PRIMARY KEY,
  due_at_ms INTEGER NOT NULL,        -- the RAW due value the notice was shown for
  notified_at INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS deadline_notice_item_delete AFTER DELETE ON item
BEGIN DELETE FROM deadline_notice WHERE item_id = OLD.id; END;
```

## V92 — Slack read markers (Phase 10 MB4, 2026-11-11)

Authoritative source: `packages/gateway/src/index/chat-read-marker-v92-sql.ts`. Written only by `index/chat-read-marker-store.ts` through the `setChatReadMarkers` sync capability (static D24 rule `chat-read-marker-confined`); removed by `removeConnectorIndexData` and `nimbus data delete`. No trigger (rows are not keyed by `item`) and no backfill.

```sql
CREATE TABLE IF NOT EXISTS chat_read_marker (
  service TEXT NOT NULL,             -- slack
  channel_id TEXT NOT NULL,          -- Slack conversation id
  channel_kind TEXT NOT NULL CHECK (channel_kind IN ('public_channel','private_channel','im','mpim')),
  last_read_ts TEXT NOT NULL,        -- Slack's last_read, ^d{10}.d{6}$, compared as text
  captured_at INTEGER NOT NULL,      -- epoch ms of the pass that wrote the row
  PRIMARY KEY (service, channel_id)
);
```

## V91 — my open work snapshots (Phase 10 MB1, 2026-11-11)

Authoritative source: `packages/gateway/src/index/work-snapshot-v91-sql.ts`. Written only by `index/work-snapshot-store.ts` through the `replaceWorkSnapshot` sync capability (static D24 rule `work-snapshot-confined`). A member is a pointer to an `item` row; the trigger is the cascade (`item` is not a foreign-key parent here). No backfill.

```sql
CREATE TABLE IF NOT EXISTS work_snapshot (
  service TEXT NOT NULL,             -- jira | linear | github
  relation TEXT NOT NULL CHECK (relation IN ('assigned','review_requested','authored_open')),
  item_id TEXT NOT NULL,             -- item.id
  captured_at INTEGER NOT NULL,      -- epoch ms of the replace that wrote the row
  PRIMARY KEY (service, relation, item_id)
);
CREATE INDEX IF NOT EXISTS work_snapshot_item ON work_snapshot (item_id);
CREATE TRIGGER IF NOT EXISTS work_snapshot_item_delete AFTER DELETE ON item
BEGIN
  DELETE FROM work_snapshot WHERE item_id = OLD.id;
END;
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

## V125 — the monday.com call budget (2026-12-26)

Authoritative source: `packages/gateway/src/index/connector-call-budget-v125-sql.ts` (`migrateIndexedV124ToV125` in `index/migrations/column-steps.ts`, registered in `steps-v114-plus.ts`). One row for each connector whose limit is per account and per day, today monday.com only: the day, the calls made in it, and what the service last said about its own count. It is read and written by `index/connector-call-budget-store.ts`, and is a table of its own because `sync --full` and `index rebody` clear the sync cursor and would start a new budget. The step also adds `person.monday_user_id`.

```sql
CREATE TABLE IF NOT EXISTS connector_call_budget (
  service       TEXT PRIMARY KEY,
  day           TEXT NOT NULL,
  calls         INTEGER NOT NULL DEFAULT 0,
  total         INTEGER,
  consumption   INTEGER,
  calls_at_read INTEGER,
  read_at       INTEGER,
  small_account INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE person ADD COLUMN monday_user_id TEXT;
```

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

## V127 — what was decided about each monitoring alert (2026-12-30)

Authoritative source: `packages/gateway/src/index/incident-alert-decision-v127-sql.ts`. A critical alert of a monitoring tool (Prometheus, Grafana, Datadog, CloudWatch) joins the incident record of the page about the same outage, or opens its own. This table keeps the decision, so nothing is decided twice and nothing opens days later. Written only by `incident/alert-decision-store.ts` (static D46(d)).

- `record_item_id` is the item whose record it is: the alert itself (`own`), or the page or alert it joined. `record_made_at_ms` is null until that record exists. A record erased because it quoted a removed connector sets it back to null, so it is made again without the quote; one that retention deleted is not made again.
- `created_at` is when Nimbus first had to decide, by this computer's clock; it starts anew when that clock turns out to have been ahead. `opened_at_ms` is the tool's own time.
- The row goes with the alert's item, through a trigger. Removing a paging tool also removes its ids from the rows of other tools' alerts.
- `_meta.incident_alert_decisions_since_ms` keeps when the table was made: alerts that were over before get no record.

```sql
CREATE TABLE IF NOT EXISTS incident_alert_decision (
  item_id           TEXT PRIMARY KEY,
  state             TEXT NOT NULL CHECK (state IN ('waiting','joined','own','skipped')),
  opened_at_ms      INTEGER NOT NULL,
  record_item_id    TEXT,
  record_made_at_ms INTEGER,
  decided_at_ms     INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_record
  ON incident_alert_decision(record_item_id);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_state
  ON incident_alert_decision(state, opened_at_ms);
CREATE INDEX IF NOT EXISTS idx_incident_alert_decision_due
  ON incident_alert_decision(record_item_id, opened_at_ms)
  WHERE record_item_id IS NOT NULL AND record_made_at_ms IS NULL;
```

## V128 — CloudWatch is asked every 2 minutes (2026-12-30)

Authoritative source: `packages/gateway/src/index/cloudwatch-interval-v128-sql.ts`. No table changes. CloudWatch now brings alarms, so a stored interval of exactly 10 minutes, the old default, becomes 2 minutes, once. Any other interval was the owner's choice and stays.

```sql
UPDATE scheduler_state SET interval_ms = 120000
  WHERE service_id = 'cloudwatch' AND interval_ms = 600000;
```
