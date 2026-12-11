// Phase 8 S2d: one Split environment's definition reduced to what the stale rule needs. Split evaluates
// `killed`, then prerequisites, per-treatment whitelists, traffic allocation, targeting rules and last
// the default rule; a split serves ONE treatment to everyone only when nothing before the default rule
// applies and the default rule is a single 100% bucket. Whatever this cannot read is `null` (unknown),
// never a state: P8-3, unknown is not old.

import { asRecord } from "./unknown-record.ts";

export type SplitEnvState = {
  readonly killed: boolean;
  /** The one treatment everyone gets, or null when targeting or a split rollout applies. */
  readonly single: string | null;
};

/** `"<name> (<id>)"`: readable, and two environments with one name never share a key. */
export function envKey(name: string, id: string): string {
  return `${name} (${id})`;
}

const BAD = Symbol("unreadable");

/** An optional Split list: absent or null is empty (Split serializes empty lists as null). */
function list(v: unknown): readonly unknown[] | typeof BAD {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : BAD;
}

/** The fields a treatment row may carry; another one could be targeting this reducer does not read. */
const TREATMENT_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "configurations",
  "description",
  "keys",
  "segments",
]);
/** Definition fields read above; a different field whose name suggests targeting makes the state unknown. */
const HANDLED_FIELDS: ReadonlySet<string> = new Set([
  "prerequisites",
  "rules",
  "defaultRule",
  "trafficAllocation",
]);
const TARGETING_NAME = /segment|prerequisite|whitelist|target|rule|allocation/i;

/** Whether some treatment is whitelisted to keys or segments; BAD when one cannot be read. */
function whitelisted(treatments: readonly unknown[]): boolean | typeof BAD {
  let found = false;
  for (const t of treatments) {
    const row = asRecord(t);
    if (row === undefined) return BAD;
    if (Object.keys(row).some((k) => !TREATMENT_FIELDS.has(k))) return BAD;
    const keys = list(row["keys"]);
    const segments = list(row["segments"]);
    if (keys === BAD || segments === BAD) return BAD;
    if (keys.length > 0 || segments.length > 0) found = true;
  }
  return found;
}

/** The single treatment of a default rule, null for a split rule, BAD when it cannot be read. */
function defaultSingle(v: unknown): string | null | typeof BAD {
  if (!Array.isArray(v) || v.length === 0) return BAD;
  let total = 0;
  let full: string | null = null;
  for (const b of v) {
    const row = asRecord(b);
    const treatment = row?.["treatment"];
    const size = row?.["size"];
    if (typeof treatment !== "string" || treatment === "") return BAD;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return BAD;
    total += size;
    if (size === 100) full = treatment;
  }
  return total === 100 ? full : BAD;
}

export function splitEnvState(def: unknown): SplitEnvState | null {
  const row = asRecord(def);
  if (row === undefined) return null;
  const killed = row["killed"];
  if (typeof killed !== "boolean") return null;
  if (killed) return { killed: true, single: null };
  // Fail closed on targeting this reducer cannot see (Split's schema is not fully published).
  if (Object.keys(row).some((k) => TARGETING_NAME.test(k) && !HANDLED_FIELDS.has(k))) return null;
  // Every optional list is validated before any early answer, so a malformed later field is never masked.
  const prerequisites = list(row["prerequisites"]);
  const treatments = list(row["treatments"]);
  const rules = list(row["rules"]);
  if (prerequisites === BAD || treatments === BAD || rules === BAD) return null;
  const targeted = whitelisted(treatments);
  if (targeted === BAD) return null;
  const allocation = row["trafficAllocation"] ?? 100;
  if (typeof allocation !== "number" || !Number.isFinite(allocation)) return null;
  if (allocation < 0 || allocation > 100) return null;
  const single = defaultSingle(row["defaultRule"]);
  if (single === BAD) return null;
  if (targeted || prerequisites.length > 0 || rules.length > 0 || allocation !== 100) {
    return { killed: false, single: null };
  }
  return { killed: false, single };
}
