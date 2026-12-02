# Phase 8 S5a-2: Climatiq spend-based carbon estimates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Climatiq estimates kgCO2e from the owner's own stored cloud spend (owner ruling 2026-12-01: "Climatiq is a calculator over your own data"). The estimates become a second carbon source beside Cloud Carbon Footprint (S5a-1), shown by `nimbus cost carbon` and never summed with it.

**Architecture:**
- A gateway-only sync, `climatiq`, with Vault key `climatiq.api_key`.
- Once per closed month, it reads the month's de-duplicated spend through a new read-only capability (the same source rules as `nimbus cost`). It sends one batched `POST /procurement/v1/spend/batch`, one item per (provider, service, currency).
- It spreads each item's kgCO2e over the item's days in proportion to their spend, and stores the days as carbon lines (S5a-1's quantity-only shape) through `replaceCostLinesForMonth`.
- A month whose spend did not change since its last estimate is not sent again.

**Tech Stack:** Bun, TypeScript strict; Climatiq API (https://www.climatiq.io/docs/api-reference/procurement, /batch-endpoints, /errors).

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5; owner ruling P8-5 and the S5a rulings of 2026-12-01. Depends on S5a-1 (carbon lines, `CARBON_SOURCES`, the carbon view and `cost.carbon`).

## API facts (Climatiq's own docs, read 2026-12-02; anything else is UNVERIFIED and fails closed)

- **Auth:** `Authorization: Bearer <key>`; base `https://api.climatiq.io`.
- **Spend estimate:** `POST /procurement/v1/spend`. The body is `{ activity: { activity_id } | { classification_type, classification_code }, spend_year, spend_region (UN/LOCODE country), money, money_unit }`. The response is `{ estimate: { co2e, co2e_unit, co2e_calculation_method, emission_factor: { id, activity_id, source, year, region, ... } }, notices: [...] }`.
- **Batch:** `POST /procurement/v1/spend/batch` takes a JSON array of up to 100 bodies. It answers `200 { results: [...] }` in request order; each result is a success or `{ error, error_code, message }`. Over 100 → `400 batch_limit_exceeded`.
- **Errors:** the body is `{ error, error_code, message }`.
  - 400 `invalid_input`, `no_emission_factors_found`;
  - 401/403;
  - 429 `quota_exceeded` / `temporarily_rate_limited`;
  - 503 with `Retry-After`.
- **Billing:** every successful item is billed as one call. The free tier's call limit is UNVERIFIED (a 250/month figure is unconfirmed).
- **Terms:** calculated Results may be retained (EXIOBASE partner terms). EXIOBASE factor data may NOT be cached, so no factor (kg per currency unit) is ever stored or reused. Every stored figure is a Result for that item's own money.
- **Activity:** no cloud-specific factor is documented. The closest is `professional_services-type_computer_related_services-basis_product` (EXIOBASE). Its id is UNVERIFIED from the API, so it is configurable and a `no_emission_factors_found` is a stated gap.

## Global Constraints

- No `any`; TypeScript strict. New files under 500 lines; baselined files never grow.
- I29: the probe's egress row precedes the probe (`verifyBeforeStore`); the sync's is the scheduler's `sync.run`.
- D24: carbon lines are written only through `replaceCostLinesForMonth`. D48: `finops/` is pure. D24's SyncContext boundary: the sync reads spend ONLY through the new capability, never `ctx.db`.
- No plaintext credentials; the key appears in no log, gap, cursor or error.
- Outbound data is aggregated money per (provider, service, currency, month) plus the year and the configured country. Never accounts, resource ids, tags or names beyond the service name.
- A month is written whole or not at all. Carbon is never summed with another carbon source or with cost.
- No schema change, invariant, HITL type or new IPC method (S5a-1's `cost.carbon` gains the source).

## Design decisions

1. **The spend read** (new capability `readCostViewSpendForMonth(month)` in `sync/cost-sync-capabilities.ts`, granted only to `climatiq`):
   - It returns `ReadonlyArray<{ provider, serviceName, currency, chargeDay, amount }>` for the month.
   - The amount is summed `billedCost` over the lines `gatherCostViewInput` keeps under the owner's `[cost]` config, so the same source rules (authoritative, aggregator overlap, FOCUS days) apply and no bill is counted twice.
   - Carbon and attribution sources are already excluded.
   - The implementation lives in a new pure `finops/cost-spend-read.ts` called from the capability.
   - A static rule names the capability only in the capability file and `climatiq-sync.ts`.
2. **Which months:**
   - Only CLOSED months: `month < current`, from `requiredCostMonths`' window and pending months, using `runCostAccounts` over the one scope `climatiq`.
   - The cursor gains `spendHash?: Record<month, string>`: the SHA-256 of the canonical sorted spend rows sent for that month. A month whose current spend hash equals the stored one is skipped (no call).
   - Stated bound: the current month is not estimated until it closes.
3. **The request:**
   - Items are grouped by (provider, serviceName, currency) with the month's total `money` (positive totals only; a zero or credit-net group is skipped and counted).
   - Each item: `{ activity: { activity_id: <[cost.climatiq] activity_id> }, spend_year: <year>, spend_region: <[cost.climatiq] region, default "US">, money, money_unit: <currency lowercased> }`.
   - Batches of at most 100, sequential, through `fetchSameOriginOnly` with a 120 s deadline.
   - A month with more than `[cost.climatiq] max_items` (default 300) groups is a month gap, not a silent cut.
4. **The answer:**
   - Every item must succeed with a finite `co2e >= 0`.
   - `co2e_unit` must be `kg` (`t` is converted ×1000, anything else is a gap).
   - Any per-item error leaves the whole month unwritten:
     - `no_emission_factors_found` → the gap `Climatiq has no emission factor for <activity_id> in <region>`;
     - `invalid_input` → the gap naming `error_code` only;
     - 401/403 → the access gap;
     - 429 `quota_exceeded` → the gap `the Climatiq plan's call quota is used up`, pending, not retried that run;
     - `temporarily_rate_limited`, 503 or 5xx → retry.
5. **Lines** (`finops/climatiq-lines.ts`, pure):
   - Each item's kg is spread over its days in proportion to each day's share of the item's money (exact under the spend-based model; no factor is derived or kept).
   - One carbon line per (day, provider, service). It uses S5a-1's carbon-line shape with `source: "climatiq"` and `billingAccountId: "climatiq"`, and the tags `{ carbon_source: "climatiq", method: <co2e_calculation_method>, factor: <emission_factor.id>, basis: "spend" }`.
   - No `kwh` tag.
   - Writes go per provider; restatement clears use S5a-4b's `readOwnCostProvidersForMonth`.
6. **Config** `[cost.climatiq]` (new `config/cost-climatiq-toml.ts`): `activity_id` (string, default as above), `region` (two-letter country, default `US`), `max_items` (1..1000, default 300). It is registered in `config explain`.
7. **The connector:**
   - **Auth:** `nimbus connector auth climatiq --token <key>`. It is gateway-only, through `auth-climatiq.ts`.
   - **Probe:** `GET /data/v1/search?query=computer&data_version=^0&results_per_page=1`. 200 with a JSON object → valid; 401/403 → rejected; else unconfirmed. The probe makes a free search call, never a billed estimate.
   - **Registration:** every site S5a-4a's CloudHealth used, plus `CARBON_SOURCES`.
   - **Removal:** clears the key and the lines.
8. **The view:** S5a-1's carbon view shows Climatiq as its own source block ("spend-based estimate, EXIOBASE, not provider-specific"), never summed with CCF.

## Round 1 amendments (binding unless marked)

9. **The `[cost]` config reaches the spend read.** `SyncCapabilityDeps` (`sync/sync-capabilities.ts`) gains `configDir?: string`, threaded from `scheduler.ts`'s capability build (the scheduler already holds the paths) into `buildCostSyncCapabilities(db, serviceId, { configDir })`. `readCostViewSpendForMonth` loads `[cost]` per call (`loadNimbusCostFromConfigDir`), so `authoritative` and `[cost.jenkins]` apply exactly as in `nimbus cost`. With no `configDir` the capability refuses ("not available"), never falling back to defaults. A test proves an `authoritative` choice changes what is sent.
10. **No re-billing.**
    - The cursor (`CostSyncCursor`, `decodeCostSyncCursor` in `finops/cost-source-gaps.ts`) gains `inputHash?: Record<month, string>`: the SHA-256 of the canonical (spend rows, `activity_id`, `region`, `max_items`) sent for that month.
    - A month is sent only when its input hash differs from the stored one. A config change re-estimates it; an unchanged input never does.
    - On a non-transient failure (any per-item `invalid_input` or `no_emission_factors_found`, a non-kg unit, or the `max_items` gap), the month's input hash is STILL recorded, with the month gap. The same failing input is not re-sent (and re-billed) on later runs. Only a changed input (spend or config) retries it.
    - Transient failures (429 `temporarily_rate_limited`, 503, 5xx, network) record nothing and retry.
    - `429 quota_exceeded` is an account `gap` (it stops the run) and records nothing.
    - The decoder caps the map at 24 months and checks `MONTH_RE` keys and 64-hex values, as S5a-4's fields do.
    - Tests:
      - a batch with one failing item is not re-sent next run (no call);
      - a changed `activity_id` re-sends;
      - a quota gap stops the run.
11. **The spread never goes negative.** The money and days are taken per group, and a group is sent only with a positive monthly total. The spread uses each day's POSITIVE spend only: weight = `max(day, 0) / Σ max(day, 0)`, so credits change the monthly money sent but never yield a negative or credit-dated carbon line. A day with no positive spend gets no line. Tests cover a group with a credit day: no line on it, kg conserved.
12. *(non-binding, taken)*
    - `readCostViewSpendForMonth` joins `COST_CAPABILITY_NAMES` (refused for every other service) and the static rule.
    - The current month returns `{ kind: "ok", pending: true }` with no call, so a closed month is picked up even when the gateway was off on days 1–5.
    - Groups are keyed by (provider, service, currency), and carbon lines are aggregated by (day, provider, service) before writing (one currency-independent line per grain).
    - The limiter is acquired per batch and penalised on 429.
    - A previously estimated month whose positive spend is now zero is cleared with `[]`.
    - The probe URL-encodes `data_version=%5E0`.

## Round 2 amendments

13. **`configDir` reaches the capability in production.**
    - `SyncRuntimeContext` (`sync/types.ts`) gains `configDir?: string`.
    - `platform/assemble.ts` already holds `paths.configDir` when it builds the scheduler's runtime context. It sets the field, with a net-zero edit to the baselined file.
    - `SyncScheduler.contextForService` passes it into `buildSyncCapabilities`, which hands it to `buildCostSyncCapabilities`.
    - A wiring test over the real `createSchedulerWithMesh` harness proves `climatiq`'s capability is not refused.
14. **A config error fails closed.** When `gatherCostViewInput` reports `configError !== null`, `readCostViewSpendForMonth` returns `{ error: <configError> }`.
    - The sync records the account gap `nimbus.toml [cost] has an error (<message>); fix it before Climatiq estimates are sent`.
    - It makes no call and records no `inputHash`.
    - A test with a malformed `[cost]` makes no request.
15. *(non-binding, taken)*
    - **A failed input keeps its gap.** `inputHash` stores `{ hash, gap? }`. A skipped month whose recorded input failed returns `month_gap` with the stored text (no call), so the gap stays visible until the input changes.
    - **Merging lines.** When carbon lines of one (day, provider, service) are merged across currency groups, `factor` and `method` are kept only when all groups agree, and otherwise set to `mixed`.

## Review Focus

1. Spend counted twice (aggregator plus raw) reaching Climatiq; carbon summed across sources.
2. A billed call repeated for an unchanged month; a quota burnt by a retry loop.
3. A factor cached or reused (terms); a stored figure that is not a Result.
4. A partial batch written; a unit other than kg trusted.
5. Outbound data beyond aggregated money per provider, service and currency.

---

### Task 1: The spend read, config and lines

**Files:** `finops/cost-spend-read.ts`, `sync/cost-sync-capabilities.ts`, the static rule, `config/cost-climatiq-toml.ts`, `finops/climatiq-lines.ts`, tests in new files.

- [ ] Tests first:
  - the spend read applies the overlap rule (an aggregator beside a raw source is not counted);
  - it is denied to any other service;
  - the config defaults and bounds;
  - the proportional spread sums exactly to the item's kg (to 1e-9);
  - a zero-money group is skipped.
- [ ] Implement; pass; commit.

### Task 2: The connector and its sync

**Files:** `connectors/climatiq-sync.ts`, `connectors/climatiq-credential-probe.ts`, `ipc/connector-rpc-handlers/auth-climatiq.ts`, the registration sites, the CLI applier, tests in new files.

- [ ] Tests first:
  - batching at 100;
  - an unchanged month makes no call;
  - a changed month is re-sent;
  - each error class;
  - a per-item error leaves the month unwritten;
  - `t` converted, an unknown unit refused;
  - the request body holds no account, tag or resource;
  - the key is not in the cursor;
  - the probe makes no billed call;
  - the pinned registration lists and removal.
- [ ] Implement; pass; commit.

### Task 3: Docs, preflight, review, PR

The five core docs, the D24 / capability list in `SECURITY-INVARIANTS.md`, and `nimbus-file-map.md`. Stated bounds:
- the factor is EXIOBASE-generic, not provider-specific;
- closed months only;
- the quota limit is unconfirmed;
- the activity id is documentation-inferred.

Run `preflight:fast` and the full suite, then the final review, the fix pass, and the PR `feat(gateway): carbon estimates from your own spend with Climatiq (Phase 8 S5a-2)` with auto-merge.

## Review record

## Review record

- Round 1 (Antigravity, CHANGES REQUIRED): three binding findings applied as amendments 9–11 (the `[cost]` config threaded to the spend read; an input hash over spend and config with failed inputs recorded so nothing is re-billed; the spread over positive days only). Non-binding taken as 12.
- Round 2 (Antigravity, CHANGES REQUIRED): two binding findings applied as amendments 13–14 (`configDir` threaded through `SyncRuntimeContext` from assembly; a `[cost]` config error fails closed with no call and no hash). Non-binding taken as 15.
- Round 3 (Antigravity, APPROVED). Non-binding notes for the implementer: merge the updated `inputHash` onto `runCostAccounts`' returned cursor before encoding; wire `[cost.climatiq]` into `cost-toml.ts`'s `resolveCostConfig` (`NimbusCostConfig`, defaults, `readPlainSection`, a config error) so a malformed table sets `cfg.error` and fails closed through amendment 14.
