/**
 * monday.com rows, written by the real sync, through every reader of "my work": the briefing, the
 * deadline notices, the on-call handoff's due list and the standup.
 */

import { describe, expect, test } from "bun:test";
import { buildMorningBriefing } from "../agents/_lib/briefing-build.ts";
import { selectTickets } from "../agents/_lib/briefing-queries.ts";
import { buildStandupBrief } from "../agents/standup.ts";
import { dayRange } from "../briefing/briefing-day.ts";
import { createBriefingStore } from "../briefing/briefing-store.ts";
import { scanDeadlines } from "../briefing/deadline-scan.ts";
import {
  board,
  DUE_COLUMN,
  FakeMonday,
  HOUR,
  item,
  mondayHarness,
  owners,
} from "../connectors/testing/monday-sync.test-helpers.ts";
import { readDue } from "../index/oncall-handoff-query/deploys-and-due.ts";

/** 10:00 UTC on 2026-12-01: 02:00 in Los Angeles, 19:00 in Tokyo. */
const NOW = Date.UTC(2026, 11, 1, 10);
const ZONES = ["America/Los_Angeles", "UTC", "Asia/Tokyo"] as const;

const due = (value: string) => ({ id: DUE_COLUMN.id, type: "date", value });

async function harness() {
  const mineDue = (id: string, value: string) =>
    item(id, NOW - 48 * HOUR, { name: `Item ${id}`, values: [owners("42"), due(value)] });
  const h = mondayHarness(
    new FakeMonday([
      board("1", [
        // A day: it ends at each zone's own midnight.
        mineDue("day", '{"date":"2026-12-01"}'),
        // A moment: 20:00 UTC is the same in every zone.
        mineDue("moment", '{"date":"2026-12-01","time":"20:00:00"}'),
      ]),
    ]),
  );
  h.clock.now = NOW - 30 * HOUR;
  await h.run(null);
  // What the scheduler records after a run: the briefing reads monday.com as connected.
  h.db.run("INSERT INTO sync_state (connector_id, last_sync_at) VALUES ('monday', ?)", [NOW]);
  return h;
}

const DAY_END: Record<(typeof ZONES)[number], number> = {
  "America/Los_Angeles": Date.UTC(2026, 11, 2, 8),
  UTC: Date.UTC(2026, 11, 2),
  "Asia/Tokyo": Date.UTC(2026, 11, 1, 15),
};
const MOMENT = Date.UTC(2026, 11, 1, 20);

describe("monday.com rows in the readers of my work", () => {
  test.each(ZONES)("the briefing places a day and a moment, in %s", async (tz) => {
    const h = await harness();
    const tickets = selectTickets(h.db, tz, dayRange(NOW, tz), NOW);
    const shown = [...tickets.overdue, ...tickets.today].map((t) => [
      t.itemId,
      t.dueKind,
      t.dueInstantMs,
    ]);
    const day = ["monday:day", "date", DAY_END[tz]];
    const moment = ["monday:moment", "instant", MOMENT];
    // In Tokyo it is 19:00 on the 1st: the moment is tomorrow there, so only the day is due today.
    expect(shown).toEqual(tz === "Asia/Tokyo" ? [day] : [moment, day]);
  });

  test("the briefing prints the date of a day and the time of a moment", async () => {
    const h = await harness();
    const brief = JSON.stringify(
      buildMorningBriefing({
        db: h.db,
        nowMs: NOW,
        tz: "America/Los_Angeles",
        gatewayZone: "UTC",
        sections: ["tickets"],
        selfPersonId: "me",
        serviceConfigs: [],
        staleAfterDays: 30,
      }),
    );
    expect(brief).toContain(" - monday, due 2026-12-01 12:00");
    expect(brief).toContain(' - monday, due 2026-12-01"');
  });

  test.each(ZONES)("the on-call handoff lists both as due, in %s", async (tz) => {
    const h = await harness();
    const window = { fromMs: NOW - 8 * HOUR, toMs: NOW, basis: "default", reason: "r" };
    const found = readDue(h.db, window as never, tz);
    expect(found.due.map((d) => [d.service, d.itemId, d.dueMs])).toEqual(
      [
        ["monday", "monday:day", DAY_END[tz]],
        ["monday", "monday:moment", MOMENT],
      ].sort((a, b) => Number(a[2]) - Number(b[2])),
    );
  });

  test.each(ZONES)("a deadline notice follows the due kind, in %s", async (tz) => {
    const h = await harness();
    const scan = await scanDeadlines({
      db: h.db,
      store: createBriefingStore(h.db),
      nowMs: NOW,
      tz,
      cfg: { leadHours: 12, quietHours: 24 },
      toast: () => Promise.resolve("delivered" as const),
    });
    const noticed = (
      h.db.query("SELECT item_id FROM deadline_notice ORDER BY item_id").all() as {
        item_id: string;
      }[]
    ).map((r) => r.item_id);
    // The moment is 10 hours off everywhere; the day ends 22, 14 or 5 hours from now.
    expect(noticed).toEqual(
      tz === "Asia/Tokyo" ? ["monday:day", "monday:moment"] : ["monday:moment"],
    );
    expect(scan.noticed).toBe(noticed.length);
  });

  test("the standup lists an item its creator opened in the window", async () => {
    const h = await harness();
    const author = h.db
      .query("SELECT author_id AS id FROM item WHERE external_id = 'day'")
      .get() as {
      id: string;
    };
    const brief = buildStandupBrief({
      db: h.db,
      nowMs: NOW,
      lookbackMs: 72 * HOUR,
      identity: { personId: author.id, source: "config", displayName: "Me", personRowExists: true },
      startedAtMs: 0,
    } as never);
    expect(JSON.stringify(brief)).toContain("Item day");
  });
});
