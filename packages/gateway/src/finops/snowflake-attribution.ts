// Phase 8 S4b: which dbt model, Airflow task, query tag or user used a Snowflake account's credits, from the
// quantity-only usage lines (`snowflake-usage-lines.ts`), with each warehouse's idle credits as a named key. Credits
// are priced only when `[cost.snowflake] credit_price_usd` is set, as an ESTIMATE beside the bill, never added to a
// cost total. The share arithmetic is S4a's (`sharesOf`), so both warehouses' blocks always sum to exactly 100%.
//
// Confined by static rule D48 (no network, no connector, no model). Pure.

import { wholePercent } from "../string/whole-percent.ts";
import type { CostLine } from "./cost-line.ts";
import { tagOf } from "./cost-line.ts";
import { ATTRIBUTION_TOP_KEYS, type AttributionShares, sharesOf } from "./warehouse-attribution.ts";

export type SnowflakeAttributionKey = {
  /** The key as the CLI prints it: the attribution, `(no user)` or `(warehouse idle: <warehouse>)`. */
  readonly label: string;
  readonly credits: number;
  readonly usd: number | null;
};

export type SnowflakeAttribution = {
  readonly creditPriceUsd: number | null;
  readonly credits: number;
  readonly usd: number | null;
  readonly shares: AttributionShares | null;
  /** The largest keys by credits; at most `ATTRIBUTION_TOP_KEYS`. */
  readonly top: readonly SnowflakeAttributionKey[];
};

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

function tierOf(kind: string): keyof AttributionShares {
  if (kind === "dbt" || kind === "airflow" || kind === "tag") return "pipeline";
  return kind === "user" ? "userOnly" : "unattributed";
}

function labelOf(l: CostLine, kind: string): string {
  if (kind === "idle") return `(warehouse idle: ${l.subAccountId ?? ""})`;
  const raw = tagOf(l.tags, "attribution") ?? "";
  return raw === "" ? "(no user)" : raw;
}

export function snowflakeAttribution(
  lines: readonly CostLine[],
  creditPriceUsd: number | null,
): SnowflakeAttribution {
  const byTier = { pipeline: 0, userOnly: 0, unattributed: 0 };
  const keys = new Map<string, number>();
  for (const l of lines) {
    const kind = tagOf(l.tags, "attribution_kind") ?? "none";
    const q = l.consumedQuantity ?? 0;
    byTier[tierOf(kind)] += q;
    const label = labelOf(l, kind);
    keys.set(label, (keys.get(label) ?? 0) + q);
  }
  const total = byTier.pipeline + byTier.userOnly + byTier.unattributed;
  const money = (c: number): number | null =>
    creditPriceUsd === null ? null : round2(c * creditPriceUsd);
  // Ordered by the real amounts, never by a rounded value; ties by label in code-unit order.
  const top = [...keys.entries()]
    .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : Number(x[0] > y[0])))
    .slice(0, ATTRIBUTION_TOP_KEYS)
    .map(([label, c]) => ({ label, credits: round4(c), usd: money(c) }));
  return {
    creditPriceUsd,
    credits: round4(total),
    usd: money(total),
    shares: sharesOf(byTier, total),
    top,
  };
}

function creditsText(c: number, usd: number | null): string {
  const about = usd === null ? "" : `, about $${usd.toFixed(2)}`;
  return `${String(c)} credits${about}`;
}

/** The lines `cost why` prints for one Snowflake account (the CLI renders them verbatim). */
export function snowflakeAttributionText(
  a: SnowflakeAttribution,
  account: string,
  warehouses: readonly string[],
): string[] {
  const where =
    warehouses.length === 0
      ? `account ${account}`
      : `account ${account}, warehouses ${warehouses.join(", ")}`;
  const priced =
    a.creditPriceUsd === null
      ? "credits only; set [cost.snowflake] credit_price_usd to estimate money"
      : `estimated at $${String(a.creditPriceUsd)}/credit, not added to the totals`;
  const out = [`Snowflake credits in ${where} (${priced}):`];
  if (a.shares === null) {
    out.push("  no credits used");
    return out;
  }
  out.push(
    `  ${creditsText(a.credits, a.usd)}: ${wholePercent(a.shares.pipeline)} to dbt, Airflow or a query tag, ${wholePercent(a.shares.userOnly)} only to a user, ${wholePercent(a.shares.unattributed)} unattributed or warehouse idle`,
  );
  for (const t of a.top) out.push(`  ${t.label}: ${creditsText(t.credits, t.usd)}`);
  return out;
}
