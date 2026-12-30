// What the `securityhub` connector remembers between runs, kept in its cursor: how each Region stands and down to which
// severity it was read whole. The reports read it too, so that a Region nobody could read, or not to its end, is never
// taken for one without findings. Pure.

import { carryRegions, isRegionName, nullOr, OLD_AFTER_MS } from "../_lib/aws-security-run.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";

const CURSOR_PREFIX = "nimbus-hub1:";

/** What is asked for, the worst first. Nothing milder is read. */
export const HUB_SEVERITIES = ["critical", "high", "medium"] as const;
export type HubSeverity = (typeof HUB_SEVERITIES)[number];

const STATES = [
  "read",
  "cut",
  "unreadable",
  "not_read_yet",
  "not_enabled",
  "not_allowed",
  "failed",
] as const;
export type HubRegionState = (typeof STATES)[number];

const READ_STATES: ReadonlySet<string> = new Set<HubRegionState>(["read", "cut", "unreadable"]);
/** Whether a Region in this state was read, if not whole. */
export const wasHubRead = (state: string): boolean => READ_STATES.has(state);

export type HubRegionMemory = {
  /** Null: the Region of the stored credentials. */
  readonly region: string | null;
  readonly state: HubRegionState;
  /** Of a cut Region: the last severity that was read to its end. */
  readonly lowestWhole: HubSeverity | null;
  /** How many findings were not what AWS documents. */
  readonly unreadable: number;
  readonly readMs: number | null;
  readonly attemptMs: number | null;
  /** What the Region is called, also when it is the profile's own. */
  readonly name: string | null;
};

export function unreadHubRegion(region: string | null): HubRegionMemory {
  return {
    region,
    state: "not_read_yet",
    lowestWhole: null,
    unreadable: 0,
    readMs: null,
    attemptMs: null,
    name: region,
  };
}

export function encodeHubRegions(memory: readonly HubRegionMemory[]): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { regions: memory });
}

const isSeverity = (v: unknown): v is HubSeverity =>
  (HUB_SEVERITIES as readonly unknown[]).includes(v);

function decodeRegion(raw: unknown, nowMs: number): HubRegionMemory | null {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const isTime = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= nowMs;
  const region = nullOr(r["region"], isRegionName);
  if (region === undefined) return null;
  const state = STATES.find((s) => s === r["state"]);
  const { unreadable } = r;
  const lowestWhole = nullOr(r["lowestWhole"], isSeverity);
  const readMs = nullOr(r["readMs"], isTime);
  const attemptMs = nullOr(r["attemptMs"], isTime);
  const name = nullOr(r["name"], isRegionName);
  if (
    state === undefined ||
    lowestWhole === undefined ||
    typeof unreadable !== "number" ||
    unreadable < 0 ||
    readMs === undefined ||
    attemptMs === undefined ||
    name === undefined ||
    (wasHubRead(state) && readMs === null)
  ) {
    return unreadHubRegion(region);
  }
  return { region, state, lowestWhole, unreadable, readMs, attemptMs, name };
}

/** Null when nothing was read yet. A damaged entry costs only itself. */
export function decodeHubRegions(
  cursor: string | null,
  nowMs: number,
): readonly HubRegionMemory[] | null {
  const regions = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX)?.["regions"];
  if (!Array.isArray(regions)) return null;
  return regions.flatMap((r) => decodeRegion(r, nowMs) ?? []);
}

export type HubRegionReport = Pick<
  HubRegionMemory,
  "name" | "readMs" | "lowestWhole" | "unreadable"
> & {
  /** `old`: read, or found without Security Hub, more than 48 hours ago. */
  readonly state: HubRegionState | "old";
};

/** For the reports: how each Region in the settings stands. */
export function hubRegions(
  cursor: string | null,
  regions: readonly string[],
  nowMs: number,
): readonly HubRegionReport[] {
  return carryRegions(decodeHubRegions(cursor, nowMs), regions, unreadHubRegion).map((r) => {
    const { name, state, readMs, lowestWhole, unreadable } = r;
    const answeredMs = state === "not_enabled" ? r.attemptMs : readMs;
    const answered = wasHubRead(state) || state === "not_enabled";
    const old = answered && nowMs - (answeredMs ?? 0) > OLD_AFTER_MS;
    return { name, state: old ? "old" : state, readMs, lowestWhole, unreadable };
  });
}
