// Phase 8 S5a-2: Climatiq's spend-based estimates as carbon lines (S5a-1's quantity-only shape: `priced: false`,
// `billedCost` 0, kgCO2e in `consumedQuantity`, no kWh). Pure (static rule D48).
//
// The month's spend is grouped per (provider, service, currency); a group is sent only with a positive monthly total
// (a zero or credit-net group is skipped and counted). Each group's kg, a Climatiq Result for that group's own money,
// is spread over the group's days by each day's share of its POSITIVE spend (`max(day, 0) / Σ max(day, 0)`), so a
// credit changes the money sent but never yields a negative or credit-dated line. No factor (kg per currency unit) is
// derived or kept: Climatiq's terms forbid caching EXIOBASE factor data. Lines of one (day, provider, service) from two
// currency groups are merged; `factor` and `method` are kept only when every group agrees, else `mixed`.

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { CARBON_UNIT } from "./carbon-lines.ts";
import type { CostLine } from "./cost-line.ts";
import type { CostSpendRow } from "./cost-spend-read.ts";

/** Money is compared and sent to a millionth of a unit, so float residue is never a charge. */
const MONEY_SCALE = 1_000_000;

export const CLIMATIQ_SOURCE = "climatiq";
/** The one billing scope every Climatiq line carries. */
export const CLIMATIQ_SCOPE = "climatiq";

export interface ClimatiqGroup {
  readonly provider: string;
  readonly serviceName: string;
  readonly currency: string;
  /** The month's money, credits included; always positive for a group that is sent. */
  readonly money: number;
  /** The days with positive spend, with that spend. */
  readonly days: readonly { readonly chargeDay: string; readonly spend: number }[];
}

/** One group's estimate: its kgCO2e and the Result's method and factor id. */
export interface ClimatiqResult {
  readonly kg: number;
  readonly method: string;
  readonly factor: string;
}

export function climatiqGroups(rows: readonly CostSpendRow[]): {
  groups: ClimatiqGroup[];
  skipped: number;
} {
  const acc = new Map<
    string,
    { g: Omit<ClimatiqGroup, "money" | "days">; money: number; days: Map<string, number> }
  >();
  for (const r of rows) {
    const key = JSON.stringify([r.provider, r.serviceName, r.currency]);
    const a = acc.get(key) ?? {
      g: { provider: r.provider, serviceName: r.serviceName, currency: r.currency },
      money: 0,
      days: new Map<string, number>(),
    };
    a.money += r.amount;
    a.days.set(r.chargeDay, (a.days.get(r.chargeDay) ?? 0) + r.amount);
    acc.set(key, a);
  }
  const groups: ClimatiqGroup[] = [];
  let skipped = 0;
  for (const a of acc.values()) {
    const days = [...a.days.entries()]
      .filter(([, spend]) => spend > 0)
      .map(([chargeDay, spend]) => ({ chargeDay, spend }))
      .sort((x, y) => codeUnitCompare(x.chargeDay, y.chargeDay));
    // Credits that cancel the charges leave float residue (0.1 + 0.2 - 0.3 is about 5.6e-17): round it away first.
    const money = Math.round(a.money * MONEY_SCALE) / MONEY_SCALE;
    if (Number.isNaN(money) || money <= 0 || days.length === 0) {
      skipped += 1;
      continue;
    }
    groups.push({ ...a.g, money, days });
  }
  groups.sort(
    (x, y) =>
      codeUnitCompare(x.provider, y.provider) ||
      codeUnitCompare(x.serviceName, y.serviceName) ||
      codeUnitCompare(x.currency, y.currency),
  );
  return { groups, skipped };
}

interface Grain {
  readonly provider: string;
  readonly service: string;
  readonly day: string;
  kg: number;
  factor: string;
  method: string;
}

function addGrains(grains: Map<string, Grain>, g: ClimatiqGroup, r: ClimatiqResult): void {
  const positive = g.days.reduce((a, d) => a + d.spend, 0);
  for (const d of g.days) {
    const kg = (r.kg * d.spend) / positive;
    const key = JSON.stringify([g.provider, g.serviceName, d.chargeDay]);
    const prev = grains.get(key);
    if (prev === undefined) {
      grains.set(key, {
        provider: g.provider,
        service: g.serviceName,
        day: d.chargeDay,
        kg,
        factor: r.factor,
        method: r.method,
      });
      continue;
    }
    prev.kg += kg;
    if (prev.factor !== r.factor) prev.factor = "mixed";
    if (prev.method !== r.method) prev.method = "mixed";
  }
}

function grainLine(g: Grain, month: string): CostLine {
  return {
    source: CLIMATIQ_SOURCE,
    provider: g.provider,
    billingAccountId: CLIMATIQ_SCOPE,
    billingPeriod: month,
    chargeDay: g.day,
    subAccountId: null,
    subAccountName: null,
    serviceName: g.service,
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
    tags: { carbon_source: "climatiq", method: g.method, factor: g.factor, basis: "spend" },
    repo: null,
    workflow: null,
    model: null,
    importId: `${CLIMATIQ_SOURCE}:${month}`,
    consumedQuantity: g.kg,
    consumedUnit: CARBON_UNIT,
    priced: false,
  };
}

/** `results[i]` is `groups[i]`'s estimate. The lines, grouped by provider. */
export function climatiqLines(
  groups: readonly ClimatiqGroup[],
  results: readonly ClimatiqResult[],
  month: string,
): Map<string, CostLine[]> {
  const grains = new Map<string, Grain>();
  for (const [i, g] of groups.entries()) {
    const r = results[i];
    if (r !== undefined) addGrains(grains, g, r);
  }
  const byProvider = new Map<string, CostLine[]>();
  const sorted = [...grains.values()].sort((a, b) => codeUnitCompare(a.day, b.day));
  for (const g of sorted) {
    const list = byProvider.get(g.provider) ?? [];
    list.push(grainLine(g, month));
    byProvider.set(g.provider, list);
  }
  return byProvider;
}
