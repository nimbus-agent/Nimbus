# Schema: local compute

Part of the [Local Database Schema Reference](../schema-reference.md).

## `cu_session`

```sql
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
```

## `cu_action`

```sql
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
```

## `fleet_job_state`

```sql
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
```

## `fleet_run`

```sql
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
```

## `fleet_brief`

```sql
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
```

## `generated_tool`

```sql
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
```
