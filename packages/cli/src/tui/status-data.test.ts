import { describe, expect, test } from "bun:test";

import { WATCHER_RECENT_FIRE_WINDOW_MS } from "./constants.ts";
import { parseConnectors, parseWatchers, recentlyFired, statusText } from "./status-data.ts";

const NOW = 1_000_000_000;

const answered = (data: unknown, stale = false) => ({ data, error: null, stale });
const noAnswer = { data: undefined, error: null, stale: false };
const failed = { data: undefined, error: new Error("down"), stale: false };

/** A row as `watcher.list` returns it: the table's own columns, inside `{ watchers: [...] }`. */
const watcher = (id: string, firedMsAgo: number | null, enabled = 1) => ({
  id,
  name: id,
  enabled,
  last_fired_at: firedMsAgo === null ? null : NOW - firedMsAgo,
  condition_type: "new_item",
});

describe("parseConnectors", () => {
  test("skips a row it does not know instead of losing the list", () => {
    const rows = parseConnectors([
      { serviceId: "github", status: "ok" },
      { serviceId: "slack", status: "odd" },
      null,
    ]);
    expect(rows?.map((r) => r.serviceId)).toEqual(["github"]);
  });

  test("an answer of the wrong shape is null, not an empty list", () => {
    expect(parseConnectors(null)).toBeNull();
    expect(parseConnectors({ connectors: [] })).toBeNull();
    expect(parseConnectors([])).toEqual([]);
  });
});

describe("parseWatchers", () => {
  test("reads the { watchers: [...] } envelope and skips a row it does not know", () => {
    const rows = parseWatchers({ watchers: [watcher("w1", null), { id: 1 }] });
    expect(rows).toEqual([{ id: "w1", name: "w1", enabled: 1, lastFiredAt: null }]);
    expect(parseWatchers([watcher("w1", null)])).toBeNull();
    expect(parseWatchers(null)).toBeNull();
  });

  test("fired means within the recent window; never fired is not", () => {
    const rows = parseWatchers({
      watchers: [
        watcher("recent", 60_000),
        watcher("old", WATCHER_RECENT_FIRE_WINDOW_MS + 1),
        watcher("never", null),
      ],
    });
    expect(recentlyFired(rows ?? [], NOW).map((r) => r.id)).toEqual(["recent"]);
  });
});

describe("statusText", () => {
  const connectors = answered([
    { serviceId: "a", status: "ok" },
    { serviceId: "b", status: "syncing" },
    { serviceId: "c", status: "paused" },
    { serviceId: "d", status: "backoff" },
    { serviceId: "e", status: "error" },
    { serviceId: "f", status: "ok", healthState: "not_configured" },
  ]);
  const none = answered({ watchers: [] });

  test("counts ok and syncing as ok, backoff and error as needing attention", () => {
    expect(statusText(connectors, none, NOW)).toBe("2 connectors ok · 2 need attention");
  });

  test("no answer, a failed call, an empty list and a failed later call read differently", () => {
    const texts = [
      statusText(noAnswer, noAnswer, NOW),
      statusText(failed, failed, NOW),
      statusText(answered([]), none, NOW),
      statusText({ ...connectors, error: new Error("down"), stale: true }, none, NOW),
    ];
    expect(texts).toEqual([
      "checking connectors…",
      "connector status unavailable",
      "0 connectors ok · 0 need attention",
      "2 connectors ok · 2 need attention (stale)",
    ]);
    expect(statusText(answered(null), none, NOW)).toBe("connector status unavailable");
  });

  test("names the watchers that fired; unknown ones are not taken for quiet ones", () => {
    const fired = answered({ watchers: [watcher("w1", 1_000)] }, true);
    expect(statusText(answered([]), fired, NOW)).toBe(
      "0 connectors ok · 0 need attention · 1 watcher fired (stale)",
    );
    const texts = [noAnswer, none, failed, answered(null)].map((w) =>
      statusText(answered([]), w, NOW),
    );
    expect(texts).toEqual([
      "0 connectors ok · 0 need attention",
      "0 connectors ok · 0 need attention",
      "0 connectors ok · 0 need attention · watchers unavailable",
      "0 connectors ok · 0 need attention · watchers unavailable",
    ]);
  });
});
