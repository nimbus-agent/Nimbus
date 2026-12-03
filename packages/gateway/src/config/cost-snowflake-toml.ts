/**
 * `[cost.snowflake]` - the warehouse and role Snowflake usage attribution runs its statement with (Phase 8 S4b). Read
 * by `cost-toml.ts`, which refuses the whole cost config on any error here, as it does for every cost section.
 *
 * ```toml
 * [cost.snowflake]
 * warehouse = "COST_WH"      # the warehouse that runs the usage statement (nothing is read until set)
 * role = "COST_READER"       # optional; must hold SNOWFLAKE.USAGE_VIEWER and USAGE on the warehouse
 * credit_price_usd = 3.0     # optional; prices the attribution estimate only, never a cost line
 * ```
 *
 * The warehouse and role go into the SQL API request's own fields (never into the SQL), and are still held to the
 * unquoted-identifier alphabet.
 */

export interface NimbusCostSnowflakeConfig {
  readonly warehouse: string | null;
  readonly role: string | null;
  /** USD per credit, for the estimate only; null shows credits with no money. */
  readonly creditPriceUsd: number | null;
}

export const DEFAULT_COST_SNOWFLAKE_CONFIG: NimbusCostSnowflakeConfig = Object.freeze({
  warehouse: null,
  role: null,
  creditPriceUsd: null,
});

export class CostSnowflakeConfigError extends Error {}

/** A Snowflake unquoted identifier: a letter or `_`, then letters, digits, `_` and `$` (at most 255). */
export const SNOWFLAKE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]{0,254}$/;

const KEYS = new Set(["warehouse", "role", "credit_price_usd"]);

function identifier(t: Record<string, unknown>, key: "warehouse" | "role"): string | null {
  const v = t[key];
  if (v === undefined) return null;
  if (typeof v !== "string" || !SNOWFLAKE_IDENTIFIER_RE.test(v)) {
    throw new CostSnowflakeConfigError(
      `[cost.snowflake].${key} must be an unquoted Snowflake identifier (letters, digits, _ and $)`,
    );
  }
  return v;
}

export function readCostSnowflakeTable(t: Record<string, unknown>): NimbusCostSnowflakeConfig {
  for (const k of Object.keys(t)) {
    if (!KEYS.has(k)) throw new CostSnowflakeConfigError(`[cost.snowflake]: unknown key "${k}"`);
  }
  const price = t["credit_price_usd"];
  if (
    price !== undefined &&
    (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || price > 100)
  ) {
    throw new CostSnowflakeConfigError(
      "[cost.snowflake].credit_price_usd must be a price in USD above 0 and at most 100",
    );
  }
  return Object.freeze({
    warehouse: identifier(t, "warehouse"),
    role: identifier(t, "role"),
    creditPriceUsd: price === undefined ? null : price,
  });
}
