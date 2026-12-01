# Phase 8 S4a — BigQuery query-cost attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus cost why` says which dbt model, Airflow task or user ran the BigQuery queries behind a period's BigQuery query spend, with the share it can attribute, and never adds that spend to the totals a second time.

**Architecture:** A new companion sync `bigquery_jobs` (of `gcp`, like `gcp_billing`: the shared `gcp.*` credentials through a grant, a `gcloud` token, BigQuery REST `jobs.query`) reads `` `<project>`.`region-<region>`.INFORMATION_SCHEMA.JOBS `` per configured project, aggregated in SQL to one row per (day, attribution key), and stores each row as a **quantity-only** cost line (`priced: false`, `billedCost` 0, quantity = TiB billed), exactly as Jenkins builds are stored (`finops/jenkins-build-lines.ts`, slice 15). Money is never written: a pure read-time view `finops/warehouse-attribution.ts` prices the TiB at the on-demand list price for the **attribution breakdown only**, and `cost why` prints it beside, never inside, its totals. S4b (Snowflake) and S4c (Databricks) reuse the attribution tag convention and the view.

**Tech Stack:** Bun/TS strict, bun:sqlite, BigQuery REST v2.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S4 ("Attribution key, in order: dbt / Airflow query tags or job labels → notebook / job id → executing user. Surfaced in `nimbus cost why` and the cost series; every brief states attribution coverage (`% of spend attributed`) and names unattributed spend, never drops it."). Roadmap `docs/roadmap.md` § Phase 8 "Cost rows" (data FinOps attribution).

## Global Constraints

- Read-only. One BigQuery query per (project, day-window) run, with `maximumBytesBilled` from `[cost.bigquery] max_bytes_billed` (default and bounds as `[cost.gcp]`); `INFORMATION_SCHEMA.JOBS` is partitioned by `creation_time`, so every query filters on it.
- No new table and no schema change: quantity-only `cost_line` rows through `replaceCostLinesForMonth` (D24), one (source, provider, account=project) month replaced whole, as every cost sync.
- Static rule D48: `finops/` stays pure (no network, connector, model). Fetching lives in `connectors/`.
- **No double counting.** The GCP billing export already holds BigQuery spend (service `BigQuery`, which also holds storage and streaming SKUs). Attribution lines carry no money; the priced breakdown is a view, labelled an on-demand estimate, never summed into products, totals, `unassigned` or coverage.
- Privacy: `user_email` is stored (it is the spec's last attribution key) only as the attribution tag value; no query text, no job id, no table name is stored.
- New files under 500 lines; baselined files never grow.

## Facts this plan relies on (primary sources, checked 2026-12-01)

- `INFORMATION_SCHEMA.JOBS` (https://docs.cloud.google.com/bigquery/docs/information-schema-jobs): region-qualified (`` `region-REGION`.INFORMATION_SCHEMA.JOBS ``, optionally project-prefixed); 180 days of history; partitioned by `creation_time`, clustered by `project_id`, `user_email`; needs `bigquery.jobs.listAll` + `bigquery.jobs.create` (BigQuery Resource Viewer + User); `total_bytes_billed` is "billed bytes under on-demand pricing" and informational under capacity pricing; `labels` is a repeated key/value record; `reservation_id` set under a reservation; "exclude the `SCRIPT` statement type, otherwise some values might be counted twice"; a NULL `job_type` is a background job.
- dbt: every BigQuery job dbt originates carries a `dbt_invocation_id` label (https://docs.getdbt.com/reference/dbt-jinja-functions/invocation_id); with `query-comment.job-label: true` the comment's items become labels, and the default comment includes `node_id` (https://docs.getdbt.com/reference/project-configs/query-comment).
- Airflow (`apache-airflow-providers-google`, `BigQueryInsertJobOperator._add_job_labels`): adds `airflow-dag` = lowercased dag id and `airflow-task` = lowercased task id with `.` → `-`, only when both match its label regex.

## Design decisions (reviewed round 1)

1. **Attribution key, in order** (computed in SQL from `labels`, so only aggregates leave BigQuery):
   - `dbt:<node_id>` when a `node_id` label exists (dbt with `query-comment.job-label`);
   - `airflow:<airflow-dag>/<airflow-task>` when both labels exist (ahead of a bare dbt run id, so dbt run by Airflow without job-label still gets a readable name);
   - `dbt-run:<dbt_invocation_id>` when that label exists (a dbt run, model unknown);
   - `user:<user_email>`;
   - none (`user_email` null): unattributed.
   Notebook / job id (the spec's second tier) does not exist for BigQuery queries (each query IS a job); stated bound.
2. **Rows read:** `job_type = 'QUERY'`, `state = 'DONE'`, `statement_type` not `'SCRIPT'` (NULL allowed: a script's children carry the bytes; the parent double counts). Failed queries are kept: on demand they bill 0 bytes, under a reservation they used slots; every count is `COALESCE(..., 0)`. Cache hits bill 0 and are kept. Reservation jobs (`reservation_id IS NOT NULL`) carry `total_slot_ms` and are never priced.
3. **SQL shape** (`bigqueryJobsSql(project, region)` in `connectors/bigquery-jobs-sync.ts`; column names, row type and the source constant live in `finops/bigquery-jobs-lines.ts` and are imported by the connector, so `finops/` never imports `connectors/`): a `WITH rows AS (SELECT DATE(creation_time) AS charge_day, <the label values via scalar subqueries over UNNEST(labels)>, user_email, IF(reservation_id IS NULL, 'on_demand', 'reservation') AS pricing, COALESCE(total_bytes_billed, 0) AS bytes, COALESCE(total_slot_ms, 0) AS slot_ms FROM `<project>`.`region-<region>`.INFORMATION_SCHEMA.JOBS WHERE creation_time >= @from AND creation_time < @to AND ...)`, a second CTE that derives `attribution` / `attribution_kind` with a `CASE` in the order of decision 1, then the outer `SELECT charge_day, attribution, attribution_kind, pricing, SUM(bytes), SUM(slot_ms) ... GROUP BY 1, 2, 3, 4` (no subquery in the GROUP BY query). Named parameters `@from` / `@to`.
4. **Line shape** (`finops/bigquery-jobs-lines.ts`, pure): `source = "bigquery_jobs"`, `provider = "gcp"`, `billingAccountId = <project>`, `subAccountId = <project>`, `serviceName = "BigQuery"`, `chargeCategory = "usage"`, `chargeDay`, `billedCost = 0`, `effectiveCost = null`, `currency = "USD"`, `priced = false`, `consumedQuantity = TiB billed` (`bytes / 2^40`), `consumedUnit = "TiB"` (reservation rows: slot-hours, unit `slot_hours`), tags `attribution = <key>` (stored exactly as the SQL grouped it; never normalized, so two group keys never collide on the grain index), `attribution_kind = dbt|airflow|dbt_run|user|none`, `pricing = on_demand|reservation`.
5. **Attribution sources never reach the cost views.** A new `ATTRIBUTION_SOURCES` set (`finops/cost-view-input.ts`, holding `bigquery_jobs`; S4b/S4c add theirs). `gatherCostViewInput` drops them at its boundary: out of `raw` before `sourcesByProvider` / `chooseSources` / `setAsideFocusDays` / `presentDays` / `lines`, out of `lastDays` (`readCostLineFreshness`) and `sourceGaps` (`readCostSourceGaps`), and `readCostLineCurrencies` takes an `excludeSources` argument. `finops/iac-cost-context.ts` and `cost-unpriced.ts` read through the same filtered input (checked by test). The attribution path reads its lines separately (`readCostLines(db, { fromDay, toDay, sources: ["bigquery_jobs"] })`, adding the `sources` filter if absent) and its own cursor gaps.
6. **The view** (`finops/warehouse-attribution.ts`, pure): from the attribution lines → per kind and key: TiB and an estimated USD at `[cost.bigquery] price_per_tib` (default **6.25**, the US multi-region on-demand list price; the owner sets their region/contract price), the shares of on-demand TiB attributed to a pipeline (dbt / airflow / dbt run), to a user only, and unattributed, and the top 10 keys. Zero on-demand TiB (all cache hits or all reservation) prints `no on-demand bytes billed` instead of percentages. Reservation rows: the slot-hours share by the same tiers, never priced. It returns a structured `attribution` object and its lines; it never touches cost sums.
7. **`cost why <target>` surface** (the target stays required): `ipc/cost-why-attribution.ts` (new) is called by `cost-why-rpc.ts` when the target's matched lines include `serviceName = "BigQuery"`. The jobs lines are scoped to the GCP projects (`subAccountId`) of those BigQuery lines; when those lines carry no `subAccountId`, every configured project is used and the heading names them. The CLI prints `BigQuery queries in <projects> (estimated at $X/TiB on demand, not added to the totals):` then `N% to a dbt model or Airflow task, M% only to a user, U% unattributed` and the top keys. When the target has BigQuery cost but no jobs lines exist for its projects, one `Gap:` line names `[cost.bigquery] projects` (and, for a configured project with no rows while billing shows BigQuery spend, `no BigQuery jobs read for <project> in region <region>`).
8. **Config** `[cost.bigquery]` (`config/cost-bigquery-toml.ts`, wired through `finops-options.ts` `finopsSyncOptions()` as `bigquery: section("bigquery")`): `projects` (1..10 project ids; nothing is read until set, and the sync then no-ops without writing a cursor gap), `region` (default `us`, one BigQuery location for all projects; stated bound: a project in another region returns 0 rows, which the Gap line above names), `price_per_tib` (0 < x <= 1000), `max_bytes_billed` (as `[cost.gcp]`).
9. **Execution:** every query runs as a job in the Vault's `gcp.project_id` (as `gcp_billing`: `bigquery.jobs.create` there) with `location = <region>`, reading each listed project's JOBS view (`bigquery.jobs.listAll` on that project). A month at a time like `gcp_billing` (`runCostAccounts`, months from `requiredCostMonths`, account = listed project), the result read whole or not at all; a failed scan backs off through `gcp-billing-rescan.ts` (`failedScan`) rather than re-billing every run. The I29 egress row is the scheduler's `sync.run` row as for `gcp_billing` (known over-report when `projects` is unset, never an under-report).
10. **The cost series** (`finops/cost-series.ts`) reads only Phase 10 `cost_allocation` items, not `cost_line`, and the attribution is an estimate beside the bill: it is not added to the series. Stated bound; the spec's "cost series" surface is met by `cost why` only.

## Review Focus

1. Double counting and leakage: with `bigquery_jobs` lines present, every view (products, internal, report, rules check, `cost why` totals/coverage/unassigned/currencies/excluded sources/unpriced footer/freshness, the IaC cost context, Vantage source choice) is byte-identical to the run without them.
2. A `SCRIPT` parent and its children: only the children count.
3. A missing permission (403) or `maximumBytesBilled` exceeded: a stated gap for that project-month, never a partial month, and other projects still sync; a project in another region (0 rows) is named by the Gap line.
4. Labels that collide or are missing: dbt without job-label → `dbt-run:`; Airflow with only one of the two labels → user tier.
5. Reservation (capacity) jobs are never priced at the on-demand rate.

---

### Task 1: The generic BigQuery query runner (refactor, no behaviour change)

**Files:** Create `connectors/_lib/bq-query.ts` (+ `bq-query.test.ts`); modify `connectors/gcp-billing-query.ts` (`runBillingQuery` becomes a thin caller). Existing `gcp-billing-*` tests unchanged and green.

Signature: `runBqQuery(ctx: SyncContext, deps: GcpBqDeps, args: { serviceId: string; provider: Provider; project: string; location?: string; sql: string; params: readonly BqParam[]; columns: readonly string[]; maxBytesBilled: number; gaps: BqGapMessages }): Promise<{ kind: "ok"; rows: Record<string, string | null>[] } | GcpFail>`. `location` stays optional: `gcp_billing` omits it (BigQuery infers it from the export table and returns `jobReference.location` for polling); `project` is the execution project (`/projects/{project}/queries`); `serviceId` / `provider` replace the hardcoded `gcp_billing` limiter and logs; `gaps` replaces the hardcoded `GCP_COST_GAPS` texts (`gcp_billing` passes its own).

- [ ] Write `bq-query.test.ts` (a whole read; a page token that does not advance → fail; a row count that differs from `totalRows` → fail; `maximumBytesBilled` and `location` sent only when given; the caller's gap text used); run: fails (module missing).
- [ ] Extract; run the new test and every `gcp-billing-*` test; all pass; commit `refactor(gateway): a generic BigQuery query runner`.

### Task 2: Config and the pure line mapper

**Files:** Create `config/cost-bigquery-toml.ts` (+ test), wire into the `[cost]` loader beside `[cost.gcp]` and into `finops-options.ts` `finopsSyncOptions()`; create `finops/bigquery-jobs-lines.ts` (+ test; it owns the column names, row type and `BIGQUERY_JOBS_SOURCE`).

- [ ] Tests: config defaults, bounds and refusals (an invalid project id, an unknown region shape, `price_per_tib` 0 or 1001); mapper: one row per (day, key, pricing) → one quantity-only line with the tags above; TiB = bytes / 2^40; a reservation row → `slot_hours`; a row with an unknown `attribution_kind` or unparseable numbers → skipped and counted (`skipped`), never guessed.
- [ ] Implement; pass; commit.

### Task 3: The `bigquery_jobs` sync and its registration

**Files:** Create `connectors/bigquery-jobs-sync.ts` (+ tests in NEW files). Register `bigquery_jobs` at every `gcp_billing` site: `connectors/connector-secrets-manifest.ts` (`bigquery_jobs: []` and the `gcp` credential grant), `catalog/connector-catalog-meta.ts`, `connectors/connector-catalog.ts` (`CONNECTOR_SERVICE_IDS`, `CONNECTOR_SYNC_INTERVAL_MS`, `CREDENTIALS_REUSED_FROM`), `connectors/connector-oauth-unsupported.ts`, `sync/connector-configured.ts` (and its pinned list in `connector-configured.test.ts`), `sync/cost-sync-capabilities.ts`, `sync/sync-capabilities.ts`, `sync/rate-limiter.ts` (`Provider`), `finops/cost-source-gaps.ts` (cursor prefix `nimbus-bqj1:`), `ipc/connector-rpc-handlers/removal.ts` (`unregisterConnectorFromSyncScheduler` and `removeConnectorIndexEntries`), `platform/assemble/index-boot.ts`, and the scheduler registration in `finops-syncables.ts` (`FinopsSyncOptions`, `registerFinopsSyncables`; not the baselined `assemble-sync-registrations.ts`). New tests go in new files (`removal.test.ts` and `sync-capabilities.test.ts` are baselined). `bigquery_jobs` is NOT added to `CLOUD_SYNC_SOURCES`.

- [ ] Tests (fake `GcpBqDeps`): the SQL text (the identifier form, `state = 'DONE'`, `job_type = 'QUERY'`, the SCRIPT exclusion, the CTE then `GROUP BY`, each CASE arm in decision 1's order) and a fake result per arm; the job runs in `gcp.project_id` with `location = region`; a 403 → a stated gap for that project-month while the next project syncs; a failed scan backs off via `failedScan`; a month written whole; `projects` unset → no request and no cursor gap.
- [ ] Implement; pass; commit `feat(gateway): BigQuery job attribution sync (Phase 8 S4a)`.

### Task 4: Keep attribution out of the views; the attribution view and `cost why`

**Files:** Modify `finops/cost-view-input.ts` (`ATTRIBUTION_SOURCES`, the boundary filter), `finops/cost-line-store.ts` (`readCostLineCurrencies(db, excludeSources)`, a `sources` filter on `readCostLines` if absent); create `finops/warehouse-attribution.ts` (+ test), `ipc/cost-why-attribution.ts` (+ test); modify `ipc/cost-why-rpc.ts`, the `cost.why` reply type and `packages/cli/src/commands/cost-why-cli.ts`.

- [ ] Tests first: the leakage test of Review Focus 1 (seed `gcp_billing` + Vantage + `bigquery_jobs`; every view identical to the run without `bigquery_jobs`, including a non-USD billing account, which must show no USD block); the view's shares and top keys; the zero-TiB case; reservation slot share; project scoping to the target's `subAccountId`s and the all-projects heading; the two `Gap:` lines; the CLI block text.
- [ ] Implement; pass; commit.

### Task 5: Docs, preflight, review, PR

`docs/architecture.md` (finops: the attribution overlay, the source, the key order, the no-double-count rule), `docs/cli-reference.md` (`[cost.bigquery]`, the `cost why` block), `docs/roadmap.md` (the data FinOps row: BigQuery ✅ with bounds; Snowflake S4b, Databricks S4c open), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md` (present in the repo; the review bundle omitted `.claude/`). `bun run preflight:fast` → PASS and the full `bun test packages/gateway/src packages/cli/src packages/gateway/test/unit`. Final review, fix pass, PR `feat(gateway): which dbt model, Airflow task or user ran your BigQuery spend (Phase 8 S4a)`, auto-merge.

## Review record

Antigravity round 1: CHANGES REQUIRED, five BINDING findings, all applied: `priced: false` does not keep lines out of the views, so attribution sources are dropped at the `gatherCostViewInput` boundary (lines, freshness, gaps, currencies) and read separately; the SQL uses `` `<project>`.`region-<region>` `` and a CTE before the `GROUP BY`; the runner signature keeps `location` optional and takes the execution project, service id, limiter and gap texts; the registration list adds `finops-syncables.ts`, `finops-options.ts`, `CREDENTIALS_REUSED_FROM`, removal's two calls and the pinned configured-connectors test; `cost why` keeps its required target and scopes the jobs to the target's GCP projects. Non-binding adopted: `state = 'DONE'`, COALESCE and the failed-query rationale, the zero-TiB case, Airflow before a bare dbt run id, the rescan back-off, no cursor gap while unset, the single-region bound with its Gap line, finops-owned SQL columns, no attribution normalization, new test files for baselined suites.
