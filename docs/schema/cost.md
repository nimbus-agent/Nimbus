# Schema: cost

Part of the [Local Database Schema Reference](../schema-reference.md).

## V109 — cost lines (Phase 7, the Cost Pack, 2026-11-26)

Authoritative source: `packages/gateway/src/index/cost-line-v109-sql.ts`. One normalised, FOCUS-shaped DAILY cost line per (source, provider, billing account, billing period, charge day, grain); `grain_hash` is SHA-256 of the canonical JSON of (sub-account, service, region, resource-or-sku, charge category, currency, sorted tags, repo, workflow, model). Both tables are written only by `finops/cost-line-store.ts` (static D24 rule `cost-line-confined`): `nimbus cost import` replaces, per (source, provider, billing account, billing period), every stored line on exactly the charge days the file contains, and records the accepted import in `cost_import` in the same transaction; an import whose id `cost_import` already holds writes nothing (so replaying an older export never overwrites a later restatement). Lines are deleted by `connector remove` and `nimbus data delete` (by source, with that source's `cost_import` rows), `nimbus cost import --remove <importId>` (its lines and its `cost_import` row, so it can be imported again), and pruned by `[finops] retain_days` (the prune keeps the `cost_import` rows, so a replay of a pruned export stays a no-op). Not the `item` table, never embedded, never full-text indexed. No foreign key, no trigger, no backfill; re-runnable. Chains after V108.

```sql
CREATE TABLE IF NOT EXISTS cost_line (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,              -- 'focus' for a file import, else the connector service id
  provider TEXT NOT NULL,            -- aws | azure | gcp | github | openai | anthropic | ...
  billing_account_id TEXT NOT NULL,
  billing_period TEXT NOT NULL,      -- YYYY-MM
  charge_day TEXT NOT NULL,          -- YYYY-MM-DD (UTC day of ChargePeriodStart)
  sub_account_id TEXT, sub_account_name TEXT,
  service_name TEXT NOT NULL, service_category TEXT, region_id TEXT,
  resource_id TEXT, resource_name TEXT, sku_id TEXT,
  charge_category TEXT NOT NULL,     -- usage | purchase | tax | credit | adjustment
  billed_cost REAL NOT NULL, effective_cost REAL,
  currency TEXT NOT NULL,            -- amounts are never summed across currencies
  tags_json TEXT NOT NULL,           -- sorted string map
  repo TEXT, workflow TEXT, model TEXT,
  import_id TEXT NOT NULL,
  grain_hash TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cost_line_grain ON cost_line (source, provider, billing_account_id, billing_period, charge_day, grain_hash);
CREATE INDEX IF NOT EXISTS cost_line_source_day ON cost_line (source, charge_day);
CREATE INDEX IF NOT EXISTS cost_line_source_account_day ON cost_line (source, provider, sub_account_id, charge_day);

-- The import ledger: one row per accepted import.
CREATE TABLE IF NOT EXISTS cost_import (
  import_id TEXT PRIMARY KEY,        -- focus:<16 hex>, the file's content hash
  source TEXT NOT NULL,              -- 'focus'
  provider TEXT NOT NULL,            -- the accepted lines' providers, sorted and comma-joined
  file_sha256 TEXT NOT NULL,         -- 64 hex
  imported_at INTEGER NOT NULL       -- epoch ms of the (last) accepted import
);
```

(The DDL file also carries length and value CHECKs on `source`, `provider`, `billing_period`, `charge_day`, `charge_category`, `currency`, `tags_json`, `import_id` and `file_sha256`.)

## V110 — cost line consumed quantity and priced flag (Phase 7, the Cost Pack, slice 8, 2026-11-28)

Authoritative source: `packages/gateway/src/index/cost-line-quantity-v110-sql.ts` (the step is `migrateIndexedV109ToV110` in `index/migrations/column-steps.ts`, which reads the columns once and adds only the missing ones, so it is re-runnable).

```sql
ALTER TABLE cost_line ADD COLUMN consumed_quantity REAL;   -- FOCUS ConsumedQuantity; a measure, not in the grain
ALTER TABLE cost_line ADD COLUMN consumed_unit TEXT CHECK (consumed_unit IS NULL OR length(consumed_unit) BETWEEN 1 AND 32);
ALTER TABLE cost_line ADD COLUMN priced INTEGER NOT NULL DEFAULT 1 CHECK (priced IN (0, 1));
```

No backfill: a line from before V110 is priced and has no quantity. A `priced = 0` line (a CI source with no owner-set rate) has `billed_cost` 0 and `effective_cost` NULL (the store refuses anything else), and the cost views name its quantity as unpriced instead of adding it to a money total. Written only by `finops/cost-line-store.ts` (D24 `cost-line-confined`).
