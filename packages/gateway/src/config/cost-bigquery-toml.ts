/**
 * `[cost.bigquery]` - which BigQuery projects' query jobs are read for cost attribution (Phase 8 S4a). Read by
 * `cost-toml.ts`, which refuses the whole cost config on any error here, as it does for every cost section.
 *
 * ```toml
 * [cost.bigquery]
 * projects = ["analytics-prod"]   # 1..10 project ids whose INFORMATION_SCHEMA.JOBS is read
 * region = "us"                   # the BigQuery location of those jobs (one for all projects)
 * price_per_tib = 6.25            # USD per TiB billed, for the estimate only (default: the US on-demand list price)
 * max_bytes_billed = 53687091200  # the byte cap of every query (default 50 GiB)
 * ```
 *
 * The project ids and the region are interpolated into the SQL, so both are checked against a closed alphabet.
 * Nothing is read until `projects` is set.
 */
import {
  COST_GCP_DEFAULT_MAX_BYTES,
  COST_GCP_MAX_MAX_BYTES,
  COST_GCP_MIN_MAX_BYTES,
} from "./cost-gcp-toml.ts";

export interface NimbusCostBigqueryConfig {
  readonly projects: readonly string[];
  readonly region: string;
  /** USD per TiB billed: prices the attribution estimate, never a cost line. */
  readonly pricePerTib: number;
  readonly maxBytesBilled: number;
}

export const COST_BIGQUERY_MAX_PROJECTS = 10;
/** The US multi-region on-demand list price per TiB; the owner sets their own region or contract price. */
export const COST_BIGQUERY_DEFAULT_PRICE_PER_TIB = 6.25;

export const DEFAULT_COST_BIGQUERY_CONFIG: NimbusCostBigqueryConfig = Object.freeze({
  projects: Object.freeze([]) as readonly string[],
  region: "us",
  pricePerTib: COST_BIGQUERY_DEFAULT_PRICE_PER_TIB,
  maxBytesBilled: COST_GCP_DEFAULT_MAX_BYTES,
});

export class CostBigqueryConfigError extends Error {}

/** A GCP project id: 6..30 of lowercase letters, digits and hyphens, starting with a letter, not ending in a hyphen. */
export const BIGQUERY_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** A BigQuery location id (`us`, `eu`, `europe-west2`, `us-central1`). */
export const BIGQUERY_REGION_RE = /^[a-z]+(?:-[a-z0-9]+)*$/;

const KEYS = new Set(["projects", "region", "price_per_tib", "max_bytes_billed"]);

function readProjects(v: unknown): readonly string[] {
  if (v === undefined) return Object.freeze([]);
  if (!Array.isArray(v) || v.length > COST_BIGQUERY_MAX_PROJECTS) {
    throw new CostBigqueryConfigError(
      `[cost.bigquery].projects: a list of up to ${String(COST_BIGQUERY_MAX_PROJECTS)} project ids`,
    );
  }
  const seen = new Set<string>();
  for (const p of v as unknown[]) {
    if (typeof p !== "string" || !BIGQUERY_PROJECT_RE.test(p)) {
      throw new CostBigqueryConfigError(
        `[cost.bigquery].projects: ${JSON.stringify(p)?.slice(0, 60) ?? "undefined"} is not a project id`,
      );
    }
    if (seen.has(p))
      throw new CostBigqueryConfigError(`[cost.bigquery].projects: ${p} is listed twice`);
    seen.add(p);
  }
  return Object.freeze([...(v as string[])]);
}

export function readCostBigqueryTable(t: Record<string, unknown>): NimbusCostBigqueryConfig {
  for (const k of Object.keys(t)) {
    if (!KEYS.has(k)) throw new CostBigqueryConfigError(`[cost.bigquery]: unknown key "${k}"`);
  }
  const region = t["region"] ?? DEFAULT_COST_BIGQUERY_CONFIG.region;
  if (typeof region !== "string" || !BIGQUERY_REGION_RE.test(region)) {
    throw new CostBigqueryConfigError(
      "[cost.bigquery].region must be a BigQuery location id, such as us or europe-west2",
    );
  }
  const price = t["price_per_tib"] ?? COST_BIGQUERY_DEFAULT_PRICE_PER_TIB;
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || price > 1000) {
    throw new CostBigqueryConfigError(
      "[cost.bigquery].price_per_tib must be a price in USD above 0 and at most 1000",
    );
  }
  const max = t["max_bytes_billed"] ?? COST_GCP_DEFAULT_MAX_BYTES;
  if (
    typeof max !== "number" ||
    !Number.isSafeInteger(max) ||
    max < COST_GCP_MIN_MAX_BYTES ||
    max > COST_GCP_MAX_MAX_BYTES
  ) {
    throw new CostBigqueryConfigError(
      `[cost.bigquery].max_bytes_billed must be a whole number of bytes from ${String(COST_GCP_MIN_MAX_BYTES)} (1 GiB) to ${String(COST_GCP_MAX_MAX_BYTES)} (10 TiB)`,
    );
  }
  return Object.freeze({
    projects: readProjects(t["projects"]),
    region,
    pricePerTib: price,
    maxBytesBilled: max,
  });
}
