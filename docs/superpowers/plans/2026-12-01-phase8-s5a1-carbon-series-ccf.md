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
- A month is written whole or not at all.
- No new invariant, schema change or HITL type; one new IPC method (`cost.carbon`, read-only, not renderer-exposed, not LAN-admitted unless every `cost.*` read is).
- Stated bounds: CCF's response schema is documented only by its source and examples (shipped with fail-closed parsing per the owner ruling); the SRE loop that would consume the series is an unbuilt Phase 10 stretch, so the series is shown, not yet acted on.

## Design decisions

1. **Carbon lines.** `finops/carbon-lines.ts` (pure, owns `CCF_SOURCE = "cloud_carbon_footprint"`): per (day, provider, account, service, region) a line with `source`, `provider` = CCF's `cloudProvider` lowercased (`aws`, `gcp`, `azure`, else its slug), `billingAccountId` = the CCF host (the sync's cursor and replace key), `subAccountId` = `accountId`, `serviceName`, `regionId`, `chargeCategory: "usage"`, `billedCost: 0`, `priced: false`, `currency: "USD"` (required by the line contract; no money is carried), `consumedQuantity` = `co2e × 1000` (CCF reports metric tons; stored as kgCO2e), `consumedUnit: "kgCO2e"`, tags `kwh` (decimal string) and `carbon_source: "ccf"`. CCF's `cost` field is ignored (it is the billing input, already in the cost series). A non-finite or negative value, a missing provider or service, or a day outside the month skips the row; any skip leaves the month unwritten.
2. **Keeping carbon out of cost views.** `finops/cost-view-input.ts` gains `CARBON_SOURCES` (`cloud_carbon_footprint`; later Climatiq and Watershed) and its exclusion uses `ATTRIBUTION_SOURCES ∪ CARBON_SOURCES` everywhere `ATTRIBUTION_SOURCES` is used today (lines, freshness, currencies, source gaps). An isolation test, proven to fail without the source in the set.
3. **The connector.** Gateway-only, like Backstage (S1c): service id `cloud_carbon_footprint`, Vault key `cloud_carbon_footprint.base_url` (in `CONNECTOR_VAULT_SECRET_KEYS`; no token, CCF has no auth), set by `nimbus connector auth cloud_carbon_footprint --api-base <url>` through `auth-gateway-only.ts` (a new `auth-ccf.ts`: `safeBase` with https, or http only for `localhost`, `127.0.0.1`, `[::1]`, as Backstage; probe `GET <base>/api/regions/emissions-factors` expecting a JSON array, with the I29 probe row first). Registered at every site a gateway-only connector uses (catalog meta, connector-catalog id and interval, oauth-unsupported, secrets manifest, sync-capabilities, rate limiter, the cost-sync capability list so it may write lines, the cursor prefix `nimbus-ccf1:`, `finops-syncables` + pinned test, the configured check via the manifest key, the CLI applier and `vaultPatServices`). Removal clears the key and its lines (the manifest does it).
4. **The sync** (`connectors/ccf-sync.ts`): per month in the window (`runCostAccounts` over the one host, 62 days on the first run, the current month to today), `GET <base>/api/footprint?start=<YYYY-MM-01>&end=<YYYY-MM-DD>&groupBy=day&ignoreCache=false` through `fetchSameOriginOnly` with a 120 s timeout (CCF may compute on a cache miss). Parsing fails closed: the body is an array of `{ timestamp, serviceEstimates: [...] }` (also accepted wrapped as `{ data: [...] }`); each estimate needs `cloudProvider`, `serviceName`, numeric `co2e` and `kilowattHours`; `accountId`, `region` optional (`''`). 416 → `month_gap` "CCF reported partial data for <month>"; 5xx or a thrown fetch → retry; other statuses → a gap naming the status; a body over 32 MiB → gap.
5. **The view and command.** `finops/carbon-view.ts` (pure): `carbonView(lines, range)` → totals kgCO2e and kWh, by provider, the top 10 services (provider/service) by kgCO2e, the days with data, and the sources' freshness and gaps. IPC `cost.carbon` (`ipc/cost-carbon-rpc.ts`, params `since: "7d"|"30d"|"90d"`, default 30d; registered in `cost-rpc.ts`'s map), CLI `nimbus cost carbon [--since 30d] [--json]` (`cli/src/commands/cost-carbon.ts`, routed from `cost.ts`). With no carbon source configured: one line naming `nimbus connector auth cloud_carbon_footprint`.

## Review Focus

1. Carbon reaching a cost total, a currency list or a freshness line (the isolation test).
2. Units: tonnes vs kg; kWh carried as a tag, never summed into cost.
3. A partial month from a 416, a malformed estimate, or an oversized body.
4. The base URL: no request to a non-https remote host; the I29 probe row first.
5. Registration completeness (every gateway-only site) and removal.

---

### Task 1: Carbon lines, the exclusion and the view

**Files:** `finops/carbon-lines.ts`, `finops/carbon-view.ts`, `finops/cost-view-input.ts` (`CARBON_SOURCES`), tests in new files (incl. `cost-view-carbon-isolation.test.ts`).

- [ ] Tests first: the mapper (tonnes → kg, kWh tag, each skip); the isolation test (fails with the source removed from the set); the view (totals, by provider, top services, empty).
- [ ] Implement; pass; commit.

### Task 2: The connector and its sync

**Files:** `ipc/connector-rpc-handlers/auth-ccf.ts` (+ test), `auth-gateway-only.ts`, `connectors/ccf-sync.ts` (+ test), the registration sites of decision 3, the CLI applier (+ test in a new file).

- [ ] Tests first: auth (https or loopback http only; the probe row before the probe; a non-array probe body unconfirmed); the sync (a month written whole; 416 → gap; a malformed estimate → month unwritten; the `{data}` wrapper; nothing read without the key); the pinned registration lists.
- [ ] Implement; pass; commit.

### Task 3: `cost.carbon` and `nimbus cost carbon`

**Files:** `ipc/cost-carbon-rpc.ts` (+ test), `ipc/cost-rpc.ts` (one map entry), `cli/src/commands/cost-carbon.ts` (+ test), `cli/src/commands/cost.ts` (route + usage line).

- [ ] Tests first: params refused outside the three windows; the reply shape; the CLI render (table and `--json`); the not-configured line.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

`docs/cli-reference.md` (`nimbus connector auth cloud_carbon_footprint`, `nimbus cost carbon`), `docs/architecture.md`, `docs/roadmap.md` (the further-connectors row: progress, CCF ✅, and the owner rulings for the other four), `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (D24 list), `.claude/commands/nimbus-file-map.md`, the IPC catalogue in `docs/architecture.md` if `cost.*` methods are listed. `bun run preflight:fast`; `bun test packages/gateway packages/cli scripts`; final review; fix pass; PR `feat(gateway): a local carbon series from Cloud Carbon Footprint, and nimbus cost carbon (Phase 8 S5a-1)`, auto-merge.

## Review record
