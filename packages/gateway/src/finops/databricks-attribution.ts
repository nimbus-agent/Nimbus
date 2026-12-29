// Phase 8 S4c: which dbt model, Airflow task, job, notebook or user used a Databricks account's DBUs, from the
// quantity-only usage lines (`databricks-usage-lines.ts`). The estimate is the list price carried on priced lines
// only, never added to a cost total; DBUs with no list price are counted and named, never priced at $0, and a key
// that mixes both says what its estimate covers. The share arithmetic is S4a's (`sharesOf`).
//
// Confined by static rule D48 (no network, no connector, no model). Pure.

import { wholePercent } from "../string/whole-percent.ts";
import type { CostLine } from "./cost-line.ts";
import { tagOf } from "./cost-line.ts";
import { ATTRIBUTION_TOP_KEYS, type AttributionShares, sharesOf } from "./warehouse-attribution.ts";

export type DatabricksAttributionKey = {
  readonly label: string;
  readonly dbus: number;
  /** The priced part of this key's DBUs, and its estimate; null when none of them is priced. */
  readonly pricedDbus: number;
  readonly usd: number | null;
};

export type DatabricksAttribution = {
  readonly dbus: number;
  readonly unpricedDbus: number;
  /** The list-price estimate of the priced DBUs; null when nothing is priced. */
  readonly usd: number | null;
  readonly shares: AttributionShares | null;
  readonly top: readonly DatabricksAttributionKey[];
};

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

function tierOf(kind: string): keyof AttributionShares {
  if (kind === "dbt" || kind === "airflow" || kind === "job" || kind === "notebook") {
    return "pipeline";
  }
  return kind === "user" ? "userOnly" : "unattributed";
}

type Acc = { dbus: number; pricedDbus: number; usd: number; priced: boolean };

export function databricksAttribution(lines: readonly CostLine[]): DatabricksAttribution {
  const byTier = { pipeline: 0, userOnly: 0, unattributed: 0 };
  const keys = new Map<string, Acc>();
  const all: Acc = { dbus: 0, pricedDbus: 0, usd: 0, priced: false };
  for (const l of lines) {
    const kind = tagOf(l.tags, "attribution_kind") ?? "none";
    const q = l.consumedQuantity ?? 0;
    byTier[tierOf(kind)] += q;
    const raw = tagOf(l.tags, "attribution") ?? "";
    const label = raw === "" ? "(no user)" : raw;
    const k = keys.get(label) ?? { dbus: 0, pricedDbus: 0, usd: 0, priced: false };
    const listUsd = tagOf(l.tags, "list_usd");
    for (const acc of [k, all]) {
      acc.dbus += q;
      if (listUsd !== undefined) {
        acc.pricedDbus += q;
        acc.usd += Number(listUsd);
        acc.priced = true;
      }
    }
    keys.set(label, k);
  }
  const total = byTier.pipeline + byTier.userOnly + byTier.unattributed;
  const top = [...keys.entries()]
    .sort((x, y) => y[1].dbus - x[1].dbus || (x[0] < y[0] ? -1 : Number(x[0] > y[0])))
    .slice(0, ATTRIBUTION_TOP_KEYS)
    .map(([label, k]) => ({
      label,
      dbus: round4(k.dbus),
      pricedDbus: round4(k.pricedDbus),
      usd: k.priced ? round2(k.usd) : null,
    }));
  return {
    dbus: round4(total),
    unpricedDbus: round4(all.dbus - all.pricedDbus),
    usd: all.priced ? round2(all.usd) : null,
    shares: sharesOf(byTier, total),
    top,
  };
}

function keyText(k: DatabricksAttributionKey): string {
  const head = `  ${k.label}: ${String(k.dbus)} DBUs`;
  if (k.usd === null) return head;
  const money = `about $${k.usd.toFixed(2)}`;
  return k.pricedDbus < k.dbus
    ? `${head}, ${money} for ${String(k.pricedDbus)} of them`
    : `${head}, ${money}`;
}

/** The lines `cost why` prints for one Databricks workspace host (the CLI renders them verbatim). */
export function databricksAttributionText(
  a: DatabricksAttribution,
  host: string,
  workspaces: readonly string[],
): string[] {
  const named = workspaces.filter((w) => w !== "");
  const where = named.length === 0 ? host : `${host}, workspaces ${named.join(", ")}`;
  const priced =
    a.usd === null
      ? "no list price found; DBUs only"
      : "estimated at list price, not added to the totals";
  const out = [`Databricks DBUs in ${where} (${priced}):`];
  if (a.shares === null) {
    out.push("  no DBUs used");
    return out;
  }
  const money = a.usd === null ? "" : `, about $${a.usd.toFixed(2)}`;
  out.push(
    `  ${String(a.dbus)} DBUs${money}: ${wholePercent(a.shares.pipeline)} to dbt, Airflow, a job or a notebook, ${wholePercent(a.shares.userOnly)} only to a user, ${wholePercent(a.shares.unattributed)} to a SQL warehouse or unattributed`,
  );
  if (a.usd !== null && a.unpricedDbus > 0) {
    out.push(`  ${String(a.unpricedDbus)} DBUs had no list price and are not in the estimate`);
  }
  for (const k of a.top) out.push(keyText(k));
  return out;
}
