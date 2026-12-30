# Schema: sessions, models and workflows

Part of the [Local Database Schema Reference](../schema-reference.md).

## `llm_models`

```sql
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
```

## `sub_task_results`

```sql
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
```

## `workflow_run` (columns of V23)

```sql
-- Workflow dry run and params override (Phase 4 WS5-D — V23 migration)
ALTER TABLE workflow_run ADD COLUMN dry_run INTEGER NOT NULL DEFAULT 0;
ALTER TABLE workflow_run ADD COLUMN params_override_json TEXT;
```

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
