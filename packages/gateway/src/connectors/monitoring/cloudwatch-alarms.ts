// CloudWatch's alarms and the changes of their state, as `aws cloudwatch describe-alarms` and
// `describe-alarm-history` print them, and when each alarm fired. Written from AWS's service description. Pure.

import { isRecord } from "../../util/json-object.ts";
import { parseAwsReply } from "../_lib/aws-cli.ts";
import {
  type AlertSeries,
  alertKeyHash,
  cleanLabel,
  type MuteState,
  POINT_EVERY_MS,
} from "./alert-episodes.ts";
import type { FiringAlert } from "./firing-alerts.ts";

/** The longest name AWS allows. */
const MAX_NAME_CHARS = 255;

/** A name as it is stored: in one line. A pattern in the settings is compared in the same form. */
export const alarmNameLabel = (raw: string): string => cleanLabel(raw, MAX_NAME_CHARS);

export type CloudwatchAlarm = {
  readonly name: string;
  readonly description: string;
  /** Since when it is in its state, or null when AWS does not say. */
  readonly sinceMs: number | null;
  /** Its actions are switched off, or another alarm holds them back. */
  readonly tellsNobody: boolean;
};

export type StateChange = {
  readonly name: string;
  readonly atMs: number;
  readonly firing: boolean;
  readonly wasFiring: boolean;
};

/** The command line prints a time as text, or as seconds when the owner set it so. */
function timeOf(raw: unknown): number | null {
  let ms = Number.NaN;
  if (typeof raw === "number") ms = raw * 1000;
  if (typeof raw === "string") ms = Date.parse(raw);
  return ms > 0 ? ms : null;
}

function nameOf(raw: Readonly<Record<string, unknown>>): string | null {
  const name = raw["AlarmName"];
  return typeof name === "string" && name !== "" ? name : null;
}

function alarmOf(raw: unknown): CloudwatchAlarm | null {
  const name = isRecord(raw) ? nameOf(raw) : null;
  if (!isRecord(raw) || name === null) return null;
  const description = raw["AlarmDescription"];
  return {
    name,
    description: typeof description === "string" ? description : "",
    sinceMs: timeOf(raw["StateTransitionedTimestamp"]),
    tellsNobody: raw["ActionsEnabled"] === false || typeof raw["ActionsSuppressedBy"] === "string",
  };
}

/** Null when the answer is something else. No output is an empty answer. */
export function parseAlarms(text: string): CloudwatchAlarm[] | null {
  const answer = parseAwsReply(text);
  if (!isRecord(answer)) return null;
  const { MetricAlarms: metric = [], CompositeAlarms: composite = [] } = answer;
  if (!Array.isArray(metric) || !Array.isArray(composite)) return null;
  return [...(metric as unknown[]), ...(composite as unknown[])]
    .map(alarmOf)
    .filter((a) => a !== null);
}

const stateIn = (raw: unknown): unknown => (isRecord(raw) ? raw["stateValue"] : undefined);

/** From which state to which, or null when the entry does not say. */
function statesOf(raw: Readonly<Record<string, unknown>>): readonly [string, string] | null {
  const { HistoryData: data, HistorySummary: summary } = raw;
  try {
    const parsed: unknown = typeof data === "string" ? JSON.parse(data) : undefined;
    const from = isRecord(parsed) ? stateIn(parsed["oldState"]) : undefined;
    const to = isRecord(parsed) ? stateIn(parsed["newState"]) : undefined;
    if (typeof from === "string" && typeof to === "string") return [from, to];
  } catch {
    // The summary says it too.
  }
  const said = typeof summary === "string" ? /from ([A-Z_]+) to ([A-Z_]+)/.exec(summary) : null;
  return said?.[1] === undefined || said[2] === undefined ? null : [said[1], said[2]];
}

function changeOf(raw: unknown): StateChange | null {
  if (!isRecord(raw)) return null;
  const name = nameOf(raw);
  const atMs = timeOf(raw["Timestamp"]);
  const states = statesOf(raw);
  if (name === null || atMs === null || states === null) return null;
  return { name, atMs, wasFiring: states[0] === "ALARM", firing: states[1] === "ALARM" };
}

/** The oldest first; `cut`: there are older ones. Null when the answer is something else. */
export function parseStateChanges(
  text: string,
): { readonly changes: StateChange[]; readonly cut: boolean } | null {
  const answer = parseAwsReply(text);
  if (!isRecord(answer)) return null;
  const { AlarmHistoryItems: items = [], NextToken: next } = answer;
  if (!Array.isArray(items)) return null;
  const changes = (items as unknown[]).map(changeOf).filter((c) => c !== null);
  // AWS lists the newest first, which decides between two changes of the same moment.
  return { changes: changes.toReversed(), cut: typeof next === "string" && next !== "" };
}

/** One time an alarm fired. */
type Fired = { readonly fromMs: number; readonly toMs: number; readonly isBeginKnown: boolean };

function firedTimes(
  changes: readonly StateChange[],
  alarm: CloudwatchAlarm | undefined,
  fromMs: number,
  nowMs: number,
): Fired[] {
  const times: Fired[] = [];
  let begin: Omit<Fired, "toMs"> | null =
    changes[0]?.wasFiring === true ? { fromMs, isBeginKnown: false } : null;
  let endedMs = fromMs;
  for (const { atMs, firing } of changes) {
    if (firing) {
      begin ??= { fromMs: atMs, isBeginKnown: true };
    } else if (begin !== null) {
      times.push({ ...begin, toMs: atMs });
      begin = null;
      endedMs = atMs;
    }
  }
  if (alarm === undefined) {
    // Deleted, or it stopped a moment ago and the next look has the end.
    return begin === null ? times : [...times, { ...begin, toMs: begin.fromMs }];
  }
  const sinceMs = alarm.sinceMs;
  begin ??=
    sinceMs === null
      ? { fromMs: endedMs, isBeginKnown: false }
      : {
          fromMs: Math.min(times.length === 0 ? sinceMs : Math.max(sinceMs, endedMs), nowMs),
          isBeginKnown: true,
        };
  return [...times, { ...begin, toMs: nowMs }];
}

function seriesOf(key: AlertSeries["key"], times: readonly Fired[]): AlertSeries {
  const [only] = times;
  if (times.length === 1 && only?.isBeginKnown === true) {
    const ends = new Set([only.fromMs, only.toMs]);
    return { key, points: [...ends].map((ms) => [ms, 1] as const), unbroken: true };
  }
  const moments = new Set<number>();
  for (const { fromMs, toMs } of times) {
    for (let ms = fromMs; ms < toMs; ms += POINT_EVERY_MS) moments.add(ms);
    moments.add(toMs);
  }
  return { key, points: [...moments].map((ms) => [ms, 1] as const) };
}

/**
 * Every alarm that fired between `fromMs` and `nowMs`, or fires since before. `alarms` are those in ALARM now;
 * `others` are looked up by their name, for their text. An alarm has no service and no severity.
 */
export function firingAlarms(input: {
  readonly alarms: readonly CloudwatchAlarm[];
  readonly others: readonly CloudwatchAlarm[];
  readonly changes: readonly StateChange[];
  readonly fromMs: number;
  readonly nowMs: number;
  readonly muteOf: (name: string) => MuteState;
}): FiringAlert[] {
  const { fromMs, nowMs } = input;
  const inAlarm = new Map(input.alarms.map((a) => [a.name, a]));
  const known = new Map([...input.others, ...input.alarms].map((a) => [a.name, a]));
  const changesOf = new Map<string, StateChange[]>([...inAlarm.keys()].map((name) => [name, []]));
  const past = input.changes.filter((c) => c.atMs <= nowMs);
  for (const change of past.sort((a, b) => a.atMs - b.atMs)) {
    const same = changesOf.get(change.name) ?? [];
    changesOf.set(change.name, same);
    same.push(change);
  }
  const out: FiringAlert[] = [];
  for (const [name, changes] of changesOf) {
    const times = firedTimes(changes, inAlarm.get(name), fromMs, nowMs);
    const [first] = times;
    if (first === undefined) continue;
    const key = { name: alarmNameLabel(name), service: "", environment: "", severity: "" };
    out.push({
      keyHash: alertKeyHash(key),
      sinceMs: first.fromMs,
      sinceKnown: first.isBeginKnown,
      series: seriesOf(key, times),
      summary: cleanLabel(known.get(name)?.description) || undefined,
      muted: input.muteOf(name),
    });
  }
  return out;
}
