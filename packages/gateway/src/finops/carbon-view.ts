// Phase 8 S5a-1/S5a-2: the carbon view behind `nimbus cost carbon`. Pure (static rule D48): the IPC handler gathers
// the carbon lines, freshness, gaps and the configured carbon sources, and this module sums them. Only kgCO2e lines
// in the window count. Each carbon source is its OWN block and the blocks are never summed: Cloud Carbon Footprint
// estimates from usage (with kWh), Climatiq from spend (EXIOBASE factors, no kWh), and adding them would count the
// same infrastructure twice.
//
// Three answers stay distinct: no carbon source configured, a source configured with nothing in the window, and a
// source whose sync recorded a gap (carried on its freshness row).
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { CARBON_UNIT, CCF_SOURCE } from "./carbon-lines.ts";
import { CLIMATIQ_SOURCE } from "./climatiq-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { type CostFreshness, type CostWindow, costFreshness } from "./cost-views.ts";
import { WATERSHED_SOURCE } from "./watershed-export.ts";

export const CARBON_TOP_SERVICES = 10;

export interface CarbonViewInput {
  readonly lines: readonly CostLine[];
  readonly range: CostWindow;
  readonly nowMs: number;
  readonly lastDays: readonly { readonly source: string; readonly lastDay: string }[];
  readonly sourceGaps: ReadonlyMap<string, readonly string[]>;
  /** The carbon sources the owner has set up (a Vault key present). */
  readonly configured: readonly string[];
}

export interface CarbonProviderTotal {
  readonly provider: string;
  readonly kgCo2e: number;
  /** Null for a source that reports no energy (spend-based). */
  readonly kwh: number | null;
}

export interface CarbonServiceTotal {
  readonly provider: string;
  readonly service: string;
  readonly kgCo2e: number;
}

/** One carbon source's own figures; never added to another source's. */
export interface CarbonSourceBlock {
  readonly source: string;
  /** `usage`: estimated from cloud usage; `spend`: from money spent; `footprint`: the owner's own imported footprint. */
  readonly basis: "usage" | "spend" | "footprint";
  /** `day`: daily lines; `month` (S5a-3): monthly figures, never spread to days or added to a daily total. */
  readonly grain: "day" | "month";
  /** For a `month` source, the calendar months shown (`YYYY-MM`); empty for a daily one. */
  readonly months: readonly string[];
  /** One line on how the source estimates, shown beside its figures. */
  readonly note: string;
  readonly totalKgCo2e: number;
  readonly totalKwh: number | null;
  readonly byProvider: readonly CarbonProviderTotal[];
  readonly topServices: readonly CarbonServiceTotal[];
  /** Days in the window with at least one line of this source. */
  readonly days: number;
}

export interface CarbonView {
  readonly range: CostWindow;
  readonly status: "not_configured" | "no_data" | "ok";
  /** One block per carbon source with lines in the window: CCF, then Climatiq, then any other. */
  readonly sources: readonly CarbonSourceBlock[];
  readonly freshness: readonly CostFreshness[];
}

const SOURCE_INFO: ReadonlyMap<string, { basis: CarbonSourceBlock["basis"]; note: string }> =
  new Map([
    [
      CCF_SOURCE,
      { basis: "usage", note: "Cloud Carbon Footprint: estimated from your cloud usage" },
    ],
    [
      CLIMATIQ_SOURCE,
      {
        basis: "spend",
        note: "Climatiq: a spend-based estimate (EXIOBASE factors, not provider-specific)",
      },
    ],
    [
      WATERSHED_SOURCE,
      {
        basis: "footprint",
        note: "Watershed: your imported footprint, monthly figures for each calendar month in the window",
      },
    ],
  ]);

/** A month-grain line (Watershed): read by its billing month, never spread to days. */
const isMonthGrain = (l: CostLine): boolean => l.tags["grain"] === "month";

/** Known sources first, in `SOURCE_INFO` order (usage-based before spend-based); others after. */
const ORDER = [...SOURCE_INFO.keys()];
const sourceRank = (source: string): number => {
  const i = ORDER.indexOf(source);
  return i === -1 ? ORDER.length : i;
};

function kwhOf(l: CostLine): number {
  const n = Number(l.tags["kwh"]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const byKgThenName =
  <T extends { kgCo2e: number }>(name: (t: T) => string) =>
  (a: T, b: T): number =>
    b.kgCo2e - a.kgCo2e || codeUnitCompare(name(a), name(b));

function blockOf(source: string, lines: readonly CostLine[]): CarbonSourceBlock {
  const known = SOURCE_INFO.get(source) ?? { basis: "usage" as const, note: source };
  const footprintBasis = lines[0]?.tags["basis"];
  // A footprint source names its accounting basis; location- and market-based figures are separate blocks.
  const info =
    known.basis === "footprint" && (footprintBasis === "location" || footprintBasis === "market")
      ? { ...known, note: `${known.note} (${footprintBasis}-based)` }
      : known;
  const monthly = lines.some(isMonthGrain);
  const hasKwh = info.basis === "usage";
  const providers = new Map<string, { kgCo2e: number; kwh: number }>();
  const services = new Map<string, { provider: string; service: string; kgCo2e: number }>();
  const days = new Set<string>();
  let totalKgCo2e = 0;
  let totalKwh = 0;
  for (const l of lines) {
    const kg = l.consumedQuantity ?? 0;
    const kwh = kwhOf(l);
    totalKgCo2e += kg;
    totalKwh += kwh;
    days.add(monthly ? l.billingPeriod : l.chargeDay);
    const p = providers.get(l.provider) ?? { kgCo2e: 0, kwh: 0 };
    p.kgCo2e += kg;
    p.kwh += kwh;
    providers.set(l.provider, p);
    const key = JSON.stringify([l.provider, l.serviceName]);
    const s = services.get(key) ?? { provider: l.provider, service: l.serviceName, kgCo2e: 0 };
    s.kgCo2e += kg;
    services.set(key, s);
  }
  return {
    source,
    basis: info.basis,
    note: info.note,
    totalKgCo2e,
    grain: monthly ? "month" : "day",
    months: monthly ? [...days].sort(codeUnitCompare) : [],
    totalKwh: hasKwh ? totalKwh : null,
    byProvider: [...providers.entries()]
      .map(([provider, t]) => ({ provider, kgCo2e: t.kgCo2e, kwh: hasKwh ? t.kwh : null }))
      .sort(byKgThenName((p) => p.provider)),
    topServices: [...services.values()]
      .sort(byKgThenName((s) => `${s.provider}/${s.service}`))
      .slice(0, CARBON_TOP_SERVICES),
    days: monthly ? 0 : days.size,
  };
}

/** The block a line belongs to: its source, and for a footprint source also its basis (never mixed). */
const blockKey = (l: CostLine): string =>
  SOURCE_INFO.get(l.source)?.basis === "footprint"
    ? `${l.source}|${l.tags["basis"] ?? ""}`
    : l.source;

export function carbonView(input: CarbonViewInput): CarbonView {
  const { fromDay, toDay } = input.range;
  const bySource = new Map<string, CostLine[]>();
  for (const l of input.lines) {
    if (l.consumedUnit !== CARBON_UNIT) continue;
    // A monthly figure belongs to every window that overlaps its month; a daily one to its day.
    const inWindow = isMonthGrain(l)
      ? l.billingPeriod >= fromDay.slice(0, 7) && l.billingPeriod <= toDay.slice(0, 7)
      : l.chargeDay >= fromDay && l.chargeDay <= toDay;
    if (!inWindow) continue;
    const key = blockKey(l);
    const list = bySource.get(key) ?? [];
    list.push(l);
    bySource.set(key, list);
  }
  const sources = [...bySource.entries()]
    .sort(
      ([a, la], [b, lb]) =>
        sourceRank(la[0]?.source ?? a) - sourceRank(lb[0]?.source ?? b) || codeUnitCompare(a, b),
    )
    .map(([, lines]) => blockOf(lines[0]?.source ?? "", lines));
  let status: CarbonView["status"] = "ok";
  if (input.configured.length === 0) status = "not_configured";
  else if (sources.length === 0) status = "no_data";
  return {
    range: input.range,
    status,
    sources,
    // Without lines or a range, no kgCO2e line is ever labelled unpriced.
    freshness: costFreshness({
      lastDays: input.lastDays,
      nowMs: input.nowMs,
      sourceGaps: input.sourceGaps,
    }),
  };
}
