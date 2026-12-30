// What the `guardduty` connector remembers between runs, kept in its cursor: per Region whether it was read, when, and
// where it goes on. The reports read it too, so that a Region nobody could read is never taken for one without
// threats. Pure.

import { isAwsRegion } from "../../config/aws-security-toml.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { isGuarddutyId } from "./threat-mapping.ts";

const CURSOR_PREFIX = "nimbus-gd1:";
const OLD_AFTER_MS = 48 * 60 * 60_000;

const REGION_STATES = [
  "read",
  "cut",
  "unreadable",
  "not_read_yet",
  "no_detector",
  "not_allowed",
  "failed",
] as const;
export type RegionState = (typeof REGION_STATES)[number];

/** The states of a Region that was read to some time; `unreadable`: some findings were not what AWS documents. */
const READ_STATES: ReadonlySet<string> = new Set<RegionState>(["read", "cut", "unreadable"]);
export const wasRead = (state: string): boolean => READ_STATES.has(state);

export type RegionMemory = {
  /** Null: the Region of the stored credentials. */
  readonly region: string | null;
  readonly state: RegionState;
  readonly detectorId: string | null;
  /** When the detector was last asked for. */
  readonly detectorMs: number | null;
  /** Up to when the index holds what GuardDuty had. */
  readonly completeMs: number | null;
  /** The last read of everything open; null asks for one at the next turn. */
  readonly wholeMs: number | null;
  readonly attemptMs: number | null;
  /** The last open threat that was asked for by id. */
  readonly afterId: string | null;
  /** What the Region is called, also when it is the profile's own. */
  readonly name: string | null;
};

export function unreadRegion(region: string | null): RegionMemory {
  return {
    region,
    state: "not_read_yet",
    detectorId: null,
    detectorMs: null,
    completeMs: null,
    wholeMs: null,
    attemptMs: null,
    afterId: null,
    name: region,
  };
}

export function encodeRegions(memory: readonly RegionMemory[]): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { regions: memory });
}

/** `value` when it is null or passes `ok`; undefined when it is damaged. */
function nullOr<T>(value: unknown, ok: (v: unknown) => v is T): T | null | undefined {
  return value === null || ok(value) ? value : undefined;
}

const isRegionName = (v: unknown): v is string => typeof v === "string" && isAwsRegion(v);

function decodeRegion(raw: unknown, nowMs: number): RegionMemory | null {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const isTime = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= nowMs;
  const region = nullOr(r["region"], isRegionName);
  if (region === undefined) return null;
  const state = REGION_STATES.find((s) => s === r["state"]);
  const detectorId = nullOr(r["detectorId"], isGuarddutyId);
  const detectorMs = nullOr(r["detectorMs"], isTime);
  const completeMs = nullOr(r["completeMs"], isTime);
  const wholeMs = nullOr(r["wholeMs"], isTime);
  const attemptMs = nullOr(r["attemptMs"], isTime);
  const afterId = nullOr(r["afterId"], isGuarddutyId);
  const name = nullOr(r["name"], isRegionName);
  if (
    state === undefined ||
    detectorId === undefined ||
    detectorMs === undefined ||
    completeMs === undefined ||
    wholeMs === undefined ||
    attemptMs === undefined ||
    afterId === undefined ||
    name === undefined
  ) {
    return unreadRegion(region);
  }
  if (wasRead(state) && completeMs === null) return unreadRegion(region);
  return {
    region,
    state,
    detectorId,
    detectorMs,
    completeMs,
    wholeMs,
    attemptMs,
    afterId,
    name,
  };
}

/** Null when nothing was read yet. A damaged entry costs only itself: that Region is read whole again. */
export function decodeRegions(
  cursor: string | null,
  nowMs = Date.now(),
): readonly RegionMemory[] | null {
  const regions = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX)?.["regions"];
  if (!Array.isArray(regions)) return null;
  return regions.flatMap((r) => decodeRegion(r, nowMs) ?? []);
}

/** The memory for the Regions in the settings, none of them meaning the profile's own. */
export function carryRegions(
  before: readonly RegionMemory[] | null,
  regions: readonly string[],
): readonly RegionMemory[] {
  const wanted: readonly (string | null)[] = regions.length === 0 ? [null] : regions;
  return wanted.map((region) => before?.find((r) => r.region === region) ?? unreadRegion(region));
}

/** Those never tried, then the one tried longest ago. */
export function turnOrder(memory: readonly RegionMemory[]): readonly RegionMemory[] {
  return memory.toSorted((a, b) => (a.attemptMs ?? -1) - (b.attemptMs ?? -1));
}

export type RegionReport = {
  /** Null: the profile's own Region, before a run found its name. */
  readonly name: string | null;
  /** `old`: read, or found without GuardDuty, more than 48 hours ago. */
  readonly state: RegionState | "old";
  /** Up to when it was read. */
  readonly readMs: number | null;
};

/** For the reports: how each Region in the settings stands. */
export function guarddutyRegions(
  cursor: string | null,
  regions: readonly string[],
  nowMs: number,
): readonly RegionReport[] {
  return carryRegions(decodeRegions(cursor, nowMs), regions).map((r) => {
    const answeredMs = r.state === "no_detector" ? r.attemptMs : r.completeMs;
    const answered = wasRead(r.state) || r.state === "no_detector";
    const old = answered && nowMs - (answeredMs ?? 0) > OLD_AFTER_MS;
    return { name: r.name, state: old ? "old" : r.state, readMs: r.completeMs };
  });
}
