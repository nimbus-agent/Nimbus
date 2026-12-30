import { expect, test } from "bun:test";
import type { Episode } from "./alert-episodes.ts";
import { ALERT_ITEM_KEYS, alertItem } from "./alert-item.ts";

const T = Date.UTC(2026, 11, 29);
const OPEN: Episode = {
  externalId: "k:1",
  keyHash: "k",
  key: { name: "High", service: "checkout", environment: "", severity: "critical" },
  status: "open",
  openedAtMs: T,
  openedExact: true,
  lastSeenAtMs: T,
  closedAtMs: null,
  reopenedAtMs: null,
  instances: 1,
  previous: null,
};

test("ALERT_ITEM_KEYS is what the item can hold, open, closed or opened again", () => {
  const written = [
    OPEN,
    { ...OPEN, status: "closed" as const, closedAtMs: T + 1 },
    { ...OPEN, reopenedAtMs: T + 2 },
  ].flatMap((episode) =>
    Object.keys(
      alertItem({
        service: "prometheus",
        episode,
        summary: undefined,
        muted: "no",
        baseline: false,
        syncedAtMs: T,
      }).metadata,
    ),
  );
  expect(new Set(written)).toEqual(new Set(ALERT_ITEM_KEYS));
});
