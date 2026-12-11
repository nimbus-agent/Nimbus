// Phase 8 S5a-4: CloudHealth's daily cost report (`/olap_reports/cost/history`, dimensions time, AWS-Account and
// AWS-Service-Category, measure cost) as cost lines, and how each month is written. Pure (D48).
//
// Fail closed: any shape the API documentation does not describe is a gap, never a guessed number. CloudHealth
// leads a dimension with a `{ name: "total" }` member whose cells sum the others; those members and their cells
// are skipped, never stored. One API key is one organisation, so every line's `billingAccountId` is the scope
// `cloudhealth` and the cloud account is `subAccountId`: one write per month replaces every account. Stated
// bounds: AWS only, USD only (the report carries no currency), not yet verified against a live account.

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { CostLine } from "./cost-line.ts";

export const CLOUDHEALTH_SOURCE = "cloudhealth";
export const CLOUDHEALTH_ACCOUNT = "cloudhealth";
const PROVIDER = "aws";
const DIMENSIONS = ["time", "AWS-Account", "AWS-Service-Category"] as const;
const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_FULL_MONTHS = 24;
const TOTAL_NAME = "total";

export type CloudhealthParse =
  | {
      readonly ok: true;
      /** The days the report holds DATA for (a day whose every cell is null is not yet reported). */
      readonly days: readonly string[];
      readonly lines: readonly CostLine[];
    }
  | { readonly ok: false; readonly reason: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

class Refused extends Error {}

/** `[ { name: [members] } ]` → the members of each one-key dimension, checked against the expected names. */
function dimensionMembers(v: unknown): unknown[][] {
  if (!Array.isArray(v)) throw new Refused("CloudHealth's report has no dimensions");
  const names = v.map((d) =>
    isRecord(d) && Object.keys(d).length === 1 ? Object.keys(d)[0] : "?",
  );
  if (names.length !== DIMENSIONS.length || names.some((n, i) => n !== DIMENSIONS[i])) {
    throw new Refused(
      `CloudHealth's report has unexpected dimensions: ${names.join(", ").slice(0, 120)}`,
    );
  }
  return v.map((d, i) => {
    const members = (d as Record<string, unknown>)[DIMENSIONS[i] as string];
    if (!Array.isArray(members)) throw new Refused("CloudHealth's report has no dimension members");
    return members;
  });
}

/** Each member's label, or `null` for the Total member (skipped with its cells). */
function labels(members: unknown[], what: string): Array<string | null> {
  return members.map((m) => {
    if (isRecord(m) && m["name"] === TOTAL_NAME) return null;
    const label = isRecord(m) ? m["label"] : undefined;
    if (typeof label !== "string" || label.trim() === "") {
      throw new Refused(`CloudHealth's report has a ${what} without a label`);
    }
    return label.trim();
  });
}

/** A leaf: `[number|null]` (the one `cost` measure), a bare number, or `null`. `null` is no data. */
function leafCost(v: unknown): number | null {
  const x = Array.isArray(v) && v.length === 1 ? v[0] : v;
  if (x === null) return null;
  if (typeof x === "number" && Number.isFinite(x)) return x;
  throw new Refused("CloudHealth's report has a cost that is not a number");
}

/** `v` as an array of `n` entries, or `null` (a collapsed all-null array). */
function row(v: unknown, n: number): unknown[] | null {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length !== n) {
    throw new Refused("CloudHealth's report data does not match its dimensions");
  }
  return v;
}

function line(day: string, account: string, service: string, cost: number): CostLine {
  const month = day.slice(0, 7);
  return {
    source: CLOUDHEALTH_SOURCE,
    provider: PROVIDER,
    billingAccountId: CLOUDHEALTH_ACCOUNT,
    billingPeriod: month,
    chargeDay: day,
    subAccountId: account,
    subAccountName: null,
    serviceName: service,
    serviceCategory: null,
    regionId: null,
    resourceId: null,
    resourceName: null,
    skuId: null,
    chargeCategory: cost < 0 ? "credit" : "usage",
    billedCost: cost,
    effectiveCost: null,
    currency: "USD",
    tags: {},
    repo: null,
    workflow: null,
    model: null,
    importId: `${CLOUDHEALTH_SOURCE}:${CLOUDHEALTH_ACCOUNT}:${month}`,
  };
}

type Cell = { day: string; account: string; service: string; cost: number };

/** Every non-null cell of the data cube, skipping the Total members (a `null` label) and their cells. */
function* cells(
  data: unknown[],
  days: ReadonlyArray<string | null>,
  accounts: ReadonlyArray<string | null>,
  services: ReadonlyArray<string | null>,
): Generator<Cell> {
  for (const [t, dayRow] of data.entries()) {
    const day = days[t];
    for (const [a, accountRow] of (row(dayRow, accounts.length) ?? []).entries()) {
      for (const [s, leaf] of (row(accountRow, services.length) ?? []).entries()) {
        const cost = leafCost(leaf);
        const account = accounts[a];
        const service = services[s];
        if (cost === null || day == null || account == null || service == null) continue;
        yield { day, account, service, cost };
      }
    }
  }
}

function checkedDays(timeM: unknown[]): Array<string | null> {
  const days = labels(timeM, "day");
  if (!days.some((d) => d !== null)) throw new Refused("CloudHealth's report has no days");
  const bad = days.find((d) => d !== null && !DAY_RE.test(d));
  if (bad != null) throw new Refused(`CloudHealth daily labels are not dates: ${bad.slice(0, 40)}`);
  return days;
}

function parse(body: unknown): { days: string[]; lines: CostLine[] } {
  if (!isRecord(body)) throw new Refused("CloudHealth's report is not an object");
  const [timeM, accountM, serviceM] = dimensionMembers(body["dimensions"]) as [
    unknown[],
    unknown[],
    unknown[],
  ];
  const days = checkedDays(timeM);
  const accounts = labels(accountM, "account");
  const services = labels(serviceM, "service");
  const data = row(body["data"], days.length);
  if (data === null) throw new Refused("CloudHealth's report has no data");
  // Lines sharing a grain (one label twice) are summed, never stored twice. A day reported only at zero keeps one
  // zero line, so a later run that no longer covers it still finds it stored (and covered).
  const sums = new Map<string, Cell>();
  const zeroOnly = new Map<string, Cell>();
  for (const c of cells(data, days, accounts, services)) {
    if (c.cost === 0) {
      if (!zeroOnly.has(c.day)) zeroOnly.set(c.day, c);
      continue;
    }
    const key = JSON.stringify([c.day, c.account, c.service]);
    sums.set(key, { ...c, cost: (sums.get(key)?.cost ?? 0) + c.cost });
  }
  const withCost = new Set([...sums.values()].map((c) => c.day));
  const reported = new Set([...withCost, ...zeroOnly.keys()]);
  if (reported.size === 0) throw new Refused("CloudHealth's report holds no data yet");
  const zeros = [...zeroOnly.values()].filter((c) => !withCost.has(c.day));
  return {
    days: [...reported].sort(codeUnitCompare),
    lines: [...sums.values(), ...zeros].map((x) => line(x.day, x.account, x.service, x.cost)),
  };
}

export function parseCloudhealthReport(body: unknown): CloudhealthParse {
  try {
    return { ok: true, ...parse(body) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    throw e;
  }
}

function lastDayOf(month: string): number {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const dayOf = (month: string, d: number): string => `${month}-${String(d).padStart(2, "0")}`;

/** The first day of `1..lastNeeded` the report did not cover, as a gap sentence; `null` when all are covered. */
function coverageGap(month: string, have: ReadonlySet<string>, lastNeeded: number): string | null {
  const present = [...have].sort(codeUnitCompare);
  const first = present[0] as string;
  const last = present.at(-1) as string;
  for (let d = 1; d <= lastNeeded; d++) {
    const day = dayOf(month, d);
    if (have.has(day)) continue;
    if (day < first) {
      return `CloudHealth's daily window starts on ${first}, so ${month} could not be read in full`;
    }
    if (day > last) return `CloudHealth's daily report ends on ${last}, before ${month} closed`;
    return `CloudHealth's daily report skips ${day}, so ${month} could not be read in full`;
  }
  return null;
}

export interface CloudhealthPlan {
  readonly writes: ReadonlyArray<{ readonly month: string; readonly lines: readonly CostLine[] }>;
  readonly gaps: readonly string[];
  /** The past months known to have been read in full after these writes, the last 24. */
  readonly fullMonths: readonly string[];
}

/**
 * How to write each month the report touches. A write replaces the whole month, so each write is the report's
 * lines for the days it holds data for plus the STORED lines of every other day: a short window, or days not yet
 * reported, never clears what an earlier read stored. A past month is recorded as full only when every calendar
 * day has data. A month with days no read has ever covered gets a named gap, unless it was once read in full.
 * A day after today writes nothing at all.
 */
export function planCloudhealthMonths(args: {
  readonly days: readonly string[];
  readonly lines: readonly CostLine[];
  readonly today: string;
  readonly fullMonths: readonly string[];
  /** The lines this source already stores for a month. */
  readonly storedFor: (month: string) => readonly CostLine[];
}): CloudhealthPlan {
  const { days, lines, today } = args;
  const future = days.find((d) => d > today);
  if (future !== undefined) {
    return {
      writes: [],
      gaps: [`CloudHealth reported a day after today (${future}); nothing was written`],
      fullMonths: [...args.fullMonths],
    };
  }
  const currentMonth = today.slice(0, 7);
  const byMonth = new Map<string, Set<string>>();
  for (const d of days) {
    const set = byMonth.get(d.slice(0, 7)) ?? new Set<string>();
    set.add(d);
    byMonth.set(d.slice(0, 7), set);
  }
  const writes: Array<{ month: string; lines: CostLine[] }> = [];
  const gaps: string[] = [];
  const full = new Set(args.fullMonths);
  for (const month of [...byMonth.keys()].sort(codeUnitCompare)) {
    const have = byMonth.get(month) as Set<string>;
    const past = month < currentMonth;
    const stored = args.storedFor(month);
    const kept = stored.filter((l) => !have.has(l.chargeDay));
    const storedDays = new Set(kept.map((l) => l.chargeDay));
    writes.push({
      month,
      lines: [...kept, ...lines.filter((l) => l.billingPeriod === month)],
    });
    const lastNeeded = past
      ? lastDayOf(month)
      : Number(([...have].sort(codeUnitCompare).at(-1) as string).slice(8));
    if (coverageGap(month, have, lastNeeded) === null) {
      if (past) full.add(month);
      continue;
    }
    // Days this read missed but an earlier read stored are covered by that read.
    const known = new Set([...have, ...storedDays]);
    const gap =
      coverageGap(month, known, lastNeeded) === null ? null : coverageGap(month, have, lastNeeded);
    if (gap !== null && !full.has(month)) gaps.push(gap);
  }
  return { writes, gaps, fullMonths: [...full].sort(codeUnitCompare).slice(-MAX_FULL_MONTHS) };
}
