// Phase 8 S4a: which pipeline or user ran a warehouse's queries, from the quantity-only attribution lines
// (`bigquery-jobs-lines.ts`). An ESTIMATE beside the bill: on-demand TiB priced at `[cost.bigquery] price_per_tib`
// for this view only, never added to a cost total (the bill is on the billing source's lines). Reservation slot
// time is shared by tier and never priced. Unattributed use is a named bucket, never dropped.
//
// Confined by static rule D48 (no network, no connector, no model). Pure.

import { wholePercent } from "../string/whole-percent.ts";
import type { AttributionKind } from "./bigquery-jobs-lines.ts";
import type { CostLine } from "./cost-line.ts";
import { tagOf } from "./cost-line.ts";

export const ATTRIBUTION_TOP_KEYS = 10;
const UNATTRIBUTED_LABEL = "(no user)";

export type AttributionShares = {
  /** dbt model, Airflow task or dbt run. */
  readonly pipeline: number;
  /** Only the user who ran it is known. */
  readonly userOnly: number;
  readonly unattributed: number;
};

export type AttributionKey = {
  readonly key: string;
  readonly kind: AttributionKind;
  readonly pricing: "on_demand" | "reservation";
  readonly tib: number;
  readonly usd: number;
  readonly slotHours: number;
};

export type WarehouseAttribution = {
  readonly pricePerTib: number;
  readonly onDemand: {
    readonly tib: number;
    readonly usd: number;
    readonly shares: AttributionShares | null;
  };
  readonly reservation: { readonly slotHours: number; readonly shares: AttributionShares | null };
  /** The largest keys by TiB, then slot-hours; at most `ATTRIBUTION_TOP_KEYS`. */
  readonly top: readonly AttributionKey[];
};

const round2 = (n: number): number => Math.round(n * 100) / 100;

function tierOf(kind: string): keyof AttributionShares {
  if (kind === "dbt" || kind === "airflow" || kind === "dbt_run") return "pipeline";
  return kind === "user" ? "userOnly" : "unattributed";
}

/** Whole-percent shares by largest remainder, so the three always sum to exactly 100%. */
export function sharesOf(
  byTier: Record<keyof AttributionShares, number>,
  total: number,
): AttributionShares | null {
  if (total <= 0) return null;
  const tiers = ["pipeline", "userOnly", "unattributed"] as const;
  const exact = tiers.map((t) => (byTier[t] / total) * 100);
  const whole = exact.map((x) => Math.floor(x));
  let left = 100 - whole.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, rem: x - Math.floor(x) }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const o of order) {
    if (left <= 0) break;
    whole[o.i] = (whole[o.i] as number) + 1;
    left -= 1;
  }
  return {
    pipeline: (whole[0] as number) / 100,
    userOnly: (whole[1] as number) / 100,
    unattributed: (whole[2] as number) / 100,
  };
}

export function warehouseAttribution(
  lines: readonly CostLine[],
  pricePerTib: number,
): WarehouseAttribution {
  const keys = new Map<
    string,
    { key: string; kind: AttributionKind; pricing: "on_demand" | "reservation"; q: number }
  >();
  const tib = { pipeline: 0, userOnly: 0, unattributed: 0 };
  const slots = { pipeline: 0, userOnly: 0, unattributed: 0 };
  for (const l of lines) {
    const kind = (tagOf(l.tags, "attribution_kind") ?? "none") as AttributionKind;
    const pricing = tagOf(l.tags, "pricing") === "reservation" ? "reservation" : "on_demand";
    const raw = tagOf(l.tags, "attribution") ?? "";
    const key = raw === "" ? UNATTRIBUTED_LABEL : raw;
    const q = l.consumedQuantity ?? 0;
    (pricing === "on_demand" ? tib : slots)[tierOf(kind)] += q;
    const id = JSON.stringify([key, pricing]);
    const k = keys.get(id) ?? { key, kind, pricing, q: 0 };
    k.q += q;
    keys.set(id, k);
  }
  const tibTotal = tib.pipeline + tib.userOnly + tib.unattributed;
  const slotTotal = slots.pipeline + slots.userOnly + slots.unattributed;
  const ordered = [...keys.values()].sort(
    (x, y) =>
      (y.pricing === "on_demand" ? y.q : 0) - (x.pricing === "on_demand" ? x.q : 0) ||
      (y.pricing === "reservation" ? y.q : 0) - (x.pricing === "reservation" ? x.q : 0) ||
      (x.key < y.key ? -1 : Number(x.key > y.key)),
  );
  // Ordered by the real amounts (on-demand bytes first, then slot time), never by a rounded value.
  const top = ordered.slice(0, ATTRIBUTION_TOP_KEYS).map((k) => ({
    key: k.key,
    kind: k.kind,
    pricing: k.pricing,
    tib: k.pricing === "on_demand" ? Math.round(k.q * 1e6) / 1e6 : 0,
    usd: k.pricing === "on_demand" ? round2(k.q * pricePerTib) : 0,
    slotHours: k.pricing === "reservation" ? round2(k.q) : 0,
  }));
  return {
    pricePerTib,
    onDemand: {
      tib: Math.round(tibTotal * 1e6) / 1e6,
      usd: round2(tibTotal * pricePerTib),
      shares: sharesOf(tib, tibTotal),
    },
    reservation: { slotHours: round2(slotTotal), shares: sharesOf(slots, slotTotal) },
    top,
  };
}

/** Under 1 TiB in whole GiB (a small team's keys would all read "0 TiB"), else TiB to two places. */
const size = (tib: number): string =>
  tib < 1 ? `${String(Math.round(tib * 1024))} GiB` : `${String(Math.round(tib * 100) / 100)} TiB`;
const sharesText = (s: AttributionShares): string =>
  `${wholePercent(s.pipeline)} to dbt or Airflow, ${wholePercent(s.userOnly)} only to a user, ${wholePercent(s.unattributed)} unattributed`;

/** The lines `cost why` prints for one warehouse attribution (the CLI renders them verbatim). */
export function attributionText(a: WarehouseAttribution, projects: readonly string[]): string[] {
  const head = `BigQuery queries in ${projects.join(", ")} (estimated at $${String(a.pricePerTib)}/TiB on demand, not added to the totals):`;
  const out = [head];
  out.push(
    a.onDemand.shares === null
      ? "  no on-demand bytes billed"
      : `  ${size(a.onDemand.tib)}, about $${a.onDemand.usd.toFixed(2)}: ${sharesText(a.onDemand.shares)}`,
  );
  if (a.reservation.shares !== null) {
    out.push(
      `  reservation slot time ${String(a.reservation.slotHours)} h: ${sharesText(a.reservation.shares)}`,
    );
  }
  for (const t of a.top) {
    out.push(
      t.pricing === "on_demand"
        ? `  ${t.key}: ${size(t.tib)}, about $${t.usd.toFixed(2)}`
        : `  ${t.key}: ${String(t.slotHours)} slot-hours (reservation)`,
    );
  }
  return out;
}
