import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  HANDOFF_DEFAULT_WINDOW_MS,
  HANDOFF_LIST_CAP,
  HANDOFF_MAX_SHIFT_WINDOW_MS,
  queryOncallHandoff,
} from "./oncall-handoff-query.ts";
import { alert, codes, HOUR, NOW, pd, shift } from "./testing/oncall-handoff-query.test-helpers.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

describe("queryOncallHandoff: an empty index yields gaps, never 'nothing happened'", () => {
  test("every unanswerable section is named in the gaps", () => {
    const r = queryOncallHandoff(db(), { nowMs: NOW, zone: "UTC" });
    expect(r.status).toBe("ok");
    expect(r.events.total).toBe(0);
    expect(r.stillOpen.total).toBe(0);
    expect(r.window.basis).toBe("default");
    expect(r.window.fromMs).toBe(NOW - HANDOFF_DEFAULT_WINDOW_MS);
    expect(r.window.reason).toContain("no on-call shifts are indexed");
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        "no_incident_data",
        "no_history",
        "no_shift_data",
        "no_deployments_indexed",
        "work_snapshot_empty",
        "ended_shifts_not_indexed",
        "observation_time",
        "sources_covered",
      ]),
    );
  });
});

describe("queryOncallHandoff: events", () => {
  test("opened, acknowledged and resolved are listed in time order with their time basis", () => {
    const d = db();
    pd(d, { id: "A", status: "triggered", createdAt: NOW - 3 * HOUR }, NOW - 3 * HOUR);
    pd(d, { id: "A", status: "acknowledged", createdAt: NOW - 3 * HOUR }, NOW - 2 * HOUR);
    pd(
      d,
      { id: "A", status: "resolved", createdAt: NOW - 3 * HOUR, changedAt: NOW - HOUR },
      NOW - HOUR + 60_000,
    );
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    const kinds = r.events.items.map((e) => `${e.kind}:${e.key ?? ""}:${e.atBasis}`);
    expect(kinds).toEqual([
      "opened::provider",
      "state_changed:status:observed",
      "resolved:status:provider",
    ]);
    expect(r.events.items[1]).toMatchObject({ from: "triggered", to: "acknowledged" });
    // Resolved at the PROVIDER's time, not the later sync time.
    expect(r.events.items[2]?.atMs).toBe(NOW - HOUR);
    expect(r.stillOpen.total).toBe(0);
    // Three status writes in the window: the incident changed state more than once.
    expect(r.watch.flagged.items.map((w) => w.reason)).toEqual(["changed_state_repeatedly"]);
    // History began after the window start, and the brief says so.
    expect(codes(r)).toContain("history_begins_after_window_start");
    expect(codes(r)).not.toContain("no_incident_data");
  });

  test("an item first seen long after it opened is not an open during the window", () => {
    const d = db();
    pd(d, { id: "OLD", status: "triggered", createdAt: NOW - 40 * HOUR }, NOW - HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items.filter((e) => e.kind === "opened")).toEqual([]);
    expect(r.stillOpen.items.map((o) => o.itemId)).toEqual(["pagerduty:OLD"]);
  });

  test("a resolution with no history row is read from the provider's time", () => {
    const d = db();
    // Written by the real writer, then the history for it is removed: history begins at the upgrade.
    pd(
      d,
      { id: "R", status: "resolved", createdAt: NOW - 4 * HOUR, changedAt: NOW - 2 * HOUR },
      NOW - HOUR,
    );
    d.run("DELETE FROM item_history");
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items.map((e) => e.kind)).toEqual(["opened", "resolved"]);
    expect(codes(r)).toContain("no_history");
  });

  test("a reopened incident goes on the watch-list", () => {
    const d = db();
    pd(
      d,
      { id: "RE", status: "resolved", createdAt: NOW - 8 * HOUR, changedAt: NOW - 7 * HOUR },
      NOW - 6 * HOUR,
    );
    pd(d, { id: "RE", status: "triggered", createdAt: NOW - 8 * HOUR }, NOW - 2 * HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.watch.flagged.items[0]).toMatchObject({
      reason: "reopened",
      itemId: "pagerduty:RE",
    });
    expect(r.stillOpen.items.map((o) => o.itemId)).toEqual(["pagerduty:RE"]);
  });

  test("a JSM alert's open and close come through the real mapper", () => {
    const d = db();
    alert(d, { id: "AL1", status: "open", createdAt: NOW - 4 * HOUR }, NOW - 4 * HOUR);
    alert(d, { id: "AL1", status: "closed", createdAt: NOW - 4 * HOUR }, NOW - 2 * HOUR);
    alert(d, { id: "AL2", status: "open", createdAt: NOW - HOUR }, NOW - HOUR);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items.map((e) => `${e.source}:${e.kind}:${e.itemId}`)).toEqual([
      "jsm:opened:jira:AL1",
      "jsm:resolved:jira:AL1",
      "jsm:opened:jira:AL2",
    ]);
    expect(r.stillOpen.items.map((o) => o.itemId)).toEqual(["jira:AL2"]);
  });

  test("lists are capped, totals are not, and the cap is disclosed", () => {
    const d = db();
    for (let i = 0; i < HANDOFF_LIST_CAP + 5; i += 1) {
      pd(d, { id: `C${String(i)}`, status: "triggered", createdAt: NOW - HOUR + i }, NOW - HOUR);
    }
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.events.items).toHaveLength(HANDOFF_LIST_CAP);
    expect(r.events.total).toBe(HANDOFF_LIST_CAP + 5);
    expect(r.stillOpen.total).toBe(HANDOFF_LIST_CAP + 5);
    expect(codes(r)).toContain("lists_capped");
  });
});

describe("queryOncallHandoff: still open", () => {
  test("oldest first, with the end state of a window that ends in the past", () => {
    const d = db();
    pd(d, { id: "N", status: "triggered", createdAt: NOW - 2 * HOUR }, NOW - 2 * HOUR);
    pd(d, { id: "O", status: "triggered", createdAt: NOW - 6 * HOUR }, NOW - 6 * HOUR);
    pd(
      d,
      { id: "X", status: "resolved", createdAt: NOW - 6 * HOUR, changedAt: NOW - HOUR },
      NOW - HOUR,
    );
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.stillOpen.items.map((o) => o.itemId)).toEqual(["pagerduty:O", "pagerduty:N"]);
    // At NOW-3h, X was still open (it resolved at NOW-1h) and N had not opened.
    const past = queryOncallHandoff(d, {
      nowMs: NOW,
      sinceMs: NOW - 8 * HOUR,
      untilMs: NOW - 3 * HOUR,
      zone: "UTC",
    });
    expect(past.window.basis).toBe("explicit");
    expect(past.stillOpen.items.map((o) => o.itemId)).toEqual(["pagerduty:O", "pagerduty:X"]);
    expect(codes(past)).toContain("window_ends_in_past");
  });

  test("a resolved item with no resolution time is counted as unknown, not shown as open", () => {
    const d = db();
    pd(d, { id: "U", status: "resolved", createdAt: NOW - 6 * HOUR }, NOW - 5 * HOUR);
    const r = queryOncallHandoff(d, {
      nowMs: NOW,
      sinceMs: NOW - 8 * HOUR,
      untilMs: NOW - 3 * HOUR,
      zone: "UTC",
    });
    expect(r.stillOpen.total).toBe(0);
    expect(codes(r)).toContain("end_state_unknown");
  });
});

describe("queryOncallHandoff: the window", () => {
  test("follows the owner's current shift when the index holds one", () => {
    const d = db();
    shift(d);
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.window).toMatchObject({ basis: "own_shift", fromMs: NOW - 5 * HOUR, toMs: NOW });
    expect(r.window.reason).toContain("current on-call shift began");
    expect(r.shift.mine).toHaveLength(1);
    expect(r.shift.onCallNow[0]?.userName).toBe("Alice Ng");
  });

  test("a shift older than the limit is capped, and the reason says so", () => {
    const d = db();
    shift(d, { startMs: NOW - 30 * 86_400_000 });
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.window.fromMs).toBe(NOW - HANDOFF_MAX_SHIFT_WINDOW_MS);
    expect(r.window.reason).toContain("limit");
  });

  test("a shift that is not marked as the owner's falls back to 12 hours and says why", () => {
    const d = db();
    shift(d, { isMe: false });
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.window.basis).toBe("default");
    expect(r.window.reason).toContain("no indexed shift is marked as yours");
    expect(codes(r)).toContain("no_own_shift");
  });

  test("a Jira Service Management shift has no start, so it cannot set the window", () => {
    const d = db();
    shift(d, {
      source: "jsm",
      startMs: null,
      endMs: null,
      shift: "current",
    });
    const r = queryOncallHandoff(d, { nowMs: NOW, zone: "UTC" });
    expect(r.window.basis).toBe("default");
    expect(r.window.reason).toContain("no start time");
    expect(codes(r)).toContain("jsm_shift_untimed");
  });

  test("--since alone ends now; --until alone looks 12 hours back", () => {
    const d = db();
    const since = queryOncallHandoff(d, { nowMs: NOW, sinceMs: NOW - 2 * HOUR, zone: "UTC" });
    expect(since.window).toMatchObject({ basis: "explicit", toMs: NOW });
    const until = queryOncallHandoff(d, { nowMs: NOW, untilMs: NOW - HOUR, zone: "UTC" });
    expect(until.window.fromMs).toBe(NOW - HOUR - HANDOFF_DEFAULT_WINDOW_MS);
    expect(until.window.reason).toContain("--until");
  });
});
