// Phase 8 S5a-4b: one month of Flexera One's `costs/aggregated` rows (dimensions vendor, vendor_account,
// vendor_account_name, service; the non-amortized and amortized unblended metrics; daily) as cost lines, grouped by
// canonical provider. Pure (D48). Fail closed: one row that does not match the documented shape leaves the whole
// month unmapped, and a row set at the request's limit is treated as cut short.

import type { CostLine } from "./cost-line.ts";
import { canonicalProvider } from "./provider-alias.ts";

export const FLEXERA_SOURCE = "flexera";
/** The `limit` every cost request sends; a reply this long may be truncated. */
export const FLEXERA_ROW_LIMIT = 100_000;
export const FLEXERA_BILLED_METRIC = "cost_nonamortized_unblended_adj";
export const FLEXERA_EFFECTIVE_METRIC = "cost_amortized_unblended_adj";

const DAY_PREFIX = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?:$|T)/;

export type FlexeraMap =
  | { readonly ok: true; readonly byProvider: ReadonlyMap<string, readonly CostLine[]> }
  | { readonly ok: false; readonly reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A required non-blank string, trimmed, or `undefined`. */
function required(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/** An optional id: blank or missing is `null`; any other non-string is a bad row (`undefined`). */
function optional(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") return undefined;
  return v.trim() === "" ? null : v.trim();
}

const finite = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

interface Parsed {
  readonly provider: string;
  readonly day: string;
  readonly account: string | null;
  readonly accountName: string | null;
  readonly service: string;
  readonly billed: number;
  readonly effective: number;
}

function parseRow(r: unknown, month: string, today: string): Parsed | undefined {
  if (!isRecord(r) || !isRecord(r["dimensions"]) || !isRecord(r["metrics"])) return undefined;
  const ts = r["timestamp"];
  const m = typeof ts === "string" ? DAY_PREFIX.exec(ts) : null;
  const day = m?.[1];
  if (day === undefined || day.slice(0, 7) !== month || day > today) return undefined;
  const d = r["dimensions"];
  const vendor = required(d["vendor"]);
  const service = required(d["service"]);
  const provider = vendor === undefined ? null : canonicalProvider(vendor);
  const account = optional(d["vendor_account"]);
  const accountName = optional(d["vendor_account_name"]);
  const billed = finite(r["metrics"][FLEXERA_BILLED_METRIC]);
  const effective = finite(r["metrics"][FLEXERA_EFFECTIVE_METRIC]);
  if (provider === null || service === undefined || account === undefined) return undefined;
  if (accountName === undefined || billed === undefined || effective === undefined)
    return undefined;
  return { provider, day, account, accountName, service, billed, effective };
}

function line(p: Parsed, args: { month: string; currency: string; orgId: string }): CostLine {
  return {
    source: FLEXERA_SOURCE,
    provider: p.provider,
    billingAccountId: args.orgId,
    billingPeriod: args.month,
    chargeDay: p.day,
    subAccountId: p.account,
    subAccountName: p.accountName,
    serviceName: p.service,
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: p.billed < 0 ? "credit" : "usage",
    billedCost: p.billed,
    effectiveCost: p.effective,
    currency: args.currency,
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: `${FLEXERA_SOURCE}:${args.orgId}:${args.month}`,
  };
}

export function mapFlexeraRows(
  rows: unknown,
  args: {
    readonly month: string;
    readonly today: string;
    readonly currency: string;
    readonly orgId: string;
  },
): FlexeraMap {
  if (!Array.isArray(rows)) return { ok: false, reason: "Flexera's cost reply has no rows" };
  if (rows.length >= FLEXERA_ROW_LIMIT) {
    return {
      ok: false,
      reason: `Flexera returned ${String(FLEXERA_ROW_LIMIT)} rows for ${args.month}, the request's limit, so the month may be cut short; it was not updated`,
    };
  }
  // Rows sharing a grain (two vendor names for one provider, or one account twice) are summed, never stored twice.
  const merged = new Map<string, CostLine>();
  for (const r of rows) {
    const p = parseRow(r, args.month, args.today);
    if (p === undefined) {
      return {
        ok: false,
        reason: `a row of Flexera's ${args.month} costs could not be read; that month was not updated`,
      };
    }
    const key = JSON.stringify([p.provider, p.day, p.account, p.service]);
    const prior = merged.get(key);
    if (prior === undefined) {
      merged.set(key, line(p, args));
      continue;
    }
    const billed = prior.billedCost + p.billed;
    merged.set(key, {
      ...prior,
      billedCost: billed,
      effectiveCost: (prior.effectiveCost ?? 0) + p.effective,
      chargeCategory: billed < 0 ? "credit" : "usage",
      subAccountName: prior.subAccountName ?? p.accountName,
    });
  }
  const byProvider = new Map<string, CostLine[]>();
  for (const l of merged.values()) {
    const list = byProvider.get(l.provider) ?? [];
    list.push(l);
    byProvider.set(l.provider, list);
  }
  return { ok: true, byProvider };
}
