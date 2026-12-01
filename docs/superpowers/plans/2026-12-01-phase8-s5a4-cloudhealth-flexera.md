# Phase 8 S5a-4: CloudHealth and Flexera One cost connectors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two read-only cost connectors that feed the cost series from the user's cost-management platform:
- CloudHealth (VMware Tanzu, Broadcom);
- Flexera One (Cloud Cost Optimization).

An aggregator's copy of a bill is never added to a cloud's own.

**Architecture:**
- **Gateway-only cost syncs.** Both connectors have no MCP server, like `aws_billing`, the S1c Backstage connector and S4b's `snowflake_usage`.
- **Priced lines.** Both write PRICED cost lines through `replaceCostLinesForMonth` (D24).
- **The overlap rule.** Both are aggregators of the same cloud bills Nimbus already reads, so the view's overlap rule, today special to Vantage, is generalised to an aggregator set with a fixed precedence.
- **Two PRs:**
  - **S5a-4a:** the overlap rule and CloudHealth (Tasks 1, 2, 4a).
  - **S5a-4b:** Flexera One (Tasks 3, 4b), branched from main after S5a-4a merges.

**Tech Stack:** Bun, TypeScript strict; CloudHealth REST API; Flexera One API. Each fact below cites its primary source.

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5. Owner rulings of 2026-12-01:
- "Flexera/Spot" is Flexera One only. Spot has no billing API; that is a stated bound.
- CloudHealth and Flexera ship from the official docs, with fail-closed parsing and the stated bound "not yet verified against a live account".

## API facts (verified 2026-12-01; anything not listed is unknown and fails closed)

**CloudHealth** (https://apidocs.cloudhealthtech.com/, Broadcom KB 413404 and 418028):
- **Auth:** `Authorization: Bearer <api key>`; also send `Accept: application/json`. The `api_key` query form is never used.
- **Probe endpoint:** `GET https://chapi.cloudhealthtech.com/olap_reports` lists the report-type links.
- **Report:** `GET /olap_reports/cost/history` takes:
  - `interval` (`monthly|weekly|daily|hourly`);
  - `dimensions[]` (up to 4; `time`, `AWS-Account`, `AWS-Service-Category` are documented names);
  - `measures[]` (`cost`);
  - `filters[]` as `dimension:select|reject:members`, where time members are relative indexes (`-1`);
  - `collapse_null_arrays=1`, which replaces an all-null array with one `null`.
- **Response:** `dimensions` is an array of one-key objects, each `{ <name>: [member, …] }`, and each member has a `label`. `data` is nested arrays indexed in dimension order, with one value per measure at the leaf.
- **Unknown:** the daily `time` label format, absolute-date filters, how far back the daily report reaches, and a currency field.

**Flexera One** (https://developer.flexera.com/docs/page/authentication; flexera-public/policy_templates `cost/flexera/cco/focus_report/focus_report.pt` and `new_usage/new_usage.pt`, master on 2026-12-01):
- **Token:** `POST https://login.flexera.{com|eu|au}/oidc/token`, with the `application/x-www-form-urlencoded` body `grant_type=refresh_token&refresh_token=<token>`. The reply is `{ access_token, expires_in, token_type: "Bearer", refresh_token }`; access tokens last 1 hour.
- **API host:** `api.optima.flexeraeng.com` (us), `api.optima-eu.flexeraeng.com` (eu), `api.optima-apac.flexeraeng.com` (au).
- **Billing centers:** `GET /analytics/orgs/<org>/billing_centers?view=allocation_table` with `Api-Version: 1.0` returns an array of `{ id, name, parent_id }`. The top-level centres are those whose `parent_id` is null or absent.
- **Costs:** `POST /bill-analysis/orgs/<org>/costs/aggregated` with `Api-Version: 1.0` and the body:
  - `dimensions` (ids include `vendor`, `vendor_account`, `vendor_account_name`, `service`);
  - `metrics` (`cost_nonamortized_unblended_adj`, `cost_amortized_unblended_adj`, and the two `blended` forms);
  - `billing_center_ids`;
  - `granularity: "day"`;
  - `start_at` and `end_at` as `YYYY-MM-DD`;
  - `filter: null`;
  - `limit: 100000`.
- **Response:** `{ rows: [{ dimensions: {…}, metrics: {…}, timestamp }] }`.
- **Currency:** `GET /bill-analysis/orgs/<org>/settings/currency_code` with `Api-Version: 0.1` returns `{ id, value }`, where `value` is the code.
- **Unknown:** the exact `vendor` strings (handled by the alias map), the `timestamp` format beyond a date-time prefix, pagination beyond `limit`, and whether two metrics in one `costs/aggregated` request are accepted. The templates send one per request; a 400 fails closed as a gap.

## Global Constraints

- No `any`; TypeScript strict. New files are under 500 lines; baselined files never grow (`connector-requirements.test.ts` 550: new tests go in a new file).
- I29: probe row before the probe (`verifyBeforeStore`); the scheduler's `sync.run` row covers the syncs. D24; D48.
- No plaintext credentials: Vault keys only. A token never appears in a log, gap, cursor, error or reason. Every request goes through `fetchSameOriginOnly`, so a redirect never carries the bearer off-origin.
- A month is written whole or not at all. Any unexpected response shape is a gap, never a guessed number.
- No schema change, IPC method, invariant or HITL type. The legacy `COST_SERVICE_IDS` (`cost-item-contract.ts`, item-table `cost_allocation`) is untouched; these connectors write `cost_line` rows only.

## Design decisions

1. **The overlap rule** (`finops/cost-view-input.ts` `chooseSources`).
   - `AGGREGATOR_SOURCES = ["vantage", "cloudhealth", "flexera"]`, in that precedence order.
   - The rule, per provider in the range:
     - an `authoritative` choice wins (unchanged);
     - else, if any non-aggregator source exists, every aggregator is excluded with the existing Vantage reason;
     - else the highest-precedence aggregator present is kept, and each other one is excluded with `another cost platform (<kept>) already reports this provider (set [cost] authoritative to choose)`.
   - Excluded sources are sorted with `codeUnitCompare`. Today's Vantage tests stay unchanged and pass.
2. **Provider canonicalisation.**
   - `focus-csv.ts`'s `PROVIDER_ALIASES` (as a `Map`, so `constructor` never hits `Object.prototype`) and `providerSlug` move to a new `finops/provider-alias.ts` (`canonicalProvider(name): string | null`, where `null` means empty). `focus-csv.ts` imports them, with behaviour unchanged.
   - Both connectors map their provider through it. An empty provider skips the row and leaves the month unwritten.
3. **Accounts: one write scope per connector, never per account.**
   - `billingAccountId` is the connector's scope: `cloudhealth` for CloudHealth (one API key = one org); the org id for Flexera.
   - The cloud account goes in `subAccountId` (CloudHealth: the `AWS-Account` member's `label`; Flexera: `vendor_account`) and its display name in `subAccountName` (Flexera: `vendor_account_name`; CloudHealth: null).
   - So one `replaceCostLinesForMonth(target, lines)` per (provider, month) replaces every account at once. An account dropped on restatement disappears.
4. **Money.**
   - CloudHealth: `cost` → `billedCost`, `effectiveCost: null`, currency `USD` (stated bound: the API reports no currency).
   - Flexera: `cost_nonamortized_unblended_adj` → `billedCost` and `cost_amortized_unblended_adj` → `effectiveCost`, currency from `settings/currency_code`. A missing or non-ISO code is a gap.
   - Both are `priced: true`.
   - **Grain merge:** both mappers sum `billedCost` (and Flexera's `effectiveCost`) across lines sharing `(provider, chargeDay, costLineGrainHash(line))`, as `focus-csv.ts` and `cost-bucket-map.ts` do. Two display names mapping to one grain, or two vendor strings aliasing to one provider, would otherwise trip `cost_line`'s UNIQUE grain constraint and drop the month. `subAccountName` is not in the grain; the first non-null name is kept.
   - **Future days:** a line dated after today (UTC) makes its month a `month_gap` before any write (`ingestSyncedCostLines` throws on it), as `aws-billing-cost-sync.ts` does.
   - **Cursor fields:** `CostSyncCursor` and `decodeCostSyncCursor` in `finops/cost-source-gaps.ts` gain two optional fields:
     - `fullMonths?: string[]` (CloudHealth): months written in full;
     - `providersByScope?: Record<string, Record<string, string[]>>` (Flexera): org id → month → providers.
     - Decoding checks `Object.hasOwn`, refuses a `__proto__` key, requires month keys to match `MONTH_RE`, requires provider strings to be non-empty, and caps sizes (24 months, 16 providers). A malformed field is dropped, never thrown.
5. **CloudHealth** (`cloudhealth`).
   - **Credentials:** Vault key `cloudhealth.api_key`, set with `nimbus connector auth cloudhealth --token <key>`. A gateway-only handler lives in `GATEWAY_ONLY_AUTH_HANDLERS` via `auth-cloudhealth.ts`.
   - **Probe:** in `FULL_CREDENTIAL_PROBES` (`connectors/cloudhealth-credential-probe.ts`), `GET /olap_reports` through `fetchSameOriginOnly`. It expects a 200 with a JSON object body; 401/403 means rejected, and anything else is unconfirmed.
   - **Sync** (`connectors/cloudhealth-sync.ts`, daily interval):
     - One request: `GET /olap_reports/cost/history?interval=daily&dimensions[]=time&dimensions[]=AWS-Account&dimensions[]=AWS-Service-Category&measures[]=cost&collapse_null_arrays=1`, with no time filter, so it returns the report's daily window.
   - **Parse** (pure, `finops/cloudhealth-lines.ts`):
     - `dimensions` must be exactly three one-key objects named `time`, `AWS-Account`, `AWS-Service-Category`, in that order, else a gap naming what was found. `time` is non-empty, and every account and service member has a non-empty string `label`.
     - `data.length === time.length`. Each non-null inner array's length matches the account or service member count, else a gap.
     - Each time member's `label` must be `YYYY-MM-DD`, else a gap (`CloudHealth daily labels are not dates: <first label>`).
     - `data[t][a][s]` is a one-element array holding a finite number or `null` (the `cost` measure), a bare finite number, or `null`. A `null` (or `[null]`) at any level means no cost; any other leaf is a gap.
     - Lines are dated by the time label, with provider `aws`. Azure and GCP reports are a stated bound.
   - **Months** (the report's day set `D`, after the parser):
     - Any label after today (UTC) → gap, and nothing is written.
     - A PAST month (`month < currentMonth`) is written only when `D` holds every calendar day `01..lastDay`. The write replaces the whole month, so a tail-truncated report must never overwrite stored days.
     - The CURRENT month is written only when `D` holds every day `01..lastReported`, contiguously, with `lastReported <= today`.
     - A partly covered month already in `fullMonths` is skipped silently: its full read stands, and the rolling window's leading month is not a gap.
     - A partly covered month never written in full gets a `month_gap`: `CloudHealth's daily window starts on <first day>, so <month> could not be read in full`, or, for a missing tail, `CloudHealth's daily report ends on <last day>, before <month> closed`.
     - A month written in full is added to `fullMonths` (pruned to the last 24).
     - The current month is re-read daily (CloudHealth restates until the month closes).
   - **Errors:**
     - 401/403 → the access gap `run nimbus connector auth cloudhealth --token <key> again`;
     - 429/5xx/network/timeout → retry;
     - malformed JSON or shape → gap.
   - **Cursor:** prefix `nimbus-chl1:` with the months written.
6. **Flexera One** (`flexera`).
   - **Credentials:** Vault keys `flexera.refresh_token`, `flexera.org_id` and `flexera.region` (optional; absent means `us`).
   - **Command:** `nimbus connector auth flexera --token <refresh token> --org-id <id> [--region us|eu|au]`.
     - The RPC params are `flexeraOrgId` and `flexeraRegion`, matching the `snowflake*` style.
     - `--org-id` must match `/^[A-Za-z0-9_-]{1,64}$/` and `--region` must be `us|eu|au`. Both are checked before any probe or write.
   - **Writing keys:** the keys are written with rollback (the `writeKeys` pattern of `auth-snowflake.ts`). With no `--region`, any stored `flexera.region` is deleted.
   - **Configured check:** `DERIVED_CONFIGURED_CHECKS` requires both `flexera.refresh_token` and `flexera.org_id`.
   - **Probe:** in `FULL_CREDENTIAL_PROBES` (`connectors/flexera-credential-probe.ts`), behind `verifyBeforeStore`, each request with `AbortSignal.timeout(PROBE_TIMEOUT_MS)`:
     - the token exchange: 400/401 → `rejected`, 2xx with a string `access_token` → continue, anything else → `unconfirmed`;
     - then `GET settings/currency_code`: 2xx with an ISO-4217 `value` (`/^[A-Z]{3}$/`) → `valid`; 401 → `rejected`; 403 → `unconfirmed` (Flexera's own templates tolerate 403 there); anything else → `unconfirmed`.
   - **Token** (`connectors/_lib/flexera-token.ts`):
     - `exchangeFlexeraToken(fetch, region, refreshToken)` returns `{ accessToken } | { gap: string }`. It sends a form body, holds the token in memory only, and calls through `fetchSameOriginOnly`.
     - 400/401 → `the Flexera refresh token was refused; run nimbus connector auth flexera again`. The body is never read into the message.
     - 5xx → retry.
   - **Sync** (`connectors/flexera-sync.ts`, daily interval, `runCostAccounts` over the one org):
     1. Exchange the token.
     2. Read the currency.
     3. List the billing centres and keep the top-level ones. None means a gap.
     4. Per month in the window, `POST costs/aggregated` with:
        - dimensions `vendor`, `vendor_account`, `vendor_account_name`, `service`;
        - the two unblended metrics;
        - those centres;
        - `granularity: "day"`;
        - `start_at` = the 1st and `end_at` = the next month's 1st, or tomorrow for the current month;
        - `filter: null`, `limit: 100000`.
   - **Parse** (pure, `finops/flexera-lines.ts`):
     - `rows` must be an array, with fewer than 100000 entries; exactly 100000 is treated as truncated → `month_gap`.
     - Each row's `timestamp` must start with `YYYY-MM-DD` inside the month and not after today (UTC).
     - `vendor` and `service` must be non-empty trimmed strings, with `canonicalProvider(vendor) !== null`.
     - `vendor_account` and `vendor_account_name` may be `string | null | undefined`: blank or missing → `null`, any other type → a bad row (as `nullableId` in `cost-bucket-map.ts`). Org-level charges such as support, credits and tax carry no account.
     - Both metrics must be finite numbers.
     - Every row of the month is mapped before any provider is written. One bad row leaves the whole month unwritten.
   - **Writes:** rows are grouped by canonical provider, with one `replaceCostLinesForMonth` per provider. A provider recorded in `providersByScope[orgId][month]` but absent now is written `[]` (restatement removes it).
   - **Cursor updates** happen per write, never per month:
     - a successful non-empty write adds the provider;
     - a successful `[]` clear removes it;
     - a failed clear keeps it, to retry next run.
     - The returned cursor carries the map even when the month returns `retry`. Keying by org id means a re-auth to another org never clears the old org's providers through the new one.
   - **Pre-flight, memoised:** steps 1–3 (token, currency, billing centres) run lazily through a memoised `once()` inside `runCostAccounts`'s month fetch, so a 429, 5xx or network retry keeps `prev.gaps`, `prev.synced` and `prev.pending` (the `aws-billing-cost-sync.ts` pattern).
   - **The token form body** is built with `URLSearchParams`.
   - **Errors:** 400 → gap naming the status (there is no fallback granularity); 401/403 → access gap; 429/5xx → retry.
   - **Cursor:** prefix `nimbus-flx1:` with, per month, the providers written.
7. **Registration** (each connector, at every site `snowflake` touched, minus `SHARED_CREDENTIAL_GRANTS`, which neither needs):
   - **Catalog and service ids:** catalog meta; `connector-catalog.ts` id and a daily interval (`24 * 60 * MIN1`, like `aws_billing`); oauth-unsupported.
   - **Secrets:** the secrets manifest (`CONNECTOR_VAULT_SECRET_KEYS`, with `OPTIONAL_SECRET_KEYS` for `flexera.region`).
   - **Sync wiring:** the rate limiter; `COST_SYNC_SERVICES` in `cost-sync-capabilities.ts`; `COST_SYNC_CURSOR_PREFIXES`; `finops-syncables.ts` + its pinned test.
   - **Auth handlers:** `GATEWAY_ONLY_AUTH_HANDLERS` (`auth-gateway-only.ts`); `FULL_CREDENTIAL_PROBES` (`credential-probe.ts`); `DERIVED_CONFIGURED_CHECKS` (Flexera).
   - **CLI:**
     - `flags.ts` gains `--org-id` (`flexeraOrgId`) and `--region` (`flexeraRegion`);
     - `auth-env.ts`, the appliers (`auth-appliers-flexera.ts`, a new file), `vaultPatServices` and `help.ts`.
   - **Requirements:** `TOKEN_CONNECTOR_AUTH_FLAGS` in `extensions/connector-requirements.ts` (489/500): `cloudhealth: "--token <api_key>"`, `flexera: "--token <refresh_token> --org-id <id>"`.
   - **Docs:** the `SECURITY-INVARIANTS.md` D24 list.
8. **Removal:** both connectors are standalone with every key in the manifest, so `connector.remove` clears the keys (including the optional `flexera.region`), the lines and `scheduler_state`. Tests prove it.
9. **Docs:**
   - **Stated bounds:**
     - neither connector is verified against a live account;
     - CloudHealth is AWS-only, reads only the daily window its report returns, and is USD-only;
     - Flexera's pagination is bounded by `limit`;
     - Spot is not supported.
   - **Overlap rule:** its aggregator text in `cli-reference.md`'s cost section.

## Review Focus

1. **Double counting:** an aggregator summed with a cloud sync, a FOCUS import or another aggregator for the same canonical provider and day; a vendor display name (`Amazon Web Services`) escaping the alias map.
2. **Secrets:** the Flexera refresh token or access token, or the CloudHealth key, in any log, gap, cursor or error; a token-endpoint error body echoed; a redirect carrying the bearer.
3. **Guessed numbers:** an unknown dimension, metric or time label; a truncated row set; a missing currency.
4. **Partial months:** a partly-covered CloudHealth month overwriting a full one; a Flexera provider left behind after restatement; an account left behind (the scope-level `billingAccountId`).
5. **Removal and re-auth:** removal clears every key and the lines; re-auth without `--region` clears the old region.

---

### Task 1: The overlap rule and provider canonicalisation (S5a-4a)

**Files:** `finops/provider-alias.ts` (+ test), `finops/focus-csv.ts` (import), `finops/cost-view-input.ts`, `finops/cost-view-aggregators.test.ts` (new), `finops/cost-source-gaps.ts` (the two cursor fields + a new sibling test file).

- [ ] Tests first:
  - `canonicalProvider` maps `Amazon Web Services`, `AWS`, `Microsoft Azure`, `Google Cloud` and `GCP` correctly, returns null for an empty or whitespace name, and maps `constructor` to the slug `constructor`.
  - The cursor codec round-trips `fullMonths` and `providersByScope`, and drops a `__proto__` key, a bad month key or an oversized map.
  - Overlap cases:
    - raw + aggregator → aggregator excluded;
    - CloudHealth + Flexera only → CloudHealth kept, Flexera named;
    - Vantage + CloudHealth → Vantage kept;
    - authoritative `flexera` overrides;
    - a FOCUS import + an aggregator → aggregator excluded.
  - The existing Vantage and FOCUS tests pass unchanged.
- [ ] Implement; pass; commit.

### Task 2: CloudHealth (S5a-4a)

**Files:**
- `connectors/cloudhealth-sync.ts`, `connectors/cloudhealth-credential-probe.ts`, `finops/cloudhealth-lines.ts`;
- `ipc/connector-rpc-handlers/auth-cloudhealth.ts`;
- the CLI applier;
- the registration sites of decision 7;
- tests in new files, including `extensions/connector-requirements-cloudhealth.test.ts`.

- [ ] Tests first:
  - **The parser:**
    - three dimensions in order, else a gap;
    - a non-date label → gap;
    - `collapse_null_arrays` nulls at each level;
    - a non-numeric leaf → gap;
    - lines carry `billingAccountId: "cloudhealth"` and the account in `subAccountId`.
  - **Months:**
    - a fully covered past month is written in one call and joins `fullMonths`;
    - a past month missing its last two days is not written (stored days survive) and gets the tail gap;
    - an interior missing day → not written;
    - the current month covered `01..yesterday` is written;
    - a label after today → gap and nothing written;
    - the leading partial month already in `fullMonths` → no write, no gap;
    - the same month never written → the window gap;
    - two services sharing a label merge into one line.
  - **Errors:** 401 → access gap; 503 → retry.
  - **The probe:**
    - Bearer header;
    - a redirect off-origin is refused;
    - a non-object body is unconfirmed;
    - the probe row comes first.
  - **Requirements:** the requirements line suggests `--token <api_key>`.
  - **Removal and pins:**
    - removal clears the key and lines;
    - the pinned registration lists.
- [ ] Implement; pass; commit.

### Task 3: Flexera One (S5a-4b)

**Files:**
- `connectors/flexera-sync.ts`, `connectors/flexera-credential-probe.ts`, `connectors/_lib/flexera-token.ts`, `finops/flexera-lines.ts`;
- `ipc/connector-rpc-handlers/auth-flexera.ts`;
- the CLI: `flags.ts`, `auth-env.ts`, `auth-appliers-flexera.ts`, `help.ts`;
- the registration sites;
- tests in new files.

- [ ] Tests first:
  - **The token exchange:**
    - the form body and region host;
    - 400 → access gap whose text contains neither token nor body.
  - **Auth:**
    - `--org-id` with `/`, `..` or `?` refused;
    - `--region xx` refused;
    - a partial Vault failure rolled back;
    - re-auth without `--region` deletes the old region.
  - **The sync:**
    - billing centres keep only top-level ones;
    - the request body is exactly as decision 6;
    - 100000 rows → `month_gap`;
    - a bad timestamp or one after today → the month unwritten;
    - an empty `service` → the month unwritten;
    - a null `vendor_account` → a line with `subAccountId: null`;
    - two `vendor` strings aliasing to `aws` on one grain → merged;
    - a failed `[]` clear keeps the provider in the cursor, and the cursor survives a `retry`;
    - a 429 on month 2 keeps month 1's gaps and synced state;
    - the probe's verdict table;
    - providers are canonicalised;
    - a provider absent on restatement is written `[]`;
    - the currency comes from `settings/currency_code`, and a missing one → gap.
  - **Configured check and removal:**
    - `DERIVED_CONFIGURED_CHECKS` holds that `org_id` alone is not configured;
    - removal clears all three keys.
- [ ] Implement; pass; commit.

### Task 4a / 4b: Docs, preflight, review, PR (once per PR)

- **Docs:** `docs/cli-reference.md`, `docs/architecture.md`, `docs/roadmap.md`, `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (the D24 list), `.claude/commands/nimbus-file-map.md`.
- **Checks:** preflight; the full suite on CI's paths.
- **Review:** final review; fix pass.
- **PRs** (auto-merge):
  - (a) `feat(gateway): CloudHealth cost connector and an aggregator overlap rule that never double-counts (Phase 8 S5a-4a)`;
  - (b) `feat(gateway): Flexera One cost connector (Phase 8 S5a-4b)`.

## Review record

- **Round 1 (Antigravity, CHANGES REQUIRED).** Six binding findings applied:
  1. Provider canonicalisation through a shared alias map.
  2. The CloudHealth request and parse were rebuilt on the documented shape: up to 4 dimensions, no `..` filter, the daily window with whole-month coverage, the probe's object body and `fetchSameOriginOnly`.
  3. A scope-level `billingAccountId`, with the account in `subAccountId` and Flexera's restated providers cleared.
  4. The Flexera probe, validation, rollback, region clearing, and the API contract, verified from Flexera's auth docs and policy templates (`costs/aggregated` on the Optima host, billing centres, currency endpoint, day granularity, the `limit` truncation gate, no month fallback).
  5. The registration list was corrected (`TOKEN_CONNECTOR_AUTH_FLAGS` for both, `GATEWAY_ONLY_AUTH_HANDLERS`, `FULL_CREDENTIAL_PROBES`, the CLI flags, `DERIVED_CONFIGURED_CHECKS`, no `SHARED_CREDENTIAL_GRANTS`).
  6. Precise steps: RPC params, the money mapping, error classes, the interval, files per task.
- **Non-binding taken:** sorted exclusions, the `COST_SERVICE_IDS` note, the removal test for the optional key, and the CloudHealth USD bound. The month-level fallback was dropped instead of documented.
- Round 2 (Antigravity, CHANGES REQUIRED): four binding findings applied: (1) CloudHealth coverage needs every contiguous day (whole month for a past month), refuses future labels, skips a leading partial month already read in full, and gives honest gap text; (2) both mappers merge colliding grains; (3) the cursor codec gains `fullMonths` and `providersByScope` (by org), Flexera updates providers per write and keeps the map on retry, and future rows are refused; (4) Flexera accepts null accounts and refuses an empty vendor or service. Non-binding taken: the probe verdict table and timeouts, the two-metrics unknown, `URLSearchParams`, the memoised pre-flight, CloudHealth shape checks, the `Map` alias lookup. D11: Vault access goes through the connector-secret helpers.
- Round 3 (Antigravity, APPROVED). Non-binding notes for the implementer: CloudHealth's grain merge keeps `effectiveCost` null when both sides are null (the `focus-csv.ts` rule, not `cost-bucket-map.ts`'s `?? 0`); Flexera's blank account maps to `null` directly, not through `nullableId` (which refuses `""`).
