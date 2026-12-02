# Phase 8 S5a-1: the carbon series and Cloud Carbon Footprint Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local carbon series (kgCO2e per provider, service and day) fed by a self-hosted Cloud Carbon Footprint (CCF) instance, shown by `nimbus cost carbon`; the first of the five S5a FinOps/carbon connectors.

**Architecture:** Carbon rows are quantity-only cost lines (`priced: false`, `billedCost` 0, `consumedUnit` `kgCO2e`, the kWh in a tag), written through the D24 path (`replaceCostLinesForMonth`) and kept out of every cost view by a new `CARBON_SOURCES` set merged into the view-input exclusion (S4a's `ATTRIBUTION_SOURCES` mechanism). A gateway-only sync `cloud_carbon_footprint` (no MCP server; the S1c Backstage pattern) reads CCF's `GET /api/footprint` per month. A pure carbon view (`finops/carbon-view.ts`) and a `cost.carbon` IPC method back the `nimbus cost carbon` CLI.

**Tech Stack:** Bun, TypeScript strict, bun:sqlite; CCF's REST API (`packages/api/src/api.ts`: `GET /api/footprint?start&end&groupBy&ignoreCache`).

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5 (five read-only connectors; "carbon ones add a carbon series (kgCO2e per service/day)"); owner ruling P8-5 and the S5a owner rulings of 2026-12-01 (Climatiq as a calculator, Flexera One only, Watershed reads existing exports only, unverifiable endpoints ship with a stated bound). The S5a sub-slices: S5a-1 this plan; S5a-2 Climatiq; S5a-3 Watershed; S5a-4 CloudHealth; S5a-5 Flexera One.

## Global Constraints

- No `any`; TypeScript strict. New files under 500 lines; baselined files never grow.
- I29: the credential probe's egress row precedes the probe (`verifyBeforeStore`); the sync's is the scheduler's `sync.run`.
- D24: lines only through `replaceCostLinesForMonth`; D48: `finops/` is pure.
- Each (provider, month) is written whole or not at all, and a month whose response fails to parse is not written for any provider (parsing precedes every write).
- **Ordering:** this slice runs after S5a-4b (Flexera), whose read-only cost capability `readOwnCostProvidersForMonth({ billingAccountId, month })` (`sync/cost-sync-capabilities.ts`) it reuses. S5a-4b's final review replaced the cursor's `providersByScope` with that store read: a cursor a full sync resets must not decide what a restatement clears.
- No new invariant, schema change or HITL type; one new IPC method (`cost.carbon`, read-only, not renderer-exposed, not LAN-admitted unless every `cost.*` read is).
- Stated bounds: CCF's response schema is documented only by its source and examples (shipped with fail-closed parsing per the owner ruling); the SRE loop that would consume the series is an unbuilt Phase 10 stretch, so the series is shown, not yet acted on.

## Design decisions

1. **Carbon lines.** `finops/carbon-lines.ts` (pure, owns `CCF_SOURCE = "cloud_carbon_footprint"`): estimates are first AGGREGATED by `(day, provider, accountId, serviceName, region)`, summing `co2e` and `kilowattHours` (CCF can return two estimates on one key that differ only in `accountName` or `usesAverageCPUConstant`; without the merge, equal sums would collide on `cost_line`'s UNIQUE grain and differing ones would split one grain into two rows). Then one line per key with `source`, `provider` = CCF's `cloudProvider` lowercased (`aws`, `gcp`, `azure`, else its slug), `billingAccountId` = the fixed scope `cloud_carbon_footprint` (never the host: a re-auth to another host replaces the old host's lines, and the URL is never stored outside the Vault or echoed), `subAccountId` = `accountId`, `serviceName`, `regionId`, `chargeCategory: "usage"`, `billedCost: 0`, `priced: false`, `currency: "USD"` (required by the line contract; no money is carried), `consumedQuantity` = `co2e × 1000` (CCF reports metric tons; stored as kgCO2e), `consumedUnit: "kgCO2e"`, tags `kwh` (decimal string) and `carbon_source: "ccf"` (the kWh tag carries the summed value). CCF's `cost` field is ignored (it is the billing input, already in the cost series). A non-finite or negative value, a missing provider or service, or a day outside the month skips the row; any skip leaves the month unwritten.
2. **Keeping carbon out of cost views.** `finops/cost-view-input.ts` gains `CARBON_SOURCES` (`cloud_carbon_footprint`; later Climatiq and Watershed) and its exclusion uses `ATTRIBUTION_SOURCES ∪ CARBON_SOURCES` everywhere `ATTRIBUTION_SOURCES` is used today (lines, freshness, currencies, source gaps). An isolation test, proven to fail without the source in the set.
3. **The connector.** Gateway-only, like Backstage (S1c): service id `cloud_carbon_footprint`, Vault key `cloud_carbon_footprint.base_url` (in `CONNECTOR_VAULT_SECRET_KEYS`; no token, CCF has no auth), set by `nimbus connector auth cloud_carbon_footprint --api-base <url>` through `auth-gateway-only.ts` (a new `auth-ccf.ts`: `safeBase` with https, or http only for `localhost`, `127.0.0.1`, `[::1]`, as Backstage; probe `GET <base>/api/regions/emissions-factors` expecting a JSON array, with the I29 probe row first). `connectors/credential-probe.ts` gains `CREDENTIAL_PROBES.cloud_carbon_footprint`, adds the service to `runCredentialProbe`'s `fetchSameOriginOnly` set (an owner-typed base must not redirect off-origin), and adds a body check that a 2xx is a JSON array (an HTML 200 fallback is `unconfirmed`, never `valid`), like Backstage's `isCatalogPage`. Registered at every site a gateway-only connector uses (`catalog/connector-catalog-meta.ts`, connector-catalog id and interval, oauth-unsupported, secrets manifest, `sync/rate-limiter.ts`'s `Provider`, `COST_SYNC_SERVICES` in `sync/cost-sync-capabilities.ts` so it may write lines (no `SHARED_CREDENTIAL_GRANTS` entry: it owns its key), the cursor prefix `nimbus-ccf1:`, `finops-syncables` + pinned test, `TOKEN_CONNECTOR_AUTH_FLAGS` in `extensions/connector-requirements.ts` (`--api-base <url>`, so the fix hint is right), the configured check via the manifest key, the CLI applier and `vaultPatServices`). Removal clears the key and its lines (the manifest does it).
4. **The sync** (`connectors/ccf-sync.ts`): `runCostAccounts` over the one scope `cloud_carbon_footprint`, so the months are `requiredCostMonths`'s: `[current, previous]` on the first sync and on UTC days 1–5, else `[current]`, plus any pending. Per month, `GET <base>/api/footprint?start=<YYYY-MM-01>&end=<END>&groupBy=day&ignoreCache=false`, where `start` and `end` are inclusive and `END` is the month's last day (`YYYY-MM-<lastDay>`) for a past month and today (UTC) for the current month, through `fetchSameOriginOnly` with a 120 s timeout (CCF may compute on a cache miss). Parsing fails closed: the body is an array of `{ timestamp, serviceEstimates: [...] }` (also accepted wrapped as `{ data: [...] }`); each estimate needs `cloudProvider`, `serviceName`, numeric `co2e` and `kilowattHours`; `accountId`, `region` optional (`''`). 416 → `month_gap` "CCF reported partial data for <month>"; 5xx or a thrown fetch → retry; other statuses → a gap naming the status; a body over 32 MiB → gap.
   - **Writes, per provider:** parsed lines are grouped by provider, with one `replaceCostLinesForMonth` per provider. A provider the store holds for the month (`readOwnCostProvidersForMonth({ billingAccountId: "cloud_carbon_footprint", month })`) but absent now is written `[]`, so a provider that stops reporting is cleared; a failed write returns `retry`, and the next run, reading the store again, retries the clear (as S5a-4b).
   - **No URL echo:** if `safeBase` rejects the stored base, the gap is recorded under the fixed key `cloud_carbon_footprint` with a fixed message; no gap or error text embeds the base URL or the response body (as `backstage-sync.ts` and `databricks-usage-sync.ts`).
5. **The view and command.** `finops/carbon-view.ts` (pure, D48): `carbonView(input: CarbonViewInput)`, where `CarbonViewInput` is `{ lines, range, nowMs, lastDays, sourceGaps, configured: readonly string[] }`, built in the IPC handler from the store, the cursors and the Vault (as `CostViewInput` is), so the view can tell "no carbon source configured" from "configured, no lines in range" and from "configured, sync gap". It returns totals kgCO2e and kWh, by provider, the top 10 services (provider/service) by kgCO2e, the days with data, and the sources' freshness and gaps. IPC `cost.carbon` (`ipc/cost-carbon-rpc.ts`, params `since: "7d"|"30d"|"90d"`, default 30d; registered in `cost-rpc.ts`'s map; it calls `requireOwner(ctx, "cost.carbon")` like `cost.products` and `cost.why`). `CostRpcCtx` gains `vault?: NimbusVault`, which `tryDispatchCostRpc` in `ipc/server/dispatchers/ops-rpcs.ts` forwards from `ctx.options.vault`; `cost-rpc.ts`'s dispatch accepts an async handler for `cost.carbon` (the configured check is async), keeping the `CostViewsRpcError` → `CostRpcError` translation. Freshness reuses `costFreshness` with only `{ lastDays, nowMs, sourceGaps }`, so no `kgCO2e` line is labelled unpriced, CLI `nimbus cost carbon [--since 30d] [--json]` (`cli/src/commands/cost-carbon.ts`, routed from `cost.ts`). With no carbon source configured: one line naming `nimbus connector auth cloud_carbon_footprint`. The CLI strips terminal control characters from vendor strings (`provider`, `serviceName`, `subAccountId`) with the helper `cost.ts` uses.

## Review Focus

1. Carbon reaching a cost total, a currency list or a freshness line (the isolation test).
2. Units: tonnes vs kg; kWh carried as a tag, never summed into cost.
3. A partial month from a 416, a malformed estimate, or an oversized body.
4. The base URL: no request to a non-https remote host; the I29 probe row first.
5. Registration completeness (every gateway-only site) and removal.

---

### Task 1: Carbon lines, the exclusion and the view

**Files:** `finops/carbon-lines.ts`, `finops/carbon-view.ts`, `finops/cost-view-input.ts` (`CARBON_SOURCES`), tests in new files (incl. `cost-view-carbon-isolation.test.ts`).

- [ ] Tests first: the mapper (tonnes → kg, kWh tag, each skip; two estimates on one key differing only in `accountName` → one line with summed kg and kWh; two with equal zero sums → one line, no UNIQUE collision); the isolation test (fails with the source removed from the set); the view (totals, by provider, top services; not configured vs configured-and-empty vs a gap).
- [ ] Implement; pass; commit.

### Task 2: The connector and its sync

**Files:** `ipc/connector-rpc-handlers/auth-ccf.ts` (+ test), `auth-gateway-only.ts`, `connectors/credential-probe.ts` (+ test), `connectors/ccf-sync.ts` (+ test), the registration sites of decision 3, the CLI applier (+ test in a new file).

- [ ] Tests first: auth (https or loopback http only; the probe row before the probe; a non-array probe body unconfirmed); the probe (an off-origin redirect and an HTML 200 are `unconfirmed`); the sync (a two-provider month → two writes; a provider absent on re-sync → cleared with `[]`; a failed write keeps the provider and returns retry; a past month's `end` is its last day, the current month's is today; 416 → gap; a malformed estimate → no provider written; the `{data}` wrapper; a rejected base → the fixed gap with no URL in it; nothing read without the key); the pinned registration lists.
- [ ] Implement; pass; commit.

### Task 3: `cost.carbon` and `nimbus cost carbon`

**Files:** `ipc/cost-carbon-rpc.ts` (+ test), `ipc/cost-rpc.ts` (the map entry, `vault` on `CostRpcCtx`, the async path), `ipc/server/dispatchers/ops-rpcs.ts` (forward the vault), `cli/src/commands/cost-carbon.ts` (+ test), `cli/src/commands/cost.ts` (route + usage line).

- [ ] Tests first: params refused outside the three windows; a non-owner refused; the reply shape; the CLI render (table and `--json`); the not-configured line.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

`docs/cli-reference.md` (`nimbus connector auth cloud_carbon_footprint`, `nimbus cost carbon`), `docs/architecture.md`, `docs/roadmap.md` (the further-connectors row: progress, CCF ✅, and the owner rulings for the other four), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (D24 list), `.claude/commands/nimbus-file-map.md`, the IPC catalogue in `docs/architecture.md` if `cost.*` methods are listed. `bun run preflight:fast`; `bun test packages/gateway packages/cli scripts`; final review; fix pass; PR `feat(gateway): a local carbon series from Cloud Carbon Footprint, and nimbus cost carbon (Phase 8 S5a-1)`, auto-merge.

## Review record

- Round 1 (Antigravity, CHANGES REQUIRED): five binding findings applied: (1) writes are per provider with `providersByScope` tracking and `[]` clears (the S5a-4b pattern), and the slice is ordered after S5a-4b; (2) estimates aggregate by grain before lines are built; (3) the months are `requiredCostMonths`'s, with a past month's `end` its last day; (4) `credential-probe.ts` gains the same-origin fetch and the JSON-array body check; (5) `carbonView` takes an input object carrying configured state, freshness and gaps. Non-binding taken: `requireOwner`, no URL echo and a fixed scope key, the registration list precision, control-character stripping.
- Round 2 (Antigravity, CHANGES REQUIRED): one binding finding applied: `CostRpcCtx` gains the vault, forwarded by `tryDispatchCostRpc`, and `cost.carbon` runs on an async path. Non-binding taken: `TOKEN_CONNECTOR_AUTH_FLAGS`, freshness without the unpriced label.
- Round 3 (Antigravity, APPROVED). Non-binding notes for the implementer: normalise a missing, null or blank `accountId`/`region` to one value before keying the aggregation; spread `providersByScope` onto the cursor `runCostAccounts` returns (it returns only gaps, synced, pending), as `snowflake-usage-sync.ts` does.
- Amended 2026-12-02 after S5a-4b's final review: restatement clears read the store (`readOwnCostProvidersForMonth`), not the `providersByScope` cursor field (and the round 3 note to spread that field onto the cursor no longer applies).
