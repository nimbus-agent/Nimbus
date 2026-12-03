/**
 * `[cost.climatiq]` - how Climatiq estimates carbon from the owner's own spend (Phase 8 S5a-2). Read by
 * `cost-toml.ts`, which refuses the whole cost config on any error here, as it does for every cost section.
 *
 * ```toml
 * [cost.climatiq]
 * activity_id = "professional_services-type_computer_related_services-basis_product"  # the spend-based factor's activity
 * region = "US"      # the spend's country (ISO 3166 two letters)
 * max_items = 300    # a month with more (provider, service, currency) groups is a stated gap, never a silent cut
 * ```
 *
 * No cloud-specific spend factor is documented by Climatiq, so the default is EXIOBASE's computer-related services
 * activity (documentation-inferred; a `no_emission_factors_found` answer is a stated gap). Every value changes the
 * input of a billed estimate, so each is part of the month's input hash.
 */

export const CLIMATIQ_DEFAULT_ACTIVITY_ID =
  "professional_services-type_computer_related_services-basis_product";

export interface NimbusCostClimatiqConfig {
  readonly activityId: string;
  /** ISO 3166-1 alpha-2, upper case. */
  readonly region: string;
  readonly maxItems: number;
}

export const DEFAULT_COST_CLIMATIQ_CONFIG: NimbusCostClimatiqConfig = Object.freeze({
  activityId: CLIMATIQ_DEFAULT_ACTIVITY_ID,
  region: "US",
  maxItems: 300,
});

export class CostClimatiqConfigError extends Error {}

const KEYS: ReadonlySet<string> = new Set(["activity_id", "region", "max_items"]);
const ACTIVITY_RE = /^[A-Za-z0-9_.-]{1,200}$/;
const REGION_RE = /^[A-Za-z]{2}$/;

export function readCostClimatiqTable(t: Record<string, unknown>): NimbusCostClimatiqConfig {
  for (const k of Object.keys(t)) {
    if (!KEYS.has(k)) throw new CostClimatiqConfigError(`[cost.climatiq]: unknown key "${k}"`);
  }
  const activity = t["activity_id"] ?? DEFAULT_COST_CLIMATIQ_CONFIG.activityId;
  if (typeof activity !== "string" || !ACTIVITY_RE.test(activity)) {
    throw new CostClimatiqConfigError(
      "[cost.climatiq].activity_id must be a Climatiq activity id: 1 to 200 letters, digits, _ . or -",
    );
  }
  const region = t["region"] ?? DEFAULT_COST_CLIMATIQ_CONFIG.region;
  if (typeof region !== "string" || !REGION_RE.test(region)) {
    throw new CostClimatiqConfigError(
      "[cost.climatiq].region must be a two-letter country code (ISO 3166), e.g. US",
    );
  }
  const maxItems = t["max_items"] ?? DEFAULT_COST_CLIMATIQ_CONFIG.maxItems;
  if (
    typeof maxItems !== "number" ||
    !Number.isInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > 1000
  ) {
    throw new CostClimatiqConfigError(
      "[cost.climatiq].max_items must be an integer from 1 to 1000",
    );
  }
  return Object.freeze({ activityId: activity, region: region.toUpperCase(), maxItems });
}
