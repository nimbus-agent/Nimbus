// What a sync does with a list of the alerts that fire now: continue, close and store them, and remember in
// its cursor what it has read. For the tools that list them (Grafana, Datadog, CloudWatch).

import type { SyncContext } from "../../sync/types.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import {
  type AlertSeries,
  advanceEpisodes,
  CONTINUE_MS,
  type Episode,
  POINT_EVERY_MS,
  type StoredEpisode,
} from "./alert-episodes.ts";
import { capNewEpisodes } from "./alert-item.ts";
import type { FiringAlert } from "./firing-alerts.ts";
import { storeAlerts } from "./store-alerts.ts";

const DAY_MS = 24 * 60 * 60_000;

export type FiringMarks = {
  /** The alerts were read at least once. */
  readonly alertsRead: boolean;
  /** The cap left some of the first read out, so its rule still holds. */
  readonly leftSome: boolean;
};

export function marksOf(cursor: string | null, prefix: string): FiringMarks {
  const payload = decodeNimbusJsonCursorObject(cursor, prefix);
  return { alertsRead: payload?.["alerts"] === 1, leftSome: payload?.["leftSome"] === true };
}

/** `more` is what a tool remembers besides. */
export function cursorOf(
  prefix: string,
  { alertsRead, leftSome }: FiringMarks,
  more: Readonly<Record<string, unknown>> = {},
): string {
  return encodeNimbusJsonCursor(prefix, {
    pass: 1,
    ...(alertsRead ? { alerts: 1 } : {}),
    ...(leftSome ? { leftSome: true } : {}),
    ...more,
  });
}

/**
 * One whose beginning the tool does not say, and that was still open at the last look, never stopped as far as
 * anybody can tell, however long ago that was: it fires since then.
 */
function seriesOf(a: FiringAlert, open: ReadonlyMap<string, StoredEpisode>, nowMs: number) {
  const before = a.sinceKnown ? undefined : open.get(a.keyHash);
  if (before === undefined) return a.series;
  const [first, second] = a.series.points;
  if (first !== undefined && second !== undefined) {
    const between: (readonly [number, number])[] = [];
    for (let ms = before.lastSeenAtMs; ms < first[0]; ms += POINT_EVERY_MS) {
      between.push([ms, first[1]]);
    }
    return { key: a.series.key, points: [...between, ...a.series.points] };
  }
  const [atMs, count] = a.series.points.at(-1) ?? [nowMs, 1];
  const points: AlertSeries["points"] =
    before.lastSeenAtMs < atMs
      ? [
          [before.lastSeenAtMs, count],
          [atMs, count],
        ]
      : [[Math.max(before.openedAtMs, atMs), count]];
  return { key: a.series.key, points, unbroken: true as const };
}

/**
 * `firing` is everything that fires at `nowMs`, the tool's own clock, with one entry per alert. A tool that also
 * says what happened since `fromMs` puts that into the series, and adds what is over by now.
 */
export function storeFiringAlerts(
  ctx: SyncContext,
  service: string,
  input: {
    readonly firing: readonly FiringAlert[];
    readonly marks: FiringMarks;
    readonly nowMs: number;
    readonly fromMs?: number;
  },
): { readonly stored: number; readonly left: number; readonly marks: FiringMarks } {
  const { firing, marks, nowMs, fromMs = nowMs } = input;
  // One that was gone for longer than `CONTINUE_MS` and has the same beginning is still the same alert.
  const sinceByKey = new Map(firing.map((a) => [a.keyHash, a.sinceMs - 1]));
  const stored = ctx.alertEpisodes(fromMs - CONTINUE_MS, sinceByKey);
  const open = new Map(stored.filter((e) => e.status === "open").map((e) => [e.keyHash, e]));
  const { kept, left } = capNewEpisodes(
    advanceEpisodes({
      stored,
      seen: firing.map((a) => seriesOf(a, open, nowMs)),
      fromMs,
      nowMs,
    }),
  );
  if (left > 0)
    ctx.logger.warn({ serviceId: service, left }, `${service} sync: too many new alerts`);
  const listed = new Map(firing.map((a) => [a.keyHash, a]));
  const byFirstRule = !marks.alertsRead || marks.leftSome;
  // One without a known beginning may be weeks old.
  const isBaseline = (e: Episode): boolean =>
    (byFirstRule && (e.openedAtMs < nowMs - DAY_MS || !e.openedExact)) ||
    (!marks.alertsRead && e.status === "closed");
  storeAlerts(
    ctx,
    service,
    kept.map((episode) => {
      const isMeant = episode.status === "open" || episode.previous === null;
      const now = isMeant ? listed.get(episode.keyHash) : undefined;
      const told = now?.muted === "unknown" ? undefined : now?.muted;
      return {
        episode,
        summary: now?.summary,
        // What the tool cannot say now leaves what it said before.
        muted: told ?? episode.previous?.muted ?? now?.muted ?? "no",
        baseline: isBaseline(episode),
      };
    }),
  );
  return {
    stored: kept.length,
    left,
    marks: { alertsRead: true, leftSome: byFirstRule && left > 0 },
  };
}
