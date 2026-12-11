/**
 * `[cost.databricks]` - the SQL warehouse Databricks usage attribution runs its statement on (Phase 8 S4c). Read by
 * `cost-toml.ts`, which refuses the whole cost config on any error here, as it does for every cost section.
 *
 * ```toml
 * [cost.databricks]
 * warehouse_id = "0123456789abcdef"   # the SQL warehouse that runs the usage statement (nothing is read until set)
 * ```
 *
 * The id goes into the request body (never into the SQL or a path) and is still held to Databricks' 16-hex form.
 */

export interface NimbusCostDatabricksConfig {
  readonly warehouseId: string | null;
}

export const DEFAULT_COST_DATABRICKS_CONFIG: NimbusCostDatabricksConfig = Object.freeze({
  warehouseId: null,
});

export class CostDatabricksConfigError extends Error {}

export const DATABRICKS_WAREHOUSE_ID_RE = /^[0-9a-f]{16}$/;

export function readCostDatabricksTable(t: Record<string, unknown>): NimbusCostDatabricksConfig {
  for (const k of Object.keys(t)) {
    if (k !== "warehouse_id") {
      throw new CostDatabricksConfigError(`[cost.databricks]: unknown key "${k}"`);
    }
  }
  const id = t["warehouse_id"];
  if (id === undefined) return DEFAULT_COST_DATABRICKS_CONFIG;
  if (typeof id !== "string" || !DATABRICKS_WAREHOUSE_ID_RE.test(id)) {
    throw new CostDatabricksConfigError(
      "[cost.databricks].warehouse_id must be a SQL warehouse id: 16 lowercase hexadecimal characters",
    );
  }
  return Object.freeze({ warehouseId: id });
}
