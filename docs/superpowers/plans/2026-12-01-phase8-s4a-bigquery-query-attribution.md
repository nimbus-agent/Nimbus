# Phase 8 S4a — BigQuery query-cost attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus cost why` says which dbt model, Airflow task or user ran the BigQuery queries behind a period's BigQuery query spend, with the share it can attribute, and never adds that spend to the totals a second time.

**Architecture:** A new companion sync `bigquery_jobs` (of `gcp`, like `gcp_billing`: the shared `gcp.*` credentials through a grant, a `gcloud` token, BigQuery REST `jobs.query`) reads `` `<project>.region-<region>`.INFORMATION_SCHEMA.JOBS `` once a day per configured project, aggregated in SQL to one row per (day, attribution key), and stores each row as a **quantity-only** cost line (`priced: false`, `billedCost` 0, quantity = TiB billed), exactly as Jenkins builds are stored (`finops/jenkins-build-lines.ts`, slice 15). Money is never written: a pure read-time view `finops/warehouse-attribution.ts` prices the TiB at the on-demand list price for the **attribution breakdown only**, and `cost why` prints it beside, never inside, its totals. S4b (Snowflake) and S4c (Databricks) reuse the attribution tag convention and the view.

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

## Design decisions (reviewer to confirm)

1. **Attribution key, in order** (computed in SQL from `labels`, so only aggregates leave BigQuery):
   - `dbt:<node_id>` when a `node_id` label exists (job-label on); else `dbt-run:<dbt_invocation_id>` when that label exists (a dbt run, model unknown);
   - `airflow:<airflow-dag>/<airflow-task>` when both labels exist;
   - `user:<user_email>`;
   - none (`user_email` null): unattributed.
   Notebook / job id (the spec's second tier) does not exist for BigQuery queries (each query IS a job); stated bound.
2. **Rows read:** `statement_type != 'SCRIPT'` (or NULL), `job_type = 'QUERY'`, `error_result IS NULL` is NOT required (failed queries bill too), `cache_hit` rows bill 0 and are kept (they count 0). Reservation jobs (`reservation_id IS NOT NULL`) are aggregated separately with their `total_slot_ms` and never priced: they are attributed by slot share in the view note only ("N% of reservation slot time attributed") — no money.
3. **Line shape** (`finops/bigquery-jobs-lines.ts`, pure): `source = "bigquery_jobs"`, `provider = "gcp"`, `billingAccountId = <project>`, `subAccountId = <project>`, `serviceName = "BigQuery"`, `chargeCategory = "usage"`, `chargeDay`, `billedCost = 0`, `effectiveCost = null`, `currency = "USD"`, `priced = false`, `consumedQuantity = TiB billed` (`total_bytes_billed / 2^40`), `consumedUnit = "TiB"` (reservation rows: slot-hours, unit `slot_hours`), tags `attribution = <key>`, `attribution_kind = dbt|dbt_run|airflow|user|none`, `pricing = on_demand|reservation`.
4. **The view** (`finops/warehouse-attribution.ts`, pure): from the period's `bigquery_jobs` lines → per kind and key: TiB and estimated USD at `[cost.bigquery] price_per_tib` (default **6.25**, the US multi-region on-demand list price; the owner sets their region/contract price), the share of TiB attributed to a pipeline (dbt / dbt run / airflow), to a user only, and unattributed, and the top 10 keys. It returns lines of text plus a structured `attribution` object; it never touches `CostLine` sums.
5. **`cost why` surface:** `ipc/cost-why-rpc.ts` adds `attribution` to the reply when the target includes BigQuery (target product/service whose lines include `serviceName = BigQuery`, or no target) and `bigquery_jobs` lines exist in the range; the CLI prints a `BigQuery queries (estimated at $X/TiB on demand, not added to the totals):` block: `N% to a dbt model or Airflow task, M% only to a user, U% unattributed`, then the top keys. When no `bigquery_jobs` lines exist but BigQuery cost does, one `Gap:` line names `[cost.bigquery] projects`. The quantity-only lines are left out of the product views the same way slice 15's unpriced build lines are (by `priced: false`), checked by test.
6. **Config** `[cost.bigquery]` (`config/cost-bigquery-toml.ts`): `projects` (1..10 project ids; nothing is read until set), `region` (default `us`, a BigQuery location id), `price_per_tib` (0 < x ≤ 1000), `max_bytes_billed` (as `[cost.gcp]`).
8. **The cost series** (`finops/cost-series.ts`) reads only Phase 10 `cost_allocation` items, not `cost_line`, and the attribution is an estimate beside the bill: it is not added to the series. Stated bound; the spec's "cost series" surface is met by `cost why` only.
7. **Sync cadence:** a month at a time like `gcp_billing` (`runCostAccounts`, months from `requiredCostMonths`), account = project; one query per (project, month), grouped by `DATE(creation_time)`, `attribution`, `attribution_kind`, `pricing`; the result is read whole or not at all (as `gcp-billing-query.ts`). The query runner is extracted from `gcp-billing-query.ts` into a generic `runBqQuery(deps, sql, params, columns)` both use (no behaviour change for `gcp_billing`, its tests unchanged).

## Review Focus

1. Double counting: no `bigquery_jobs` line ever changes a product total, `unassigned`, coverage or the report (the lines are unpriced; a test sums every view with and without them).
2. A `SCRIPT` parent and its children: only the children count.
3. A project in another region, a missing permission (403) or `maximumBytesBilled` exceeded: a stated gap for that project-month, never a partial month, and other projects still sync.
4. Labels that collide or are missing: dbt without job-label → `dbt-run:`; Airflow with only one of the two labels → user tier.
5. Reservation (capacity) jobs are never priced at the on-demand rate.

---

### Task 1: The generic BigQuery query runner (refactor, no behaviour change)

**Files:** Modify `connectors/gcp-billing-query.ts` (extract `runBqQuery` + its poll/page/whole-read logic into `connectors/_lib/bq-query.ts`; `runBillingQuery` becomes a thin caller); Test: existing `gcp-billing-*` tests unchanged and green; new `connectors/_lib/bq-query.test.ts` for the extracted runner (a whole read, a page token that does not advance → fail, a row-count mismatch → fail, `maximumBytesBilled` sent).

- [ ] Write `bq-query.test.ts` against the new signature `runBqQuery(deps: GcpBqDeps, args: { sql: string; params: readonly BqParam[]; columns: readonly string[]; maxBytesBilled: number; location: string }): Promise<{ kind: "ok"; rows: Record<string, string | null>[] } | GcpFail>`; run: fails (module missing).
- [ ] Extract; run the new test and every `gcp-billing-*` test; all pass; commit `refactor(gateway): a generic BigQuery query runner`.

### Task 2: Config and the pure line mapper

**Files:** Create `config/cost-bigquery-toml.ts` (+ test), wire into the `[cost]` loader beside `[cost.gcp]`; create `finops/bigquery-jobs-lines.ts` (+ test).

- [ ] Tests: config defaults, bounds and refusals (an invalid project id, an unknown region shape, `price_per_tib` 0 or 1001); mapper: one row per (day, key, pricing) → one quantity-only line with the tags above; TiB = bytes / 2^40; a reservation row → `slot_hours`; a row with an unknown `attribution_kind` or unparseable numbers → skipped and counted (`skipped`), never guessed.
- [ ] Implement; pass; commit.

### Task 3: The `bigquery_jobs` sync

**Files:** Create `connectors/bigquery-jobs-sync.ts` (the SQL builder `bigqueryJobsSql(project, region)` exported for its own test) and register `bigquery_jobs` at every site `gcp_billing` is registered (`git grep -n gcp_billing -- packages/gateway/src`: connector-secrets-manifest (`bigquery_jobs: []` + the `gcp` grant), connector-catalog(-meta), connector-oauth-unsupported, connector-configured, cost-sync-capabilities, sync-capabilities, rate-limiter `Provider`, cost-source-gaps cursor prefix `nimbus-bqj1:`, cost-view-input `CLOUD_SYNC_SOURCES` (NO: it is not a cloud cost source; listed instead in a new `ATTRIBUTION_SOURCES`), removal, index-boot).

- [ ] Tests (fake `GcpBqDeps`): the SQL filters `creation_time` to the month, excludes `SCRIPT`, groups by day/key/kind/pricing, and derives the key in the order of decision 1 (assert on the SQL text for each CASE arm, and on a fake result); a 403 → a stated gap for that project-month while the next project syncs; a month written whole through `replaceCostLinesForMonth`; nothing read until `projects` is set.
- [ ] Implement; pass; commit `feat(gateway): BigQuery job attribution sync (Phase 8 S4a)`.

### Task 4: The attribution view and `cost why`

**Files:** Create `finops/warehouse-attribution.ts` (+ test); modify `ipc/cost-why-rpc.ts` (new file `ipc/cost-why-attribution.ts` if the handler is at its size cap), the CLI `commands/cost-why-cli.ts` renderer, and the `cost.why` reply type.

- [ ] Tests: shares and top keys from a fixture; on-demand estimate at the configured price; reservation rows reported as slot share only; the double-counting test (every existing cost view's numbers equal with and without `bigquery_jobs` lines); the `Gap:` line when BigQuery cost exists without job lines; the CLI block text.
- [ ] Implement; pass; commit.

### Task 5: Docs, preflight, review, PR

`docs/architecture.md` (finops: the attribution overlay, the source, the key order, the no-double-count rule), `docs/cli-reference.md` (`[cost.bigquery]`, the `cost why` block), `docs/roadmap.md` (the data FinOps row: BigQuery ✅ with bounds; Snowflake S4b, Databricks S4c open), `docs/CHANGELOG.md`, `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS and the full `bun test packages/gateway/src packages/cli/src packages/gateway/test/unit`. Final review, fix pass, PR `feat(gateway): which dbt model, Airflow task or user ran your BigQuery spend (Phase 8 S4a)`, auto-merge.
