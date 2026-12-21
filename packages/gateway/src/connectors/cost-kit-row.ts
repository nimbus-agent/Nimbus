/**
 * The cost row the cost connectors return (@nimbus-dev/connectors 0.27, `shared/cost-kit.ts`), read
 * back after it crossed a process boundary: nothing in it is trusted.
 *
 * `{ date: "YYYY-MM-DD", amount: number, currency: string | null, groups: [{ name, value }] , … }`.
 * A `null` group value means "the row does not carry this tag"; only a `tag:<key>` group may have
 * one.
 */
import { startOfUtcDay } from "../finops/cost-item-contract.ts";
import { asRecord } from "./unknown-record.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TAG_PREFIX = "tag:";

export interface CostKitGroup {
  readonly name: string;
  readonly value: string | null;
}

export interface CostKitRow {
  readonly dayMs: number;
  readonly amount: number;
  readonly currency: string | null;
  readonly groups: readonly CostKitGroup[];
}

/** A calendar-valid `YYYY-MM-DD` as its UTC midnight, or null (2026-02-30 is refused, not rolled). */
export function dayMsOf(value: unknown): number | null {
  if (typeof value !== "string" || !DAY.test(value)) {
    return null;
  }
  const ms = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    return null;
  }
  return startOfUtcDay(ms);
}

function groupOf(raw: unknown): CostKitGroup | null {
  const g = asRecord(raw);
  const name = g?.["name"];
  const value = g?.["value"];
  if (typeof name !== "string" || name === "") {
    return null;
  }
  if (typeof value === "string" && value !== "") {
    return { name, value };
  }
  // Only a tag can be absent from a row; any other dimension without a value is a malformed row.
  return value === null && name.startsWith(TAG_PREFIX) ? { name, value: null } : null;
}

/** The row, or null when its day, amount or any group cannot be read. */
export function readCostKitRow(raw: unknown): CostKitRow | null {
  const row = asRecord(raw);
  if (row === undefined) {
    return null;
  }
  const dayMs = dayMsOf(row["date"]);
  const amount = row["amount"];
  const rawGroups = row["groups"];
  if (
    dayMs === null ||
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    !Array.isArray(rawGroups)
  ) {
    return null;
  }
  const groups: CostKitGroup[] = [];
  for (const raw of rawGroups) {
    const g = groupOf(raw);
    if (g === null) {
      return null;
    }
    groups.push(g);
  }
  const currency = row["currency"];
  return {
    dayMs,
    amount,
    currency: typeof currency === "string" && /^[A-Za-z]{3}$/.test(currency) ? currency : null,
    groups,
  };
}
