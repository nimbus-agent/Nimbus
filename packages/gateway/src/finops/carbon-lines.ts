// Phase 8 S5a-1: Cloud Carbon Footprint's `GET /api/footprint?groupBy=day` answer, as QUANTITY-ONLY cost lines:
// `priced: false`, `billedCost` 0, `consumedQuantity` in kgCO2e (CCF reports metric tonnes), the kWh in a tag.
// Carbon never carries money and never reaches a cost view (`CARBON_SOURCES` in `cost-view-input.ts`); the carbon
// view (`carbon-view.ts`) reads these lines on its own. CCF's `cost` field is ignored: it is the billing input,
// which is already in the cost series.
//
// Estimates are first merged by grain (day, provider, account, service, region): CCF can return two estimates on
// one key that differ only in `accountName` or `usesAverageCPUConstant`, which would otherwise collide on
// `cost_line`'s UNIQUE grain or split one grain into two rows. Parsing fails closed: one unreadable day or
// estimate leaves the whole month unmapped, so the sync writes nothing for it.
//
// Pure (static rule D48): `connectors/ccf-sync.ts` imports the source id and the mapper from here.
import type { CostLine } from "./cost-line.ts";
import { canonicalProvider } from "./provider-alias.ts";

export const CCF_SOURCE = "cloud_carbon_footprint";
/** The one billing scope every CCF line carries: never the host, which stays in the Vault. */
export const CCF_SCOPE = "cloud_carbon_footprint";
export const CARBON_UNIT = "kgCO2e";

const DAY_PREFIX = /^(\d{4}-\d{2}-\d{2})T/;
const KG_PER_TONNE = 1000;

export type CcfCarbonLinesResult =
  | { readonly ok: true; readonly byProvider: ReadonlyMap<string, readonly CostLine[]> }
  | { readonly ok: false; readonly reason: string };

interface Grain {
  readonly day: string;
  readonly provider: string;
  readonly account: string | null;
  readonly service: string;
  readonly region: string | null;
  tonnes: number;
  kwh: number;
}

/** A real calendar day (`2026-02-30` and `2026-10-99` are not). */
function isCalendarDay(day: string): boolean {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** A non-negative finite number, or `undefined`. */
function amount(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** A missing, null or blank optional text is one value: `null`. */
function optionalText(v: unknown): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" ? null : t;
}

function requiredText(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

/** The footprint answer's list of days (a bare array, or wrapped as `{ data: [...] }`), or `undefined`. */
export function ccfDays(body: unknown): readonly unknown[] | undefined {
  if (Array.isArray(body)) return body;
  if (isRecord(body) && Array.isArray(body["data"])) return body["data"];
  return undefined;
}

/** Adds one estimate to its grain; `false` when the estimate cannot be read. */
function addEstimate(grains: Map<string, Grain>, day: string, e: unknown): boolean {
  if (!isRecord(e)) return false;
  const providerName = requiredText(e["cloudProvider"]);
  const provider = providerName === undefined ? null : canonicalProvider(providerName);
  const service = requiredText(e["serviceName"]);
  const tonnes = amount(e["co2e"]);
  const kwh = amount(e["kilowattHours"]);
  const account = optionalText(e["accountId"]);
  const region = optionalText(e["region"]);
  if (provider === null || service === undefined || tonnes === undefined || kwh === undefined) {
    return false;
  }
  if (account === undefined || region === undefined) return false;
  const key = JSON.stringify([day, provider, account, service, region]);
  const g = grains.get(key);
  if (g === undefined) {
    grains.set(key, { day, provider, account, service, region, tonnes, kwh });
  } else {
    g.tonnes += tonnes;
    g.kwh += kwh;
  }
  return true;
}

function lineOf(g: Grain, month: string): CostLine {
  return {
    source: CCF_SOURCE,
    provider: g.provider,
    billingAccountId: CCF_SCOPE,
    billingPeriod: month,
    chargeDay: g.day,
    subAccountId: g.account,
    subAccountName: null,
    serviceName: g.service,
    serviceCategory: null,
    regionId: g.region,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: "usage",
    billedCost: 0,
    effectiveCost: null,
    // Required by the line contract; no money is carried.
    currency: "USD",
    tags: { kwh: String(g.kwh), carbon_source: "ccf" },
    repo: null,
    workflow: null,
    model: null,
    importId: `${CCF_SOURCE}:${month}`,
    consumedQuantity: g.tonnes * KG_PER_TONNE,
    consumedUnit: CARBON_UNIT,
    priced: false,
  };
}

/** One month of CCF's daily footprint, grouped by provider; fails closed on any unreadable day or estimate. */
export function ccfCarbonLines(body: unknown, month: string): CcfCarbonLinesResult {
  const days = ccfDays(body);
  if (days === undefined)
    return { ok: false, reason: "the footprint answer is not a list of days" };
  const grains = new Map<string, Grain>();
  for (const d of days) {
    if (!isRecord(d) || typeof d["timestamp"] !== "string") {
      return { ok: false, reason: "a footprint day could not be read" };
    }
    const day = DAY_PREFIX.exec(d["timestamp"])?.[1];
    if (day === undefined || day.slice(0, 7) !== month || !isCalendarDay(day)) {
      return { ok: false, reason: "a footprint day is outside the month" };
    }
    const estimates = d["serviceEstimates"];
    if (!Array.isArray(estimates))
      return { ok: false, reason: "a footprint day could not be read" };
    for (const e of estimates) {
      if (!addEstimate(grains, day, e)) {
        return { ok: false, reason: "a footprint estimate could not be read" };
      }
    }
  }
  const byProvider = new Map<string, CostLine[]>();
  for (const g of grains.values()) {
    const lines = byProvider.get(g.provider) ?? [];
    lines.push(lineOf(g, month));
    byProvider.set(g.provider, lines);
  }
  return { ok: true, byProvider };
}
