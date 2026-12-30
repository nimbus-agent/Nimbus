// Turns what a monitoring tool says ("this alert fired at these minutes") into episodes: one per time an
// alert goes off, with a stable id. Pure: the caller brings the stored episodes, the answer and the tool's
// own clock.

import { createHash } from "node:crypto";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { flattenOncallText } from "../oncall-shift-items.ts";

/** Quiet for less than this, and an alert that fires again is still the same episode. */
export const CONTINUE_MS = 30 * 60_000;
/** Near enough that two points in a row belong to one time. */
export const POINT_EVERY_MS = CONTINUE_MS - 10 * 60_000;
/** Quiet for this long, and an episode is over. */
export const QUIET_MS = 10 * 60_000;

export const MAX_LABEL_CHARS = 200;

export type AlertKey = {
  readonly name: string;
  readonly service: string;
  readonly environment: string;
  readonly severity: string;
};

/** When an alert fired: `[minute in epoch ms, number of instances]`, ascending. */
export type AlertSeries = {
  readonly key: AlertKey;
  readonly points: readonly (readonly [number, number])[];
  /** The tool says since when it fires: the first and the last point are the ends of one time without a gap. */
  readonly unbroken?: true;
};

export type MuteState = "yes" | "no" | "unknown";

type EpisodeCore = {
  readonly externalId: string;
  readonly keyHash: string;
  readonly key: AlertKey;
  readonly status: "open" | "closed";
  readonly openedAtMs: number;
  /** False when the alert was already firing at the first moment asked about. */
  readonly openedExact: boolean;
  readonly lastSeenAtMs: number;
  readonly closedAtMs: number | null;
  readonly reopenedAtMs: number | null;
  readonly instances: number;
};

export type StoredEpisode = EpisodeCore & {
  readonly baseline: boolean;
  readonly muted: MuteState;
  readonly preview: string;
};

export type Episode = EpisodeCore & { readonly previous: StoredEpisode | null };

type Draft = {
  readonly externalId: string;
  readonly keyHash: string;
  readonly key: AlertKey;
  readonly openedAtMs: number;
  readonly openedExact: boolean;
  lastSeenAtMs: number;
  instances: number;
  /** The first minute it fired at after the stored end. */
  resumedAtMs: number | null;
  readonly previous: StoredEpisode | null;
};

type Stretch = { readonly firstMs: number; readonly lastMs: number; readonly instances: number };

/** One short printable line; anything but text is empty. */
export function cleanLabel(raw: unknown, max = MAX_LABEL_CHARS): string {
  return typeof raw === "string" ? flattenOncallText(raw, max) : "";
}

export function alertKeyHash(key: AlertKey): string {
  return createHash("sha256")
    .update(JSON.stringify([key.name, key.service, key.environment, key.severity]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Left out at the first read, and over: what begins after it is a new alert, however soon. Nobody was told about
 * the first one, so continuing it would leave the new one out too.
 */
const isOverAndLeftOut = (s: StoredEpisode, nowMs: number): boolean =>
  s.baseline && s.status === "closed" && s.lastSeenAtMs <= nowMs;

/** One series per alert: the counts of all its series added up, minute by minute. */
export function mergeSeries(series: readonly AlertSeries[]): AlertSeries[] {
  const byKey = new Map<
    string,
    { key: AlertKey; minutes: Map<number, number>; unbroken: boolean }
  >();
  for (const { key, points, unbroken } of series) {
    const hash = alertKeyHash(key);
    const entry = byKey.get(hash) ?? { key, minutes: new Map<number, number>(), unbroken: true };
    byKey.set(hash, entry);
    entry.unbroken &&= unbroken === true;
    for (const [at, count] of points) {
      entry.minutes.set(at, (entry.minutes.get(at) ?? 0) + count);
    }
  }
  return [...byKey.values()].map(({ key, minutes, unbroken }) => ({
    key,
    points: [...minutes].sort(([a], [b]) => a - b),
    ...(unbroken ? { unbroken } : {}),
  }));
}

function stretchesOf(points: AlertSeries["points"], unbroken: boolean): Stretch[] {
  const out: Stretch[] = [];
  for (const [at, instances] of points) {
    const last = out.at(-1);
    if (last !== undefined && (unbroken || at - last.lastMs < CONTINUE_MS)) {
      out[out.length - 1] = { firstMs: last.firstMs, lastMs: at, instances };
    } else {
      out.push({ firstMs: at, lastMs: at, instances });
    }
  }
  return out;
}

/** An open one last seen after `nowMs` was seen by a clock that ran ahead: it counts from now on. */
function draftOf(stored: StoredEpisode, nowMs: number): Draft {
  const { status, openedAtMs, lastSeenAtMs } = stored;
  const ahead = status === "open" && lastSeenAtMs > nowMs;
  return {
    externalId: stored.externalId,
    keyHash: stored.keyHash,
    key: stored.key,
    openedAtMs,
    openedExact: stored.openedExact,
    lastSeenAtMs: ahead ? Math.max(openedAtMs, nowMs) : lastSeenAtMs,
    instances: stored.instances,
    resumedAtMs: null,
    previous: stored,
  };
}

const began = (stretch: Stretch, after: Draft): boolean => stretch.firstMs > after.lastSeenAtMs;

/** The latest episode the stretch overlaps, or that ended shortly before it; none that ended after `nowMs`. */
function continuedBy(drafts: readonly Draft[], stretch: Stretch, nowMs: number): Draft | null {
  let best: Draft | null = null;
  for (const d of drafts) {
    const continues =
      d.lastSeenAtMs <= nowMs &&
      !(d.previous !== null && isOverAndLeftOut(d.previous, nowMs) && began(stretch, d)) &&
      stretch.lastMs >= d.openedAtMs &&
      stretch.firstMs - d.lastSeenAtMs < CONTINUE_MS;
    if (continues && (best === null || d.lastSeenAtMs > best.lastSeenAtMs)) best = d;
  }
  return best;
}

function newDraft(key: AlertKey, keyHash: string, stretch: Stretch, openedExact: boolean): Draft {
  return {
    externalId: `${keyHash}:${stretch.firstMs}`,
    keyHash,
    key,
    openedAtMs: stretch.firstMs,
    openedExact,
    lastSeenAtMs: stretch.lastMs,
    instances: stretch.instances,
    resumedAtMs: null,
    previous: null,
  };
}

function prolong(d: Draft, stretch: Stretch, points: AlertSeries["points"]): void {
  if (stretch.lastMs <= d.lastSeenAtMs) return;
  const after = points.find(([at]) => at > d.lastSeenAtMs);
  d.resumedAtMs ??= after === undefined ? null : after[0];
  d.lastSeenAtMs = stretch.lastMs;
  d.instances = stretch.instances;
}

function finish(d: Draft, nowMs: number): Episode {
  const before = d.previous;
  // The server's clock may be set back: only being seen again opens what is over, and nothing stays open
  // because of a time that has not come yet.
  const isOver = before?.status === "closed" && d.lastSeenAtMs === before.lastSeenAtMs;
  const open = !isOver && Math.abs(nowMs - d.lastSeenAtMs) < QUIET_MS;
  return {
    externalId: d.externalId,
    keyHash: d.keyHash,
    key: d.key,
    status: open ? "open" : "closed",
    openedAtMs: d.openedAtMs,
    openedExact: d.openedExact,
    lastSeenAtMs: d.lastSeenAtMs,
    closedAtMs: open ? null : d.lastSeenAtMs,
    reopenedAtMs:
      open && before?.status === "closed" ? d.resumedAtMs : (before?.reopenedAtMs ?? null),
    instances: d.instances,
    previous: before,
  };
}

function changed(e: Episode): boolean {
  const before = e.previous;
  return before?.status !== e.status || before.lastSeenAtMs !== e.lastSeenAtMs;
}

/**
 * Only the new and the changed episodes, oldest first. `nowMs` is the tool's own clock, so a wrong clock on
 * this computer ends nothing early; `fromMs` is the first moment the tool was asked about.
 */
export function advanceEpisodes(input: {
  readonly stored: readonly StoredEpisode[];
  readonly seen: readonly AlertSeries[];
  readonly fromMs: number;
  readonly nowMs: number;
}): Episode[] {
  const drafts = new Map<string, Draft[]>();
  for (const s of input.stored) {
    const same = drafts.get(s.keyHash) ?? [];
    drafts.set(s.keyHash, same);
    same.push(draftOf(s, input.nowMs));
  }
  for (const { key, points, unbroken = false } of mergeSeries(input.seen)) {
    const keyHash = alertKeyHash(key);
    const known = drafts.get(keyHash) ?? [];
    drafts.set(keyHash, known);
    const ended = known.flatMap((d) =>
      d.previous !== null && isOverAndLeftOut(d.previous, input.nowMs) ? [d.lastSeenAtMs] : [],
    );
    // Minutes up to the end of a left-out one say nothing new; an unbroken time says itself when it began.
    const since = unbroken
      ? Number.NEGATIVE_INFINITY
      : Math.max(...ended, Number.NEGATIVE_INFINITY);
    const counted = points.filter(([at]) => at > since);
    for (const stretch of stretchesOf(counted, unbroken)) {
      const d = continuedBy(known, stretch, input.nowMs);
      if (d === null) {
        const openedExact = unbroken || stretch.firstMs > input.fromMs;
        known.push(newDraft(key, keyHash, stretch, openedExact));
      } else {
        prolong(d, stretch, points);
      }
    }
  }
  return [...drafts.values()]
    .flat()
    .map((d) => finish(d, input.nowMs))
    .filter(changed)
    .sort((a, b) => a.openedAtMs - b.openedAtMs || codeUnitCompare(a.externalId, b.externalId));
}
