// Phase 7 (the Cost Pack, slices 5, 6 and 8): what a cost sync could NOT read, per source, for the views' freshness.
//
// A cost sync (GitHub billing, OpenAI costs, Anthropic costs) keeps, per account it reads, a fixed-text gap when
// it could not read it, the day it last synced, and the months a run could not finish, in its own cursor, which
// the sync scheduler stores in `scheduler_state.cursor`. This module owns that cursor's codec (the syncables
// write it through `encodeCostSyncCursor`) so `finops/` can read the gaps without importing `connectors/`
// (static D48). Read only; a cursor that does not decode reads as no gap.
import type { Database } from "bun:sqlite";

import { loadSchedulerState } from "../sync/scheduler-store.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Each cost-sync service and its cursor prefix (the prefix is part of the stored cursor; never change one). */
export const COST_SYNC_CURSOR_PREFIXES = Object.freeze({
  github_billing: "nimbus-ghb1:",
  openai_billing: "nimbus-oai1:",
  anthropic_billing: "nimbus-ant1:",
  gitlab_billing: "nimbus-glb1:",
  bitbucket_billing: "nimbus-bbb1:",
  jenkins_billing: "nimbus-jkb1:",
  aws_billing: "nimbus-awb1:",
  azure_billing: "nimbus-azb1:",
  gcp_billing: "nimbus-gcb1:",
  bigquery_jobs: "nimbus-bqj1:",
  snowflake_usage: "nimbus-sfu1:",
  databricks_usage: "nimbus-dbu1:",
  cloudhealth: "nimbus-chl1:",
  flexera: "nimbus-flx1:",
  cloud_carbon_footprint: "nimbus-ccf1:",
  climatiq: "nimbus-cqt1:",
} as const);
export type CostSyncServiceId = keyof typeof COST_SYNC_CURSOR_PREFIXES;

/**
 * A cost sync's cursor, per account (a GitHub org; for OpenAI and Anthropic the one organization the key
 * belongs to): a fixed-text gap when it could not be read, its last sync day, and the months a run could not
 * finish (fetched again on every run until one succeeds).
 */
export type CostSyncCursor = {
  readonly gaps: Readonly<Record<string, string>>;
  readonly synced: Readonly<Record<string, string>>;
  readonly pending: Readonly<Record<string, readonly string[]>>;
  /** Slice 8: the fingerprint of the rates the stored lines were priced with (absent: none recorded). */
  readonly rates?: string;
  /** Slice 11b: the AWS payer account id once resolved, reused by later runs (absent: none recorded). */
  readonly payer?: string;
  /** Slice 11b: month -> the UTC day a billed read of it failed for good; it is retried only after a back-off. */
  readonly ceFailed?: Readonly<Record<string, string>>;
  /**
   * Slice 12b: `<account>|<YYYY-MM>` to the UTC day a cost query last came back EMPTY for a month that holds
   * stored lines (the stated gap is shown without asking again until the retry interval has passed).
   */
  readonly emptyScan?: Readonly<Record<string, string>>;
  /**
   * Slice 13: per account, the day a billed scan of a month last failed (`{ [month]: "YYYY-MM-DD" }`), so a month that
   * cannot finish is not scanned again every day. Absent: none.
   */
  readonly failedScan?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Phase 8 S5a-4 (CloudHealth): the months written in full, the last 24. Absent: none. */
  readonly fullMonths?: readonly string[];
  /**
   * Phase 8 S5a-4 (Flexera One): scope (the org id) -> month -> the providers whose lines are stored, so a provider
   * that disappears on restatement is cleared. Absent: none.
   */
  readonly providersByScope?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  /**
   * Phase 8 S5a-2 (Climatiq): month -> the SHA-256 of the input last sent for it (spend rows and config), and the
   * gap that input produced, so an unchanged input is never sent (and billed) again. The newest 24 months.
   */
  readonly inputHash?: Readonly<Record<string, { readonly hash: string; readonly gap?: string }>>;
};

const EMPTY: CostSyncCursor = { gaps: {}, synced: {}, pending: {} };

export function encodeCostSyncCursor(prefix: string, c: CostSyncCursor): string {
  return prefix + Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const stringMap = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(asRecord(v))) {
    if (typeof x === "string" && k !== "__proto__") out[k] = x;
  }
  return out;
};

const monthListMap = (v: unknown): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const [k, x] of Object.entries(asRecord(v))) {
    if (!Array.isArray(x) || k === "__proto__") continue;
    const months = (x as unknown[]).filter(
      (m): m is string => typeof m === "string" && MONTH_RE.test(m),
    );
    if (months.length > 0) out[k] = months;
  }
  return out;
};

const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const failedScanMap = (v: unknown): Record<string, Record<string, string>> => {
  const out: Record<string, Record<string, string>> = {};
  for (const [account, months] of Object.entries(asRecord(v))) {
    if (account === "__proto__") continue;
    const kept: Record<string, string> = {};
    for (const [m, day] of Object.entries(asRecord(months))) {
      if (MONTH_RE.test(m) && typeof day === "string" && DAY_RE.test(day)) kept[m] = day;
    }
    if (Object.keys(kept).length > 0) out[account] = kept;
  }
  return out;
};

const MAX_FULL_MONTHS = 24;
const MAX_PROVIDERS = 16;

/** Valid months, oldest dropped past 24; anything else dropped. */
const fullMonthList = (v: unknown): string[] =>
  Array.isArray(v)
    ? (v as unknown[])
        .filter((m): m is string => typeof m === "string" && MONTH_RE.test(m))
        .slice(-MAX_FULL_MONTHS)
    : [];

const providersByScopeMap = (v: unknown): Record<string, Record<string, string[]>> => {
  const out: Record<string, Record<string, string[]>> = {};
  for (const [scope, months] of Object.entries(asRecord(v))) {
    if (scope === "__proto__") continue;
    const kept: Record<string, string[]> = {};
    for (const [m, list] of Object.entries(asRecord(months))) {
      if (!MONTH_RE.test(m) || !Array.isArray(list)) continue;
      const providers = (list as unknown[])
        .filter((x): x is string => typeof x === "string" && x !== "")
        .slice(0, MAX_PROVIDERS);
      if (providers.length > 0) kept[m] = providers;
    }
    if (Object.keys(kept).length > 0) out[scope] = kept;
  }
  return out;
};

const HASH_RE = /^[0-9a-f]{64}$/;

/** Valid months with a 64-hex hash (and a string gap, if any); the newest 24 kept. */
const inputHashMap = (v: unknown): Record<string, { hash: string; gap?: string }> => {
  const kept: [string, { hash: string; gap?: string }][] = [];
  for (const [m, x] of Object.entries(asRecord(v))) {
    const r = asRecord(x);
    const hash = r["hash"];
    const gap = r["gap"];
    if (!MONTH_RE.test(m) || typeof hash !== "string" || !HASH_RE.test(hash)) continue;
    if (gap !== undefined && typeof gap !== "string") continue;
    kept.push([m, gap === undefined ? { hash } : { hash, gap }]);
  }
  kept.sort(([a], [b]) => codeUnitCompare(a, b));
  return Object.fromEntries(kept.slice(-MAX_FULL_MONTHS));
};

export function decodeCostSyncCursor(prefix: string, raw: string | null): CostSyncCursor {
  if (!raw?.startsWith(prefix)) return EMPTY;
  try {
    const rec = asRecord(
      JSON.parse(Buffer.from(raw.slice(prefix.length), "base64url").toString("utf8")),
    );
    return {
      gaps: stringMap(rec["gaps"]),
      synced: stringMap(rec["synced"]),
      pending: monthListMap(rec["pending"]),
      ...(typeof rec["rates"] === "string" ? { rates: rec["rates"] } : {}),
      ...(Object.keys(stringMap(rec["emptyScan"])).length > 0
        ? { emptyScan: stringMap(rec["emptyScan"]) }
        : {}),
      ...(typeof rec["payer"] === "string" && /^\d{12}$/.test(rec["payer"])
        ? { payer: rec["payer"] }
        : {}),
      ...(Object.keys(stringMap(rec["ceFailed"])).length > 0
        ? { ceFailed: stringMap(rec["ceFailed"]) }
        : {}),
      ...(Object.keys(asRecord(rec["failedScan"])).length > 0
        ? { failedScan: failedScanMap(rec["failedScan"]) }
        : {}),
      ...(fullMonthList(rec["fullMonths"]).length > 0
        ? { fullMonths: fullMonthList(rec["fullMonths"]) }
        : {}),
      ...(Object.keys(providersByScopeMap(rec["providersByScope"])).length > 0
        ? { providersByScope: providersByScopeMap(rec["providersByScope"]) }
        : {}),
      ...(Object.keys(inputHashMap(rec["inputHash"])).length > 0
        ? { inputHash: inputHashMap(rec["inputHash"]) }
        : {}),
    };
  } catch {
    return EMPTY;
  }
}

/** Slice 5 names, kept so the GitHub billing sync and its tests read as before. */
export type GithubBillingCursor = CostSyncCursor;
export const encodeGithubBillingCursor = (c: CostSyncCursor): string =>
  encodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.github_billing, c);
export const decodeGithubBillingCursor = (raw: string | null): CostSyncCursor =>
  decodeCostSyncCursor(COST_SYNC_CURSOR_PREFIXES.github_billing, raw);

/** Per cost source, the gaps its sync recorded (sorted), or an empty map. */
export function readCostSourceGaps(db: Database): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const [source, prefix] of Object.entries(COST_SYNC_CURSOR_PREFIXES)) {
    const row = loadSchedulerState(db, source);
    const gaps = Object.values(decodeCostSyncCursor(prefix, row?.cursor ?? null).gaps);
    if (gaps.length > 0) out.set(source, [...gaps].sort(codeUnitCompare));
  }
  return out;
}
