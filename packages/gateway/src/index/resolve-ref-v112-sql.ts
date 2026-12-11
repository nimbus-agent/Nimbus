/**
 * V112 - item ref lookup indexes (Phase 8.5, `items.resolve` / `items.fetch`).
 *
 * Two partial expression indexes on `item`, so resolving a branch name or a PR/issue number to an
 * indexed item is an index probe rather than a table scan. `idx_item_ref_branch` serves
 * `(type, repo, branch, service)` lookups; `idx_item_ref_number` serves `(service, type, repo, number)`
 * lookups and is restricted to rows whose `$.number` is a JSON integer.
 *
 * `metadata` is free-form connector JSON and can be NULL or malformed, and `json_type` throws on
 * malformed JSON. SQLite does not promise `AND` short-circuit order, so the number index guards
 * `json_type` with a `CASE WHEN json_valid(...)` instead of a bare `AND`. The resolver's queries
 * (`index/resolve-by-ref.ts`) must repeat both predicates byte for byte, or SQLite will not use the index.
 */
export const RESOLVE_REF_V112_SQL: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_item_ref_branch ON item (
  type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.branch'), service
) WHERE json_valid(metadata)`,
  `CREATE INDEX IF NOT EXISTS idx_item_ref_number ON item (
  service, type, json_extract(metadata,'$.repo'), json_extract(metadata,'$.number')
) WHERE json_valid(metadata)
  AND CASE WHEN json_valid(metadata) THEN json_type(metadata,'$.number') END = 'integer'`,
];
