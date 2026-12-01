# Phase 8 S5a-4: CloudHealth and Flexera One cost connectors Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two read-only cost connectors that feed the cost series from the user's cost-management platform: CloudHealth (VMware Tanzu, Broadcom) and Flexera One (Cloud Cost Optimization), without ever adding an aggregator's copy of a bill to a cloud's own.

**Architecture:** Both are gateway-only cost syncs (no MCP server), like `aws_billing` and the S1c Backstage connector. They write PRICED cost lines (the money is the platform's) through `replaceCostLinesForMonth`. Both are aggregators of the same cloud bills Nimbus already reads, so the view's overlap rule, today special to Vantage, is generalised: `AGGREGATOR_SOURCES` (`vantage`, `cloudhealth`, `flexera`) are set aside for a provider whenever a raw source (a cloud billing sync or a FOCUS import) exists for it, and when only aggregators exist the first by a fixed precedence is kept and the others are named as excluded; `[cost] authoritative` still overrides.

**Tech Stack:** Bun, TypeScript strict; CloudHealth REST API (`https://chapi.cloudhealthtech.com`, OLAP reports); Flexera One API (`login.flexera.{com,eu,au}/oidc/token`, `api.flexera.{com,eu,au}`).

**Spec:** `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md` § S5; owner rulings of 2026-12-01: "Flexera/Spot" is Flexera One only (Spot has no billing API: stated bound); CloudHealth and Flexera ship from the official docs with fail-closed parsing and the stated bound "not yet verified against a live account".

## Global Constraints

- No `any`; TypeScript strict; new files under 500 lines; baselined files never grow.
- I29 (probe row before the probe; the scheduler's `sync.run` for the syncs); D24; D48; no plaintext credentials (Vault keys only; tokens never logged or in a gap or cursor).
- A month is written whole or not at all; any unexpected response shape is a gap, never a guessed number.
- No schema change, IPC method, invariant or HITL type.

## Design decisions

1. **The overlap rule** (`finops/cost-view-input.ts` `chooseSources`): `AGGREGATOR_SOURCES = {vantage, cloudhealth, flexera}` with precedence `vantage > cloudhealth > flexera`. Per provider in the range: an `authoritative` choice wins (unchanged); else if any non-aggregator source exists, every aggregator is excluded with the existing reason; else the highest-precedence aggregator present is kept and each other is excluded with `another cost platform (<kept>) already reports this provider (set [cost] authoritative to choose)`. Today's Vantage behaviour and its tests are unchanged.
2. **CloudHealth** (`cloudhealth`): Vault keys `cloudhealth.api_key` (Bearer; a service-style key not tied to one person is recommended in the docs, since reports follow the user's perspective and role), set by `nimbus connector auth cloudhealth --token <key>` (gateway-only handler; probe `GET /olap_reports` expecting a JSON object with a report list). The sync discovers the dimensions of `GET /olap_reports/cost/history/new` and requires a daily time dimension, a service dimension and an account dimension by their documented names (`time`, `AWS-Service-Category`, `AWS-Account`); if any is missing → one gap naming what was not found, no request for data. Then per month `GET /olap_reports/cost/history?interval=daily&dimensions[]=time&dimensions[]=AWS-Account&dimensions[]=AWS-Service-Category&measures[]=cost&filters[]=time:select:<YYYY-MM-DD>..` (exact filter syntax per the docs; fail closed on any other response shape), `collapse_null_arrays=1`. Lines: provider `aws` (the documented cost-history report is AWS's; Azure and GCP reports are a stated bound), `billingAccountId` = the account dimension value, `serviceName` = the service, currency `USD`, priced. The current month is re-read daily (CloudHealth restates until the month closes).
3. **Flexera One** (`flexera`): Vault keys `flexera.refresh_token`, `flexera.org_id`, `flexera.region` (`us` default, `eu`, `au`), set by `nimbus connector auth flexera --token <refresh token> --org-id <id> [--region eu|au]`. Each run exchanges the refresh token at `https://login.flexera.<tld>/oidc/token` (`grant_type=refresh_token`, form-encoded) for a 1-hour access token held in memory only; a 400/401 → the access gap (`run connector auth flexera again`). Cost data: `POST https://api.flexera.<tld>/bill-analysis/orgs/<orgId>/costs/select` with dimensions `vendor`, `service`, `vendor_account`, metric `cost_amortized_blended_adj` (the documented metric list is read first from `.../costs/metrics`; the chosen metric must be present, else a gap), granularity `day` when accepted, else month-level lines dated the 1st with a note (stated bound), start and end months. Lines: provider = `vendor` lowercased (`aws`, `azure`, `gcp`, else its slug), priced, currency from the response.
4. **Registration:** each connector at every site a gateway-only connector with keys uses (catalog meta, connector-catalog id and interval, oauth-unsupported, secrets manifest, `OPTIONAL_SECRET_KEYS` for `flexera.region`, sync-capabilities, rate limiter, cost-sync capability list, cursor prefixes `nimbus-chl1:` and `nimbus-flx1:`, finops-syncables + pinned test, the CLI appliers + `vaultPatServices`, `TOKEN_CONNECTOR_AUTH_FLAGS` in `extensions/connector-requirements.ts` with a net-zero line edit if it is at its cap, `SECURITY-INVARIANTS.md` D24 list).
5. **Docs:** both connectors' stated bounds (not verified against a live account; CloudHealth AWS-only; Flexera daily granularity if accepted; Spot not supported), and the overlap rule's new aggregator text in `cli-reference.md`'s cost section.

## Review Focus

1. Double counting: an aggregator's lines summed with a cloud sync's or another aggregator's for the same provider and day.
2. The Flexera refresh token or access token in any log, gap, cursor or error; a token-endpoint error body echoed.
3. A guessed number: an unknown dimension or metric, a changed response shape, a missing currency.
4. Vantage's existing behaviour unchanged.
5. Removal clears every key and the lines.

---

### Task 1: The aggregator overlap rule

**Files:** `finops/cost-view-input.ts`, tests in a new file.

- [ ] Tests first: raw + aggregator → aggregator excluded; two aggregators only → the precedence winner kept, the other named; authoritative overrides; existing Vantage tests unchanged.
- [ ] Implement; pass; commit.

### Task 2: CloudHealth

**Files:** `connectors/cloudhealth-sync.ts`, `finops/cloudhealth-lines.ts`, `ipc/connector-rpc-handlers/auth-cloudhealth.ts`, the CLI applier, registration sites (+ tests in new files).

- [ ] Tests first: the dimension discovery gate; a month written whole; an unexpected shape → gap; the probe; removal.
- [ ] Implement; pass; commit.

### Task 3: Flexera One

**Files:** `connectors/flexera-sync.ts`, `connectors/_lib/flexera-token.ts`, `finops/flexera-lines.ts`, `ipc/connector-rpc-handlers/auth-flexera.ts`, the CLI applier, registration sites (+ tests in new files).

- [ ] Tests first: the token exchange (form body, region host, error → access gap without the body); the metric gate; a month written whole; month-level fallback dated the 1st; provider mapping; removal clears three keys.
- [ ] Implement; pass; commit.

### Task 4: Docs, preflight, review, PR

`docs/cli-reference.md`, `docs/architecture.md`, `docs/roadmap.md`, `docs/CHANGELOG.md`, `docs/SECURITY-INVARIANTS.md` (D24 list), `.claude/commands/nimbus-file-map.md`. Preflight, full suite on CI's paths, final review, fix pass, PR `feat(gateway): CloudHealth and Flexera One cost connectors, never double-counted (Phase 8 S5a-4)`, auto-merge.

## Review record
