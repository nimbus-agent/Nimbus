// What a sync does with a list of the alerts that fire now: continue, close and store them, and remember in
// its cursor what it has read. For the tools that say only that (Grafana, Datadog).

import type { SyncContext } from "../../sync/types.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { advanceEpisodes, CONTINUE_MS, type Episode } from "./alert-episodes.ts";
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

export function cursorOf(prefix: string, { alertsRead, leftSome }: FiringMarks): string {
  return encodeNimbusJsonCursor(prefix, {
    pass: 1,
    ...(alertsRead ? { alerts: 1 } : {}),
    ...(leftSome ? { leftSome: true } : {}),
  });
}

/** `firing` is everything that fires at `nowMs`, the tool's own clock, with one entry per alert. */
export function storeFiringAlerts(
  ctx: SyncContext,
  service: string,
  input: {
    readonly firing: readonly FiringAlert[];
    readonly marks: FiringMarks;
    readonly nowMs: number;
  },
): { readonly stored: number; readonly left: number; readonly marks: FiringMarks } {
  const { firing, marks, nowMs } = input;
  // One that was gone for longer than `CONTINUE_MS` and has the same beginning is still the same alert.
  const sinceByKey = new Map(firing.map((a) => [a.keyHash, a.sinceMs - 1]));
  const { kept, left } = capNewEpisodes(
    advanceEpisodes({
      stored: ctx.alertEpisodes(nowMs - CONTINUE_MS, sinceByKey),
      seen: firing.map((a) => a.series),
      fromMs: nowMs,
      nowMs,
    }),
  );
  if (left > 0)
    ctx.logger.warn({ serviceId: service, left }, `${service} sync: too many new alerts`);
  const listed = new Map(firing.map((a) => [a.keyHash, a]));
  const byFirstRule = !marks.alertsRead || marks.leftSome;
  // One without a known beginning may be weeks old.
  const isBaseline = (e: Episode): boolean =>
    byFirstRule && (e.openedAtMs < nowMs - DAY_MS || listed.get(e.keyHash)?.sinceKnown === false);
  storeAlerts(
    ctx,
    service,
    kept.map((episode) => {
      const now = episode.status === "open" ? listed.get(episode.keyHash) : undefined;
      return {
        episode,
        summary: now?.summary,
        muted: now?.muted ?? episode.previous?.muted ?? "no",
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
