// Phase 8 S5a-1: the carbon view behind `nimbus cost carbon`. Pure (static rule D48): the IPC handler gathers the
// carbon lines, freshness, gaps and the configured carbon sources, and this module sums them. Only kgCO2e lines
// in the window count; the kWh comes from each line's `kwh` tag and is never mixed into a cost.
//
// Three answers stay distinct: no carbon source configured, a source configured with nothing in the window, and a
// source whose sync recorded a gap (carried on its freshness row).

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { CARBON_UNIT } from "./carbon-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { type CostFreshness, type CostWindow, costFreshness } from "./cost-views.ts";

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
  readonly kwh: number;
}

export interface CarbonServiceTotal {
  readonly provider: string;
  readonly service: string;
  readonly kgCo2e: number;
}

export interface CarbonView {
  readonly window: CostWindow;
  readonly status: "not_configured" | "no_data" | "ok";
  readonly totalKgCo2e: number;
  readonly totalKwh: number;
  readonly byProvider: readonly CarbonProviderTotal[];
  readonly topServices: readonly CarbonServiceTotal[];
  /** Days in the window with at least one carbon line. */
  readonly days: number;
  readonly freshness: readonly CostFreshness[];
}

function kwhOf(l: CostLine): number {
  const n = Number(l.tags["kwh"]);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

const byKgThenName =
  <T extends { kgCo2e: number }>(name: (t: T) => string) =>
  (a: T, b: T): number =>
    b.kgCo2e - a.kgCo2e || codeUnitCompare(name(a), name(b));

export function carbonView(input: CarbonViewInput): CarbonView {
  const { fromDay, toDay } = input.range;
  const inWindow = input.lines.filter(
    (l) => l.consumedUnit === CARBON_UNIT && l.chargeDay >= fromDay && l.chargeDay <= toDay,
  );
  const providers = new Map<string, { kgCo2e: number; kwh: number }>();
  const services = new Map<string, CarbonServiceTotal & { kgCo2e: number }>();
  const days = new Set<string>();
  let totalKgCo2e = 0;
  let totalKwh = 0;
  for (const l of inWindow) {
    const kg = l.consumedQuantity ?? 0;
    const kwh = kwhOf(l);
    totalKgCo2e += kg;
    totalKwh += kwh;
    days.add(l.chargeDay);
    const p = providers.get(l.provider) ?? { kgCo2e: 0, kwh: 0 };
    p.kgCo2e += kg;
    p.kwh += kwh;
    providers.set(l.provider, p);
    const key = JSON.stringify([l.provider, l.serviceName]);
    const s = services.get(key) ?? { provider: l.provider, service: l.serviceName, kgCo2e: 0 };
    s.kgCo2e += kg;
    services.set(key, s);
  }
  let status: CarbonView["status"] = "ok";
  if (input.configured.length === 0) status = "not_configured";
  else if (inWindow.length === 0) status = "no_data";
  return {
    window: input.range,
    status,
    totalKgCo2e,
    totalKwh,
    byProvider: [...providers.entries()]
      .map(([provider, t]) => ({ provider, kgCo2e: t.kgCo2e, kwh: t.kwh }))
      .sort(byKgThenName((p) => p.provider)),
    topServices: [...services.values()]
      .sort(byKgThenName((s) => `${s.provider}/${s.service}`))
      .slice(0, CARBON_TOP_SERVICES)
      .map((s) => ({ provider: s.provider, service: s.service, kgCo2e: s.kgCo2e })),
    days: days.size,
    // Without lines or a range, no kgCO2e line is ever labelled unpriced.
    freshness: costFreshness({
      lastDays: input.lastDays,
      nowMs: input.nowMs,
      sourceGaps: input.sourceGaps,
    }),
  };
}
