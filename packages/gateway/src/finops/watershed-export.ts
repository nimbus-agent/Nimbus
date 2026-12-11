// Phase 8 S5a-3: the owner's Watershed comprehensive footprint export (CSV), read locally (owner ruling 2026-12-01:
// "Watershed: read existing exports only"). Pure (static rule D48): no network, no credential.
//
// The footprint file's rows join to the `cloud_usage_and_spend` activity file (footprint `activity_data_join_key` =
// activity `footprint_join_key`, where `activity_data_table` names that file); only those rows are cloud and are read.
// A row is monthly kgCO2e (per the column names). Rows are summed per (month, provider, service) into month-grain
// carbon lines (S5a-1's quantity-only shape: `priced: false`, `billedCost` 0, kgCO2e; `chargeDay` the month's first
// day, tag `grain: "month"`, never spread to days). A provider outside aws, azure and gcp is counted as unmapped and
// a footprint row that does not join is counted; neither is coerced. Anything that would make a figure wrong refuses
// the whole file pair: a missing column, a negative or non-finite figure, a duplicate cloud join key (a 1-to-N join
// would multiply emissions), a month that differs between the files, or a month that is not a calendar month.
//
// Stated bounds: the columns come from Watershed's documentation, not a live export; the `cloud_provider` values and
// the market-based header (`ghg_emissions_market_based`, no unit suffix in the docs) are unverified.

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { CostLine } from "./cost-line.ts";
import { parseCsv } from "./focus-csv.ts";
import { knownProvider } from "./provider-alias.ts";

export const WATERSHED_SOURCE = "watershed";
/** The one billing scope every Watershed line carries. */
export const WATERSHED_SCOPE = "watershed";
export const WATERSHED_CLOUD_TABLE = "cloud_usage_and_spend";

export type WatershedBasis = "location" | "market";
export const WATERSHED_BASIS_COLUMN: Readonly<Record<WatershedBasis, string>> = {
  location: "ghg_emissions_location_based_kgco2e",
  market: "ghg_emissions_market_based",
};

const FOOTPRINT_REQUIRED = ["month", "activity_data_join_key", "activity_data_table"] as const;
const CLOUD_REQUIRED = ["footprint_join_key", "month", "cloud_provider", "cloud_service"] as const;
const MONTH_RE = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/;

export class WatershedExportError extends Error {}

export interface WatershedCounts {
  /** Footprint rows read as cloud and joined. */
  readonly cloud: number;
  /** Footprint rows of another activity table (not cloud; not imported). */
  readonly nonCloud: number;
  /** Cloud footprint rows with a blank join key or no matching cloud row. */
  readonly unjoined: number;
  /** Joined rows whose provider is not aws, azure or gcp, or whose service is blank. */
  readonly unmapped: number;
}

export interface WatershedParse {
  /** month -> provider -> its lines. */
  readonly byMonth: ReadonlyMap<string, ReadonlyMap<string, readonly CostLine[]>>;
  readonly months: readonly string[];
  readonly counts: WatershedCounts;
}

const has = (header: readonly string[], cols: readonly string[]): boolean =>
  cols.every((c) => header.includes(c));

/** A footprint data file's header (its join columns), never the activity file's. */
export function isFootprintHeader(header: readonly string[]): boolean {
  return has(header, FOOTPRINT_REQUIRED) && !header.includes("footprint_join_key");
}

/** The `cloud_usage_and_spend` activity file's header. */
export function isCloudHeader(header: readonly string[]): boolean {
  return has(header, CLOUD_REQUIRED) && !header.includes("activity_data_join_key");
}

/** `YYYY-MM` or a real `YYYY-MM-DD`, as `YYYY-MM`; anything else refuses the file. */
function monthOf(raw: string | undefined, file: string): string {
  const m = MONTH_RE.exec((raw ?? "").trim());
  const [, y, mo, d] = m ?? [];
  const month = Number(mo);
  if (y === undefined || mo === undefined || month < 1 || month > 12) {
    throw new WatershedExportError(
      `the ${file} file has a month that is not YYYY-MM or YYYY-MM-DD`,
    );
  }
  if (d !== undefined) {
    const ms = Date.parse(`${y}-${mo}-${d}T00:00:00Z`);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== `${y}-${mo}-${d}`) {
      throw new WatershedExportError(`the ${file} file has a month that is not a calendar date`);
    }
  }
  return `${y}-${mo}`;
}

/** The rows as records keyed by header, after checking every required column is there. */
function table(text: string, file: string, required: readonly string[]): Record<string, string>[] {
  const [header, ...rows] = parseCsv(text).filter((r) => !(r.length === 1 && r[0] === ""));
  if (header === undefined) throw new WatershedExportError(`the ${file} file is empty`);
  const cols = header.map((h) => h.trim());
  for (const c of required) {
    if (!cols.includes(c)) throw new WatershedExportError(`the ${file} file has no ${c} column`);
  }
  // A row with more or fewer fields than the header would read the wrong column (e.g. as kgCO2e): refuse it.
  for (const r of rows) {
    if (r.length !== cols.length) {
      throw new WatershedExportError(
        `the ${file} file has a row with ${String(r.length)} fields where the header has ${String(cols.length)}`,
      );
    }
  }
  return rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
}

function kgOf(raw: string | undefined): number {
  const t = (raw ?? "").trim();
  const n = t === "" ? Number.NaN : Number(t);
  if (!Number.isFinite(n) || n < 0) {
    throw new WatershedExportError(
      "the footprint file has an emissions figure that is not a finite number >= 0",
    );
  }
  return n;
}

/** The cloud rows by join key; a duplicate key refuses the import. */
function cloudByKey(cloudText: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const r of table(cloudText, "cloud activity", CLOUD_REQUIRED)) {
    const key = (r["footprint_join_key"] ?? "").trim();
    if (key === "") continue;
    if (out.has(key)) {
      throw new WatershedExportError("the cloud activity file has a duplicate footprint_join_key");
    }
    out.set(key, r);
  }
  return out;
}

function lineOf(
  month: string,
  provider: string,
  service: string,
  kg: number,
  basis: WatershedBasis,
  importId: string,
): CostLine {
  return {
    source: WATERSHED_SOURCE,
    provider,
    billingAccountId: WATERSHED_SCOPE,
    billingPeriod: month,
    chargeDay: `${month}-01`,
    subAccountId: null,
    subAccountName: null,
    serviceName: service,
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    // Required by the line contract; no money is carried.
    currency: "USD",
    tags: { carbon_source: "watershed", grain: "month", basis },
    repo: null,
    workflow: null,
    model: null,
    importId,
    consumedQuantity: kg,
    consumedUnit: "kgCO2e",
    priced: false,
  };
}

export function parseWatershedExport(
  footprintText: string,
  cloudText: string,
  basis: WatershedBasis,
  importId: string,
): WatershedParse {
  const kgColumn = WATERSHED_BASIS_COLUMN[basis];
  const footprint = table(footprintText, "footprint", [...FOOTPRINT_REQUIRED, kgColumn]);
  const cloud = cloudByKey(cloudText);
  const sums = new Map<string, { month: string; provider: string; service: string; kg: number }>();
  let cloudRows = 0;
  let nonCloud = 0;
  let unjoined = 0;
  let unmapped = 0;
  for (const r of footprint) {
    if ((r["activity_data_table"] ?? "").trim() !== WATERSHED_CLOUD_TABLE) {
      nonCloud += 1;
      continue;
    }
    const kg = kgOf(r[kgColumn]);
    const month = monthOf(r["month"], "footprint");
    const c = cloud.get((r["activity_data_join_key"] ?? "").trim());
    if (c === undefined) {
      unjoined += 1;
      continue;
    }
    if (monthOf(c["month"], "cloud activity") !== month) {
      throw new WatershedExportError(
        "a footprint row's month differs from its cloud activity row's month",
      );
    }
    const provider = knownProvider(c["cloud_provider"] ?? "");
    const service = (c["cloud_service"] ?? "").trim();
    if (provider === undefined || service === "") {
      unmapped += 1;
      continue;
    }
    cloudRows += 1;
    const key = JSON.stringify([month, provider, service]);
    const s = sums.get(key) ?? { month, provider, service, kg: 0 };
    s.kg += kg;
    sums.set(key, s);
  }
  const byMonth = new Map<string, Map<string, CostLine[]>>();
  for (const s of sums.values()) {
    const providers = byMonth.get(s.month) ?? new Map<string, CostLine[]>();
    const list = providers.get(s.provider) ?? [];
    list.push(lineOf(s.month, s.provider, s.service, s.kg, basis, importId));
    providers.set(s.provider, list);
    byMonth.set(s.month, providers);
  }
  return {
    byMonth,
    months: [...byMonth.keys()].sort(codeUnitCompare),
    counts: { cloud: cloudRows, nonCloud, unjoined, unmapped },
  };
}
