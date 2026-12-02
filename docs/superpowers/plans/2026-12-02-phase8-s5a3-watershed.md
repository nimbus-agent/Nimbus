# Phase 8 S5a-3: Watershed footprint import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner imports their own Watershed footprint export, and its cloud emissions become a third carbon source, shown by `nimbus cost carbon` and never summed with the others. This follows the owner ruling of 2026-12-01: "Watershed: read existing exports only".

**Architecture:**
- An owner-run command, `nimbus cost carbon import <dir>`, through a new IPC method `cost.carbonImport` (CLI-only, LAN-forbidden like `cost.import`).
- It reads an unzipped Watershed **comprehensive footprint export** in CSV, a format Watershed documents.
- It joins the footprint file to the `cloud_usage_and_spend` activity file and writes monthly kgCO2e per (provider, service) as carbon lines.
- There is no Watershed API call and no credential; it is a local file, like the FOCUS import.

**Tech Stack:** Bun, TypeScript strict; Watershed's export schema (https://api-docs.watershed.com/docs/footprint-export-schema.md, /how-to-export-data-via-api.md).

**Spec:** the S5 section of `docs/superpowers/specs/2026-11-30-phase8-engineering-excellence-design.md`; owner rulings P8-5 and 2026-12-01. Depends on S5a-1 (carbon lines, `CARBON_SOURCES`, the carbon view).

## Export facts (Watershed's own docs, read 2026-12-02; anything else is UNVERIFIED and fails closed)

- **The ZIP:** the comprehensive export (Footprint API v2, `POST /v2/footprints/{id}/exports`) downloads as a ZIP of joinable `.csv` or `.parquet` files, with schema files described as authoritative.
- **Footprint file columns, in order:**
  - `footprint_kind`, `month` (date), `description`, `category_id`, `subcategory_id`, `ghg_category_id`;
  - `activity_data_join_key`, `activity_data_table`;
  - quantity columns;
  - `ghg_emissions_market_based` (no unit suffix in the docs), `ghg_emissions_location_based_kgco2e`, per-gas `*_kgco2e`, and an `*_ar5_kgco2e` set.
- **Cloud activity file** (`cloud_usage_and_spend`): `month`, `fiscal_year`, `footprint_join_key`, `spend`, `cloud_usage_quantity`, `cloud_provider`, `cloud_service`, `cloud_region`, `cloud_service_class`, `currency`, and more.
- **Join:** footprint `activity_data_join_key` = activity `footprint_join_key`, where `activity_data_table` names the activity file.
- **Granularity:** monthly. The units are kgCO2e per the column names.
- **UNVERIFIED:** the `cloud_provider` value set, the `ghg_category_id` scope mapping, the exact file names inside the ZIP, and how long the download URL stays valid. There is no documented UI download for footprint data.

## Global Constraints

- No `any`; TypeScript strict. New files under 500 lines.
- D24: the importer writes lines only through the store's `replaceCostLines` plus the import ledger. Like `finops/cost-import.ts`, it is added to the `cost-line-confined` allowlist (rule, doc and test in the same commit).
- D48: the parser and importer are pure and local: no network, no credential.
- No schema change, invariant or HITL type. One new IPC method, `cost.carbonImport`: owner-only (`requireOwner`), not renderer-exposed, LAN-forbidden through the `cost.*` namespace.
- Carbon is never summed with another source or with cost. An import is all-or-nothing per file pair.

## Design decisions

1. **Input:**
   - A directory: the unzipped export. A `.zip` is refused with the message "unzip the export first", because a ZIP extractor is its own trust surface.
   - The importer finds exactly one footprint data file and one `cloud_usage_and_spend` file by their header rows, not their names, since the names are UNVERIFIED. Zero or two candidates refuse the import.
   - `.parquet` is refused (CSV only).
   - It reuses `cost-import.ts`'s one-handle capped read (`COST_IMPORT_MAX_BYTES`) and strict UTF-8.
2. **Parsing** (`finops/watershed-export.ts`, pure, reusing the FOCUS CSV tokenizer):
   - Required footprint columns: `month`, `activity_data_join_key`, `activity_data_table`, and the chosen basis column. A header that lacks one refuses the file and names the column.
   - Required cloud columns: `footprint_join_key`, `month`, `cloud_provider`, `cloud_service`.
3. **The basis:** `--basis location|market` (default `location`).
   - `location` reads `ghg_emissions_location_based_kgco2e`.
   - `market` reads `ghg_emissions_market_based` and requires that exact header (the docs show no suffix; it is stated as a bound). It is recorded in a tag.
4. **Mapping:**
   - Only footprint rows whose `activity_data_table` is the cloud file join to cloud rows; other rows are not cloud and are not imported.
   - `cloud_provider` maps through `canonicalProvider` with a strict allowlist (aws, azure, gcp). Any other value is counted as unmapped and reported, never coerced.
   - A footprint row that does not join is counted and reported.
   - kgCO2e must be finite and ≥ 0, or the file is refused.
   - Rows sharing (month, provider, service) are summed.
5. **Lines:**
   - Monthly carbon lines (S5a-1's shape) with `source: "watershed"` and `billingAccountId: "watershed"`.
   - `chargeDay` is the month's first day; the tags are `{ carbon_source: "watershed", grain: "month", basis }`.
   - The import id is the content hash of both files; the ledger is `cost_import`, as FOCUS uses.
   - Each month the files hold replaces that month's Watershed lines.
   - `--dry-run` and `--remove <importId>` work as in `cost import`.
6. **The view** (a change to S5a-1's `carbon-view.ts`):
   - A `grain: "month"` line is never spread to days.
   - The view lists month-grain sources by calendar month for every month that overlaps the range, labelled as monthly.
   - It never adds them into a daily total.
7. **Registration:**
   - `watershed` joins `CARBON_SOURCES` and the source catalog.
   - No connector or Vault key is added (owner import only).
   - `connector.remove` does not apply; `--remove` and `nimbus data delete` do.

## Round 1 amendments (binding unless marked)

8. **CLI owner only.** `cost.carbonImport` uses `requireCliOwner` (a declared `cli` client, never `ui`, and refused in a demo gateway, I41), exactly as `cost-import-rpc.ts` does.
9. **Removal works.**
   - Import ids are `watershed:<16 hex>` (the content hash of both files).
   - `cost.carbonImport` takes `{ path, basis?, dryRun? }` or `{ remove: <importId> }`. The remove arm calls a new `removeWatershedImport` (in `finops/watershed-import.ts`), which checks `^watershed:[0-9a-f]{16}$` and deletes through the store's `deleteCostImport` (D24 allowlist).
   - `removeCostImport`'s `focus:` id rule is untouched.
   - The CLI is `nimbus cost carbon import --remove <importId>`.
10. **Month-grain lines are read.** `cost.carbon` reads daily lines over `[fromDay, toDay]` and, separately, month-grain lines by `billing_period` for every month from `fromDay.slice(0, 7)` to `toDay.slice(0, 7)`. That is a new read `readCostLinesForPeriods(db, sources, months)` in `cost-line-store.ts` (reads are unrestricted). The view gets both lists. A test covers `--since 7d` on the 15th, which still shows the current month's Watershed line.
11. **A re-import clears dropped providers.** For each month the files hold, the importer writes every provider present and writes `[]` for each provider the store holds for `(watershed, watershed, month)` but the files do not. The store gets a read for this, sharing S5a-4b's `readProvidersForAccountMonth`. It all happens in the import's one transaction. A test re-imports a month without `aws` and checks the `aws` lines are gone.
12. *(non-binding, taken)*
    - **Join keys:** a blank join key on either side refuses the row (counted). A duplicate `footprint_join_key` in the cloud file refuses the import, since a 1-to-N join would multiply emissions. A row whose `month` differs between the two files refuses the import.
    - **File discovery:** a single CSV that matches both headers refuses the import, and so does any `.parquet` file in the directory.
    - **Provider allowlist:** the allowlist uses `knownProvider` directly.
    - **Errors:** `CostImportRpcError` codes translate through `viaImport`.

## Round 2 amendments

13. **The basis is part of the import id.**
    - `importId` is `watershed:<16 hex>` of SHA-256(`basis` + NUL + footprint bytes + NUL + cloud bytes).
    - Re-importing the same export with the other `--basis` is a new import, which replaces the month's lines.
    - A test re-imports with `--basis market` and checks the lines change.
14. *(non-binding, taken)*
    - **Month formats.** `month` accepts `YYYY-MM` or `YYYY-MM-DD` (a valid calendar date), normalised to `YYYY-MM`. Anything else refuses the file. The cross-file month check compares the normalised values.
    - **Clearing a dropped provider.** The clear passes `days = [<month>-01]`, never `[]`, since `replaceCostLines` deletes nothing with an empty day list.

## Review Focus

1. A non-cloud footprint row imported as cloud; a guessed provider.
2. A unit other than kgCO2e trusted; a monthly figure shown as daily or summed with daily sources.
3. A partial import written (a refused file after a written one).
4. Path handling: links, a ZIP, oversized files, header spoofing between the two files.
5. Carbon reaching a cost view.

---

### Task 1: Parser and importer

**Files:** `finops/watershed-export.ts`, `finops/watershed-import.ts`, the D24 allowlist (rule, doc, test), tests in new files.

- [ ] Tests first:
  - the join and the non-cloud skip;
  - a missing column, each named;
  - an unmapped provider counted;
  - the basis choice and the `market` header requirement;
  - a negative or non-finite value refusing the file;
  - grain-sum merging;
  - the content-hash ledger, with an unchanged re-import writing nothing;
  - dry-run and remove;
  - two candidate files refused; a `.zip` and `.parquet` refused.
- [ ] Implement; pass; commit.

### Task 2: IPC, CLI and the view

**Files:** `ipc/cost-carbon-import-rpc.ts`, `cost-rpc.ts` (a map entry), `cli/src/commands/cost-carbon.ts` (the `import` subcommand), `finops/carbon-view.ts` (the month-grain block), tests.

- [ ] Tests first:
  - owner-only and LAN-forbidden;
  - the reply shape;
  - the CLI render of counts and of unmapped and unjoined rows;
  - the view never spreads or sums a month-grain line.
- [ ] Implement; pass; commit.

### Task 3: Docs, preflight, review, PR

Update the five core docs, `SECURITY-INVARIANTS.md` (the D24 allowlist) and `nimbus-file-map.md`.

Stated bounds:
- export columns read from Watershed's docs, not verified against a live export;
- the `cloud_provider` values;
- the market-based header;
- cloud rows only;
- monthly grain.

Then run `preflight:fast` and the full suite, the final review, the fix pass, and the PR `feat(gateway): import your Watershed footprint export as a carbon series (Phase 8 S5a-3)` with auto-merge.

## Review record

## Review record

- Round 1 (Antigravity, CHANGES REQUIRED): four binding findings applied as amendments 8–11 (`requireCliOwner`; a `watershed:` id with a working remove arm; month-grain lines read by billing period; a re-import clears dropped providers). Non-binding taken as 12.
- Round 2 (Antigravity, CHANGES REQUIRED): one binding finding applied as amendment 13 (the basis in the import id). Non-binding taken as 14.
- Round 3 (Antigravity, APPROVED). Non-binding note for the implementer: export `requireCliOwner` from `ipc/cost-import-rpc.ts` and reuse it instead of a second guard.
