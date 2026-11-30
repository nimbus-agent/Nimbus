// The connector ids each briefing section reads, and their freshness. Split out of
// `briefing-queries.ts` (Phase 8 S2a) so that file, over the 500-line cap, does not grow.

import type { Database } from "bun:sqlite";

import { connectedSyncTime } from "../../db/connector-connected.ts";

/** The connector ids each section reads (a section is "connected" when any one has a `sync_state` row). */
export const SECTION_SERVICES = {
  calendar: ["apple", "google_calendar", "outlook"],
  oncall: ["pagerduty"],
  incidents: ["pagerduty"],
  reviews: ["github"],
  tickets: ["jira", "linear", "github"],
  mail: ["gmail", "outlook"],
  chat: ["slack"],
  flags: ["launchdarkly", "flagsmith", "split", "unleash"],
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
