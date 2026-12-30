// How an episode is stored: the item every monitoring tool writes, and which new ones are written when
// there are too many. `index/alert-episode-store.ts` reads the same metadata back. Pure.

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { Episode, MuteState } from "./alert-episodes.ts";

export const MAX_NEW_ALERTS = 500;

/** The severities that call somebody, in lower case. */
export const SEVERE_ALERT_SEVERITIES: ReadonlySet<string> = new Set(["critical", "page"]);

/** `critical` or `page`, however the tool spells it. */
export function isSevereAlert(severity: string): boolean {
  return SEVERE_ALERT_SEVERITIES.has(severity.toLowerCase());
}

/** Stored episodes always; of the new ones at most `MAX_NEW_ALERTS`, the severe and the latest first. */
export function capNewEpisodes(episodes: readonly Episode[]): {
  readonly kept: readonly Episode[];
  readonly left: number;
} {
  const fresh = episodes.filter((e) => e.previous === null);
  if (fresh.length <= MAX_NEW_ALERTS) return { kept: episodes, left: 0 };
  const rank = (e: Episode): number => (isSevereAlert(e.key.severity) ? 0 : 1);
  fresh.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      b.lastSeenAtMs - a.lastSeenAtMs ||
      codeUnitCompare(a.externalId, b.externalId),
  );
  return {
    kept: [...episodes.filter((e) => e.previous !== null), ...fresh.slice(0, MAX_NEW_ALERTS)],
    left: fresh.length - MAX_NEW_ALERTS,
  };
}

/**
 * Every metadata key `alertItem` can write. The check that each stored key somebody reads is also written
 * (`audit:lane-census`) takes them from here; `alert-item.test.ts` holds the two together.
 */
export const ALERT_ITEM_KEYS: ReadonlySet<string> = new Set([
  "status",
  "severity",
  "alert_name",
  "alert_service",
  "environment",
  "opened_at_ms",
  "opened_exact",
  "closed_at_ms",
  "reopened_at_ms",
  "last_seen_ms",
  "instances",
  "muted",
  "key_hash",
  "baseline",
  "meta_v",
]);

function alertTitle(name: string, service: string): string {
  return service === "" ? name : `${name} on ${service}`;
}

/**
 * The item of an episode. While it is open its time is when it began, also after it stopped and came back:
 * a watcher remembers the item and its time, so it fires once.
 */
export function alertItem(input: {
  readonly service: string;
  readonly episode: Episode;
  /** What the tool says now; without it the stored text stays. */
  readonly summary: string | undefined;
  readonly muted: MuteState;
  readonly baseline: boolean;
  readonly syncedAtMs: number;
}) {
  const { episode: e } = input;
  return {
    service: input.service,
    type: "alert",
    externalId: e.externalId,
    title: alertTitle(e.key.name, e.key.service),
    bodyPreview: input.summary ?? e.previous?.preview ?? "",
    url: null,
    canonicalUrl: null,
    modifiedAt: e.closedAtMs ?? e.openedAtMs,
    authorId: null,
    metadata: {
      status: e.status,
      severity: e.key.severity,
      alert_name: e.key.name,
      alert_service: e.key.service,
      environment: e.key.environment,
      opened_at_ms: e.openedAtMs,
      opened_exact: e.openedExact,
      ...(e.closedAtMs === null ? {} : { closed_at_ms: e.closedAtMs }),
      ...(e.reopenedAtMs === null ? {} : { reopened_at_ms: e.reopenedAtMs }),
      last_seen_ms: e.lastSeenAtMs,
      instances: e.instances,
      muted: input.muted,
      key_hash: e.keyHash,
      baseline: e.previous?.baseline ?? input.baseline,
      meta_v: 1,
    },
    pinned: false,
    syncedAt: input.syncedAtMs,
  };
}
