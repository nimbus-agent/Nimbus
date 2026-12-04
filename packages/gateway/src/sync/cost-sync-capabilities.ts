// Phase 7 (the Cost Pack, slices 5, 6 and 8): the cost capabilities of a bound SyncContext (static D24,
// `cost-line-confined`). Kept out of `sync-capabilities.ts`, which spreads them in. Each is bound to the
// syncable's own service: the line `source` is the service id and is never a parameter, and only a cost-sync
// service may call them, so a sync can never read, write or re-price another source's lines (a FOCUS import's
// included).
import type { Database } from "bun:sqlite";

import { loadNimbusCostFromConfigDir } from "../config/cost-toml.ts";
import type { CostLine } from "../finops/cost-line.ts";
import type { ReplaceCostLinesResult, RepriceCostLinesResult } from "../finops/cost-line-store.ts";
import type { CostRates } from "../finops/cost-rate-price.ts";
import { type CostSpendResult, readCostViewSpendForMonth } from "../finops/cost-spend-read.ts";
import {
  type CostSyncTarget,
  ingestSyncedCostLines,
  readOwnSyncedCostLines,
  readOwnSyncedProviders,
  repriceSyncedCostLines,
} from "../finops/cost-sync-intake.ts";
import { loadSchedulerState } from "./scheduler-store.ts";

/** The services that may use the cost capabilities. */
export const COST_SYNC_SERVICES: ReadonlySet<string> = new Set([
  "github_billing",
  "openai_billing",
  "anthropic_billing",
  "gitlab_billing",
  "bitbucket_billing",
  "jenkins_billing",
  "aws_billing",
  "azure_billing",
  "gcp_billing",
  "bigquery_jobs",
  "snowflake_usage",
  "databricks_usage",
  "cloudhealth",
  "flexera",
  "cloud_carbon_footprint",
  "climatiq",
]);

/** Phase 8 S5a-2: the services that may read the month's spend as the cost views count it (a calculator over it). */
const SPEND_READ_SERVICES: ReadonlySet<string> = new Set(["climatiq"]);

export interface CostSyncCapabilities {
  /**
   * Replaces THIS service's cost lines of one (provider, billing account, month). One transaction; a line of any
   * other source, provider, account or month refuses the whole call.
   */
  replaceCostLinesForMonth(
    target: CostSyncTarget,
    lines: readonly CostLine[],
  ): ReplaceCostLinesResult;
  /** THIS service's stored lines of one (provider, billing account, month): what a delta sync builds on. */
  readOwnCostLinesForMonth(target: CostSyncTarget): CostLine[];
  /**
   * The providers THIS service stores lines for in one (billing account, month). A multi-provider source (a cost
   * platform) clears a provider that disappeared on restatement from this, never from a cursor a full sync resets.
   */
  readOwnCostProvidersForMonth(target: {
    readonly billingAccountId: string;
    readonly month: string;
  }): string[];
  /** Prices THIS service's stored lines again from their quantity and `rate_key` (a changed rate; no API call). */
  repriceOwnCostLines(rates: CostRates): RepriceCostLinesResult;
  /**
   * Phase 8 S5a-2: one month's spend as the cost views count it under the owner's `[cost]` config, per (provider,
   * service, currency, day), for a calculator over it (Climatiq). Read-only; a `[cost]` error is `{ ok: false }`.
   */
  readCostViewSpendForMonth(month: string): CostSpendResult;
}

const COST_CAPABILITY_NAMES = [
  "replaceCostLinesForMonth",
  "readOwnCostLinesForMonth",
  "readOwnCostProvidersForMonth",
  "repriceOwnCostLines",
  "readCostViewSpendForMonth",
] as const;

export function buildCostSyncCapabilities(
  db: Database,
  serviceId: string,
  opts: { readonly configDir?: string } = {},
): CostSyncCapabilities {
  const allowed = (what: string): void => {
    if (!COST_SYNC_SERVICES.has(serviceId)) {
      throw new Error(`${what} is not available to "${serviceId}".`);
    }
  };
  // `connector remove` deletes the scheduler row and the lines: a run that was still fetching must not write
  // them back. Checked at the write (one synchronous step with it), not before the fetch.
  const notRemoved = (): void => {
    if (loadSchedulerState(db, serviceId) === null) {
      throw new Error(`${serviceId} was removed during this sync; its cost lines are not written`);
    }
  };
  return {
    replaceCostLinesForMonth: (target, lines) => {
      allowed("replaceCostLinesForMonth");
      notRemoved();
      return ingestSyncedCostLines(db, serviceId, target, lines, Date.now());
    },
    readOwnCostLinesForMonth: (target) => {
      allowed("readOwnCostLinesForMonth");
      return readOwnSyncedCostLines(db, serviceId, target);
    },
    readOwnCostProvidersForMonth: (target) => {
      allowed("readOwnCostProvidersForMonth");
      return readOwnSyncedProviders(db, serviceId, target);
    },
    repriceOwnCostLines: (rates) => {
      allowed("repriceOwnCostLines");
      notRemoved();
      return repriceSyncedCostLines(db, serviceId, rates);
    },
    // Loaded per call, so the owner's current [cost] rules apply; never defaults when the config dir is unknown.
    readCostViewSpendForMonth: (month) => {
      const configDir = opts.configDir;
      if (!SPEND_READ_SERVICES.has(serviceId) || configDir === undefined) {
        throw new Error(`readCostViewSpendForMonth is not available to "${serviceId}".`);
      }
      return readCostViewSpendForMonth(
        db,
        loadNimbusCostFromConfigDir(configDir),
        month,
        Date.now(),
      );
    },
  };
}

/** The three capabilities, each refusing with `refuse` (an unbound or local-only context). */
export function refusingCostSyncCapabilities(
  refuse: (what: string) => never,
): CostSyncCapabilities {
  const out = {} as Record<(typeof COST_CAPABILITY_NAMES)[number], () => never>;
  for (const name of COST_CAPABILITY_NAMES) out[name] = () => refuse(name);
  return out;
}
