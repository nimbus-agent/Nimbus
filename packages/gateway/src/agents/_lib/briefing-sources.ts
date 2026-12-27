// The connector ids each briefing section reads, and their freshness. Split out of
// `briefing-queries.ts` (Phase 8 S2a) so that file, over the 500-line cap, does not grow.

import type { Database } from "bun:sqlite";

import { connectedSyncTime } from "../../db/connector-connected.ts";
import { SNAPSHOT_SERVICES } from "../../trackers/registry.ts";

/** The connector ids each section reads (a section is "connected" when any one has a `sync_state` row). */
export const SECTION_SERVICES = {
  calendar: ["apple", "google_calendar", "outlook"],
  oncall: ["pagerduty"],
  incidents: ["pagerduty"],
  reviews: ["github"],
  tickets: SNAPSHOT_SERVICES,
  mail: ["gmail", "outlook"],
  chat: ["slack"],
  flags: ["launchdarkly", "flagsmith", "split", "unleash", "statsig"],
  deps: ["github"],
} as const;

export type ServiceFreshness = {
  readonly id: string;
  readonly connected: boolean;
  readonly lastSyncMs: number | null;
};

/** "Connected" is `isConnectorConnected` (a row alone is not enough); `lastSyncMs` is `last_sync_at`. */
export function serviceFreshness(db: Database, ids: readonly string[]): ServiceFreshness[] {
  const out: ServiceFreshness[] = [];
  for (const id of ids) {
    out.push({ id, ...connectedSyncTime(db, id) });
  }
  return out;
}

/**
 * Sections that appear only once one of their sources is connected (Phase 8 S2a). Feature-flag
 * connectors are niche: without one, `flags` is left out of the brief, its gaps, `briefing.status`
 * sources and `nimbus doctor`, rather than nagging every user who never uses one.
 */
export const AUTOMATIC_SECTIONS: ReadonlySet<keyof typeof SECTION_SERVICES> = new Set([
  "flags",
  "deps",
]);

/** False only for an automatic section none of whose sources is connected. */
export function sectionApplies(db: Database, section: keyof typeof SECTION_SERVICES): boolean {
  if (!AUTOMATIC_SECTIONS.has(section)) return true;
  return serviceFreshness(db, SECTION_SERVICES[section]).some((r) => r.connected);
}
