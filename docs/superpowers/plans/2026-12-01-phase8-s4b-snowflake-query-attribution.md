# Phase 8 S4b — Snowflake query-cost attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `nimbus cost why <target>` says which dbt model, Airflow task, query tag or user used the Snowflake warehouse credits behind the target's Snowflake spend, with the share it can attribute and the warehouse idle time named, never added to the totals.

**Architecture:** A new companion sync `snowflake_usage` (of `snowflake`) authenticates with **key-pair signing** (owner ruling 2026-12-01): the Vault holds the Snowflake user and its RSA private key, and the gateway mints a fresh RS256 JWT for each run. It runs one SQL API statement per (account, month) over `SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY` (per-query compute credits) and `WAREHOUSE_METERING_HISTORY` (the warehouse's compute credits, so idle time is named), aggregated in SQL per (day, warehouse, attribution key), and stores QUANTITY-ONLY lines (credits) exactly as S4a stores BigQuery TiB. `ATTRIBUTION_SOURCES` gains `snowflake_usage`; the S4a view is generalised to a unit and an optional price; `cost why` shows a Snowflake block beside the BigQuery one.

**Tech Stack:** Bun/TS strict, `node:crypto` (RSA, SHA-256, RS256), bun:sqlite, Snowflake SQL API v2.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § 5 S4. Precedent: S4a (`docs/superpowers/plans/2026-12-01-phase8-s4a-bigquery-query-attribution.md`, merged in #2275).

## Global Constraints

- Read-only. One statement per (account, month) run plus its polls and partitions. D24 (writes only through `replaceCostLinesForMonth`), D48 (`finops/` pure), I29 (the scheduler's `sync.run` egress row, as every companion), no `any`, new files under 500 lines, baselined files never grow.
- **Credentials:** the private key never leaves the gateway process: read from the Vault for the run, used to sign, never logged, never in a cursor, error or IPC reply. The JWT lives for at most 59 minutes and is never stored.
- No double counting: the lines carry no money (`priced: false`); an estimate is printed only when `[cost.snowflake] credit_price_usd` is set, and never added to a total.
- Stacked on nothing: branch from `origin/main` (S4a is merged).

## Facts this plan relies on (primary sources, checked 2026-12-01)

- `QUERY_ATTRIBUTION_HISTORY` (https://docs.snowflake.com/en/sql-reference/account-usage/query_attribution_history): `QUERY_ID`, `PARENT_QUERY_ID`, `ROOT_QUERY_ID`, `WAREHOUSE_NAME`, `QUERY_TAG`, `USER_NAME`, `START_TIME`, `END_TIME`, `CREDITS_ATTRIBUTED_COMPUTE` ("doesn't include warehouse idle time"), `CREDITS_USED_QUERY_ACCELERATION`; latency up to eight hours; queries of about 100 ms or less are not attributed; data from mid-August 2024; visible to the `USAGE_VIEWER` or `GOVERNANCE_VIEWER` database role.
- Key-pair JWT (https://docs.snowflake.com/en/developer-guide/sql-api/authenticating): `iss = <ACCOUNT>.<USER>.SHA256:<fp>`, `sub = <ACCOUNT>.<USER>`, both uppercase, account periods replaced by hyphens (an account locator loses its region); `fp` = base64 of SHA-256 over the public key's DER `SubjectPublicKeyInfo`; RS256; valid at most one hour; headers `Authorization: Bearer <jwt>`, `X-Snowflake-Authorization-Token-Type: KEYPAIR_JWT`.
- SQL API (https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests, .../handling-responses): `POST /api/v2/statements` with `statement`, `timeout`, `warehouse`, `role`, positional `bindings` (`{"1": {"type": "TEXT", "value": "..."}}`), `requestId` for safe retries; 200 = finished, 202 = running (`statementHandle`), 422 = failed; poll `GET /api/v2/statements/{handle}`; `resultSetMetaData.rowType` names the columns, `partitionInfo` lists partitions, `data` is rows of strings (NULL as `null`); partition N via `GET ...?partition=N` (gzip, no metadata).

## Design decisions (reviewer to confirm)

1. **Credentials and the auth flow.** New Vault keys `snowflake.user` and `snowflake.private_key` (an unencrypted PKCS#8 PEM; an encrypted key is refused with a message saying so; stated bound). `nimbus connector auth snowflake` gains `--user <name> --private-key-file <path>` (the CLI reads the file; the existing `--token` path is unchanged and still feeds the MCP connector). The gateway handler verifies before storing: it parses the key (`createPrivateKey`), mints a JWT and runs `SELECT CURRENT_USER()` through the SQL API (an I29 egress row first), then stores both keys. `snowflake.account` is shared with the existing connector. (The key crosses the local IPC socket like every PAT today; the post-Phase-8 `connector.auth` redesign covers it.)
2. **JWT** (`connectors/_lib/snowflake-keypair-jwt.ts`, pure apart from `node:crypto`): `mintSnowflakeJwt({ account, user, privateKeyPem, nowMs }) → string`; account identifier = the stored account with everything from the first `.` removed unless it contains `.global`, then `.`→`-`, uppercase; user uppercase; `exp = iat + 59 min`.
3. **SQL client** (`connectors/_lib/snowflake-sql.ts`): `runSnowflakeStatement(ctx, deps, { account, jwt, statement, bindings, warehouse, role, columns, label })` → rows by column or a failure: `async=true` POST with a `requestId`, polls on 202 (at most 6, then a `month_gap`), 422 → `gap` with Snowflake's code only (never its message text, which can echo SQL), 401/403 → the access gap, 429 → retry with the limiter penalised, partitions fetched in order and the total checked against `numRows` (else `month_gap`), a missing column → `month_gap`. Host `https://<account>.snowflakecomputing.com` built from the stored, `isSafeHostIdentifier`-checked account; same-origin fetch only.
4. **The statement** (one per (account, month); `TIMESTAMP_LTZ` bounds bound as TEXT and cast, the month in UTC; the current month ends at today's 00:00 UTC, so a half-attributed day is never written):
   - `q`: `QUERY_ATTRIBUTION_HISTORY` rows in the window → `DATE(START_TIME)` UTC, `WAREHOUSE_NAME`, credits = `CREDITS_ATTRIBUTED_COMPUTE + COALESCE(CREDITS_USED_QUERY_ACCELERATION, 0)`, the key in order: dbt (`TRY_PARSE_JSON(QUERY_TAG):node_id`), Airflow (`dag_id` and `task_id` in the JSON tag), a plain query tag (`tag:<first 100 chars>`), user (`user:<USER_NAME>`), else none;
   - `m`: `WAREHOUSE_METERING_HISTORY` `CREDITS_USED_COMPUTE` per (day, warehouse);
   - the result: the `q` aggregates, plus one `idle` row per (day, warehouse) = `GREATEST(m - SUM(q), 0)` (attribution `warehouse-idle:<warehouse>`, kind `idle`).
   Child queries of a procedure have their own rows; no parent double counting is documented; stated as documentation-verified.
5. **Lines** (`finops/snowflake-usage-lines.ts`, pure, owns the columns and `SNOWFLAKE_USAGE_SOURCE`): `source = "snowflake_usage"`, `provider = "snowflake"`, `billingAccountId = <account>`, `subAccountId = <warehouse>`, `serviceName = "Snowflake"`, `priced = false`, `billedCost = 0`, `consumedQuantity = credits`, `consumedUnit = "credits"`, tags `attribution`, `attribution_kind` (`dbt|airflow|tag|user|none|idle`), `pricing = "credits"`. A month with an unreadable row is not written.
6. **The view, generalised** (`finops/warehouse-attribution.ts`): `warehouseAttribution(lines, { unit: "TiB" | "credits", price: number | null })`; tiers pipeline (dbt, airflow, dbt_run, **tag**), user only, unattributed (none and **idle**, idle named `(warehouse idle)` in the keys); with `price === null` the text shows credits and no money. `attributionText` takes a heading prefix (`BigQuery queries in …` / `Snowflake warehouses in …`). S4a's output is byte-identical (its tests unchanged).
7. **`cost why` surface:** `ipc/cost-why-attribution.ts` gains a Snowflake block computed the same way: the target's lines in the current range with `provider = "snowflake"` (from a FOCUS import or Vantage; Nimbus has no Snowflake billing sync of its own) name the scope; no such lines → no block (stated bound); the sync's cursor gaps shown as for BigQuery; no `[cost.snowflake]` configured → one Gap line.
8. **Config** `[cost.snowflake]` (`config/cost-snowflake-toml.ts`): `warehouse` (the warehouse that runs the statement; nothing is read until set), `role` (optional; must hold `USAGE_VIEWER` or `GOVERNANCE_VIEWER`), `credit_price_usd` (optional, 0 < x ≤ 100). Wired like `[cost.bigquery]` (cost-toml, finops-options).
9. **Registration:** every site `bigquery_jobs` uses (catalog meta, connector-catalog incl. `CREDENTIALS_REUSED_FROM: snowflake`, oauth-unsupported, secrets manifest `snowflake_usage: []` + `SHARED_CREDENTIAL_GRANTS` for `snowflake`, connector-configured (configured when `snowflake.account`, `.user` and `.private_key` are all present) and its pinned test, cost-sync-capabilities, rate-limiter `Provider` + `DEFAULT_QUOTAS`, cursor prefix `nimbus-sfu1:`, removal, index-boot, finops-syncables + its pinned test, finops-options) plus the `snowflake` entries of `CONNECTOR_VAULT_SECRET_KEYS` (the two new keys).

## Review Focus

1. The private key or a JWT appearing in any log, error, cursor, gap, IPC reply or test snapshot.
2. A JWT that Snowflake would reject: account identifier normalisation (locator with region, org-account, `.global`), case, fingerprint encoding.
3. Partial reads: a 202 that never finishes, a partition fetch failing, `numRows` not matching, a 422 — never a partial month.
4. Idle credits never negative, and a warehouse with metering but no attributed queries shows 100% idle (not "no data").
5. S4a's BigQuery output byte-identical after the view is generalised.

---

### Task 1: Key-pair JWT and the SQL client

**Files:** Create `connectors/_lib/snowflake-keypair-jwt.ts` (+ test), `connectors/_lib/snowflake-sql.ts` (+ test).

- [ ] **Step 1 (JWT test):** generate an RSA key pair in the test (`generateKeyPairSync`); the token's header is RS256, `iss`/`sub` follow the rules for `xy12345.us-east-2.aws`, `myorg-myaccount` and `myorg-acct.global`, the fingerprint equals base64(SHA-256(SPKI DER)), the signature verifies with the public key, `exp - iat = 3540`; an encrypted PEM throws a named error. Run: fails (module missing).
- [ ] **Step 2:** implement; pass.
- [ ] **Step 3 (SQL client test, injected fetch):** a 200 single-partition read; a 202 then 200 poll; two partitions joined and checked against `numRows`; a partition 500 → retry/gap, never partial; 422 → gap naming only the error code; 401 → the access gap; a missing column → `month_gap`; the request carries `Authorization: Bearer`, `X-Snowflake-Authorization-Token-Type: KEYPAIR_JWT`, `warehouse`, `role`, bindings, a `requestId`; no response body text in any returned reason. Run: fails.
- [ ] **Step 4:** implement; pass; commit `feat(gateway): Snowflake key-pair JWT and SQL API client (Phase 8 S4b)`.

### Task 2: Credentials and `connector auth snowflake --user --private-key-file`

**Files:** the Snowflake auth handler (`ipc/connector-rpc-handlers/`), the CLI applier (`commands/connector/auth-appliers-*.ts`) and the CLI flag parser, `connector-secrets-manifest.ts`.

- [ ] Tests first: the CLI reads the key file and sends user + key; the handler refuses a missing user or an unparsable/encrypted key before any request; it verifies (egress row first, then `SELECT CURRENT_USER()`), stores `snowflake.user` and `snowflake.private_key` only after success, and never echoes the key; the existing `--token` flow is unchanged.
- [ ] Implement; pass; commit.

### Task 3: Config, lines, the sync and its registration

**Files:** `config/cost-snowflake-toml.ts` (+ test, loader wiring, `cost-toml.test.ts` default), `finops/snowflake-usage-lines.ts` (+ test), `connectors/snowflake-usage-sync.ts` (+ tests in new files), every site of decision 9.

- [ ] Tests first: config bounds; the mapper (each kind, idle rows, unreadable → skipped); the SQL text (the two views, the window bounds, the key order, `GREATEST(..., 0)`); a month written whole; 403 → that account's gap; a JWT minted per run (two runs, two tokens); nothing read until `warehouse` is set; the pinned registration lists.
- [ ] Implement; pass; commit.

### Task 4: Generalise the view; the Snowflake block in `cost why`

**Files:** `finops/warehouse-attribution.ts`, `finops/cost-view-input.ts` (`ATTRIBUTION_SOURCES`), `ipc/cost-why-attribution.ts` (+ tests).

- [ ] Tests first: S4a's view tests unchanged and green; credits with no price print no money; idle named; the isolation test extended to `snowflake_usage`; a target with Snowflake lines gets the block, one without gets none.
- [ ] Implement; pass; commit.

### Task 5: Docs, preflight, review, PR

`docs/architecture.md`, `docs/cli-reference.md` (`[cost.snowflake]`, the auth flags, the `cost why` block), `docs/roadmap.md` (data FinOps row: Snowflake), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (D24 list), `.claude/commands/nimbus-file-map.md`, the user-guide connectors page for the new auth flags. `bun run preflight:fast` → PASS and `bun test packages/gateway packages/cli scripts` (CI's paths). Final review, fix pass, PR `feat(gateway): which dbt model, Airflow task, tag or user used your Snowflake credits (Phase 8 S4b)`, auto-merge.
