import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";

import { markSynced } from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import type { BriefingBuildInput, ChatUnreadReader } from "./briefing-types.ts";

export const NOW = Date.UTC(2026, 10, 12, 8, 30);
export const HOUR = 3_600_000;
const ALL = ["calendar", "oncall", "incidents", "reviews", "tickets", "mail", "chat"] as const;

/** The index of the current test. */
export let db: Database;

/** Gives each test of the calling file its own empty `db`. Call it once, at the top of the file. */
export function setupBriefingDb(): void {
  beforeEach(() => {
    db = openMemoryIndexDatabase();
  });
  afterEach(() => db.close());
}

export function input(over: Partial<BriefingBuildInput> = {}): BriefingBuildInput {
  return {
    db,
    nowMs: NOW,
    tz: "UTC",
    gatewayZone: "UTC",
    sections: ALL,
    selfPersonId: "p1",
    serviceConfigs: [],
    staleAfterDays: 90,
    ...over,
  };
}

export function connectAll(): void {
  for (const id of [
    "apple",
    "google_calendar",
    "outlook",
    "pagerduty",
    "github",
    "jira",
    "gmail",
    "slack",
  ]) {
    markSynced(db, id, NOW - 4 * 60_000);
  }
}

export const reader =
  (over: Partial<ReturnType<ChatUnreadReader>> = {}): ChatUnreadReader =>
  () => ({
    totalThreads: 1,
    threads: [
      {
        itemId: "s1",
        channelId: "C1",
        channelName: "general",
        channelKind: "channel",
        threadKey: "t",
        latestTsMs: NOW,
        title: "Thread title",
        url: "https://slack.example/t",
        unreadMessages: 3,
      },
    ],
    channelsWithMarker: 2,
    oldestMarkerCapturedAtMs: NOW - 10 * 60_000,
    newestMarkerCapturedAtMs: NOW - 2 * 60_000,
    ...over,
  });
