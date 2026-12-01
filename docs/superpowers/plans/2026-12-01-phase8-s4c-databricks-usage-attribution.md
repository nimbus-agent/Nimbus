# Phase 8 S4c: Databricks usage attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus cost why <target>` shows which dbt model, Airflow task, job, notebook or user used a Databricks workspace's DBUs, from `system.billing.usage`, beside the bill.

**Architecture:** A companion sync `databricks_usage` of the existing `databricks` connector reuses its Vault keys (`databricks.host`, `databricks.token`) through `SHARED_CREDENTIAL_GRANTS`. It runs one statement per (workspace, month) through the Databricks SQL Statement Execution API (`/api/2.0/sql/statements`) on the SQL warehouse named by `[cost.databricks] warehouse_id`. It stores quantity-only DBU lines with a list-price estimate tag, which `ATTRIBUTION_SOURCES` keeps out of every cost view. A pure view and a `cost why` block are new modules, as in S4b; S4a and S4b output stays unchanged.

**Tech Stack:** Bun, TypeScript strict, bun:sqlite; Databricks SQL Statement Execution API 2.0; Unity Catalog system tables `system.billing.usage` and `system.billing.list_prices`.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S4. The pattern this mirrors: S4a (`bigquery_jobs`, #2275) and S4b (`snowflake_usage`, #2276).

## Global Constraints

- No `any`; TypeScript strict. New files under 500 lines; files in `docs/structure-audit/file-size-baseline.json` never grow.
- I29: the scheduler's `sync.run` egress row precedes the sync's requests.
- D24: cost lines only through `replaceCostLinesForMonth`; D48: `finops/` is pure.
- A month is written whole or not at all; a statement that ran and failed sets the month's back-off day (it used warehouse time).
- The token is never logged, put in a gap, a cursor or an IPC reply; a refusal never echoes Databricks' message text (it can echo SQL).
- No new invariant, schema change, IPC method or HITL type.

## Design decisions

1. **Credentials and host.** No new auth flow: `databricks_usage` is a companion of `databricks` (`CREDENTIALS_REUSED_FROM: databricks`, `SHARED_CREDENTIAL_GRANTS`, `connector-oauth-unsupported`), configured exactly when `databricks` is (`databricks.host` and `databricks.token` non-blank, via `DERIVED_CONFIGURED_CHECKS`). The host is checked before any request: `https:` only, no user info, no port, no path beyond `/`, and a hostname ending in `.cloud.databricks.com`, `.azuredatabricks.net` or `.gcp.databricks.com` (a stated bound: a private-link or custom host is refused with a named gap). Same-origin fetch only. Removal: `connector remove databricks` also unregisters `databricks_usage` and deletes its lines (as `gcp` removes `bigquery_jobs`); the companion has no keys of its own, so removing it alone deletes only its lines. Boot registers it while `databricks` is configured.
2. **SQL client** (`connectors/_lib/databricks-sql.ts`): `POST /api/2.0/sql/statements` with `statement`, `warehouse_id`, `parameters: [{name, value, type: "STRING"}]`, `wait_timeout: "30s"`, `on_wait_timeout: "CONTINUE"`, `disposition: "INLINE"`, `format: "JSON_ARRAY"`. `status.state` `PENDING`/`RUNNING` is polled with `GET /api/2.0/sql/statements/{id}` after an injectable `sleep(5000)`, at most 12 times, then `POST .../cancel` and a `month_gap`; `SUCCEEDED` reads `manifest.schema.columns[].name` (matched case-insensitively), `result.data_array` (chunk 0) and chunks `1..total_chunk_count-1` through `GET .../result/chunks/{n}`, the total checked against `manifest.total_row_count`; `FAILED`/`CANCELED`/`CLOSED` are a `gap` naming `status.error.error_code` only. 401/403 → the access gap; 429 → retry with the limiter penalised; any other status → a gap naming the HTTP status (never a silent retry; S4b's deferred minor). Every cell a string or null. The statement id is checked against `^[A-Za-z0-9-]{1,128}$` before it is put in a path.
3. **The statement** (`system.billing.usage`, bound `:from` / `:to` as `STRING` dates, `usage_date >= :from AND usage_date < :to`; the current month ends at today, so a half-reported day is never written; `usage_unit = 'DBU'` only): per (`usage_date`, `workspace_id`, key, `sku_name`) the summed `usage_quantity`, and a list-price estimate `SUM(usage_quantity * lp.pricing.effective_list.default)` from `system.billing.list_prices` joined on `sku_name`, `cloud`, `currency_code = 'USD'` and the price window covering `usage_start_time` (NULL when no price matches, never 0). The key, in order: dbt (`custom_tags['dbt_node_id']`, else `custom_tags['dbt_model']`), Airflow (`custom_tags['airflow_dag_id']` and `custom_tags['airflow_task_id']`), job (`usage_metadata.job_id` → `job:<id>`, with `usage_metadata.job_name` when present → `job:<id> <name>` cut to 100 chars), notebook (`usage_metadata.notebook_path`, else `usage_metadata.notebook_id`), SQL warehouse (`usage_metadata.warehouse_id` → `warehouse:<id>`; its queries are not split: stated bound), user (`identity_metadata.run_as`, else `identity_metadata.owned_by`), else none. Required access, stated in the docs and the access gap: `USE CATALOG system`, `USE SCHEMA` and `SELECT` on `system.billing`, and `CAN USE` on the warehouse. The billing schema is account-wide, so every workspace of the account is read; lines carry the `workspace_id`.
4. **Lines** (`finops/databricks-usage-lines.ts`, pure, owns the columns and `DATABRICKS_USAGE_SOURCE`): `source = "databricks_usage"`, `provider = "databricks"`, `billingAccountId = <workspace host>` (the cursor and replace key), `subAccountId = <workspace_id>`, `serviceName = "Databricks"`, `priced = false`, `billedCost = 0`, `consumedQuantity = DBUs`, `consumedUnit = "DBU"`, tags `attribution`, `attribution_kind` (`dbt|airflow|job|notebook|warehouse|user|none`), `sku`, and `list_usd` (decimal string, absent when no price matched). A month with an unreadable row is not written.
5. **The view** (`finops/databricks-attribution.ts`, pure, reusing `sharesOf`): tiers pipeline (`dbt`, `airflow`, `job`, `notebook`), user only (`user`), unattributed (`warehouse`, `none`); the top 10 keys by DBUs; the estimate is the sum of `list_usd` ("at list price, not added to the totals"), and when any line lacked a price the text says how many DBUs were unpriced. Heading: `Databricks DBUs in <host>, workspaces <ids> (...)`.
6. **`cost why`** (`ipc/cost-why-attribution-databricks.ts`, wired in `cost-why-rpc.ts` after the Snowflake block): triggers on the target's lines in the range whose provider is `databricks` or starts with `databricks-` (FOCUS slug, Vantage); no `[cost.databricks] warehouse_id` → one Gap; nothing read → a Gap naming the warehouse; the sync's cursor gaps shown.
7. **Config** `[cost.databricks]` (`config/cost-databricks-toml.ts`): `warehouse_id` (`/^[0-9a-f]{16}$/`; nothing is read until set). Wired like `[cost.snowflake]`.
8. **Registration:** every site `snowflake_usage` uses except its auth handler and Vault keys: catalog meta, connector-catalog (id, interval, `CREDENTIALS_REUSED_FROM`), oauth-unsupported, secrets manifest `databricks_usage: []`, `SHARED_CREDENTIAL_GRANTS`, `DERIVED_CONFIGURED_CHECKS` and the pinned empty-manifest list, cost-sync-capabilities, rate-limiter `Provider` + quota, cursor prefix `nimbus-dbu1:`, removal (both paths), index-boot, finops-syncables + pinned test, finops-options, `ATTRIBUTION_SOURCES`, `SECURITY-INVARIANTS.md` D24 list, the connector-requirements check (a requirement on `databricks` keeps its existing fix).

## Review Focus

1. The token in any log, error, gap, cursor or snapshot; a Databricks error message echoed.
2. Host injection: `https://x.cloud.databricks.com@evil`, `http://`, a port, a path, a non-Databricks host never yields a request.
3. Partial reads: a statement that never finishes (cancelled), a chunk failing, `total_row_count` not matching, `FAILED` — never a partial month.
4. A NULL list price is unpriced, never $0; a DBU row with no key is `none`, never dropped.
5. S4a and S4b `cost why` output unchanged.

---

### Task 1: The SQL client and host check

**Files:** `connectors/_lib/databricks-sql.ts`, `connectors/_lib/databricks-host.ts` (+ tests), `sync/rate-limiter.ts` (`databricks_usage`).

- [ ] Tests first: the host check (accepted hosts of the three clouds; refusals: `http:`, user info, port, path, a non-Databricks host, `evil.cloud.databricks.com.attacker.net`); the client: a 200 `SUCCEEDED` read by case-insensitive column; `PENDING` polled after a wait; never finishing → cancel + `month_gap` marked scanned; chunks from 1 and the total checked; `FAILED` names only `error_code`; 401 access gap; 429 retry; a 404 a named gap; a statement id that is not `[A-Za-z0-9-]` never reaches a path.
- [ ] Implement; pass; commit.

### Task 2: Config, lines, the sync and its registration

**Files:** `config/cost-databricks-toml.ts` (+ test, `cost-toml.ts` wiring and default test), `finops/databricks-usage-lines.ts` (+ test), `connectors/databricks-usage-sync.ts` (+ test), every site of decision 8, removal tests in a new file.

- [ ] Tests first: config bounds; the mapper (each kind; `list_usd` absent when NULL; unreadable → skipped); the SQL text (the two tables, the bounds, the key order, `usage_unit = 'DBU'`, the price window join); a month written whole; 403 → the host's gap; nothing read until `warehouse_id` is set; a refused host makes no request; the pinned registration lists; `connector remove databricks` removes the companion and its lines in both paths.
- [ ] Implement; pass; commit.

### Task 3: The view and `cost why`

**Files:** `finops/databricks-attribution.ts`, `ipc/cost-why-attribution-databricks.ts`, `ipc/cost-why-rpc.ts` (+ tests in new files; the isolation test for `databricks_usage` in a new file, proven to fail with the source removed from `ATTRIBUTION_SOURCES`).

- [ ] Tests first: shares by tier; unpriced DBUs named; a target with Databricks lines gets the block, one without none; the provider family (`databricks`, `databricks-inc`); S4a/S4b tests unchanged.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

`docs/architecture.md`, `docs/cli-reference.md` (`[cost.databricks]`, the `cost why` block), `docs/roadmap.md` (data FinOps row: Databricks; the row closes), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (D24 list), `.claude/commands/nimbus-file-map.md`. `bun run preflight:fast` → PASS and `bun test packages/gateway packages/cli scripts` (CI's paths). Final review, fix pass, PR `feat(gateway): which dbt model, Airflow task, job, notebook or user used your Databricks DBUs (Phase 8 S4c)`, auto-merge.

## Review record
