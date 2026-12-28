import { describe, expect, test } from "bun:test";

import { dayRange } from "../../briefing/briefing-day.ts";
import {
  seedGoogleEvent,
  seedItem,
  seedOutlookEvent,
  setSnapshot,
} from "../../testing/briefing-fixtures.ts";
import {
  connectAll,
  db,
  HOUR,
  input,
  NOW,
  reader,
  setupBriefingDb,
} from "./briefing-build.test-helpers.ts";
import { buildMorningBriefing, CAPS, CHAT_UNAVAILABLE_TEXT } from "./briefing-build.ts";
import { ageLabel, timeLabel } from "./briefing-section-kit.ts";

setupBriefingDb();

describe("buildMorningBriefing", () => {
  test("one block per configured section, in config order; an unconfigured section runs no query", () => {
    connectAll();
    const b = buildMorningBriefing(input({ sections: ["mail", "calendar"] }));
    expect(b.sections.map((s) => s.section)).toEqual(["mail", "calendar"]);
    expect(b.kind).toBe("briefing");
    expect(b.generatedAt).toBe(new Date(NOW).toISOString());
    // A section that was not asked for runs no query: count the SQL that touches calendar rows.
    const seen: string[] = [];
    const realQuery = db.query.bind(db);
    db.query = ((sql: string) => {
      seen.push(sql);
      return realQuery(sql);
    }) as typeof db.query;
    buildMorningBriefing(input({ sections: ["mail"] }));
    expect(seen.some((q) => q.includes("type = 'event'"))).toBe(false);
    expect(seen.some((q) => q.includes("type = 'email'"))).toBe(true);
  });

  test("is pure: Date.now is never read", () => {
    connectAll();
    const real = Date.now;
    Date.now = () => {
      throw new Error("clock read");
    };
    try {
      expect(() => buildMorningBriefing(input({ readUnreadChat: reader() }))).not.toThrow();
    } finally {
      Date.now = real;
    }
  });

  test("a fully seeded index fills every section and the counts", () => {
    connectAll();
    seedGoogleEvent(
      db,
      {
        id: "g1",
        summary: "Standup",
        start: { dateTime: "2026-11-12T09:00:00Z" },
        end: { dateTime: "2026-11-12T09:30:00Z" },
        htmlLink: "https://cal.example/g1",
        attendees: [{ self: true }, { email: "a@x" }],
      },
      "UTC",
    );
    seedOutlookEvent(
      db,
      {
        id: "o1",
        subject: "Planning",
        start: { dateTime: "2026-11-12T09:15:00.0000000", timeZone: "UTC" },
        end: { dateTime: "2026-11-12T10:00:00.0000000", timeZone: "UTC" },
      },
      "UTC",
    );
    seedItem(db, {
      service: "pagerduty",
      type: "oncall_shift",
      externalId: "s1",
      title: "shift",
      modifiedAt: NOW,
      metadata: {
        source: "pagerduty",
        user_name: "Me",
        is_me: true,
        schedule_name: "Primary",
        start_ms: NOW - HOUR,
        end_ms: NOW + 9 * HOUR,
        fetched_at_ms: NOW - 60_000,
        service_ids: ["PSVC"],
        service_names: ["payments"],
      },
    });
    seedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "inc1",
      title: "Checkout 500s",
      url: "https://pd.example/inc1",
      modifiedAt: NOW,
      metadata: { status: "triggered", severity: "P1", opened_at_ms: NOW - HOUR },
    });
    seedItem(db, {
      service: "github",
      type: "pr",
      externalId: "o/r#1",
      title: "Fix cache",
      url: "https://github.com/o/r/pull/1",
      modifiedAt: NOW,
      metadata: { repo: "o/r", number: 1, state: "open", branch: "fix" },
    });
    setSnapshot(db, "github", "review_requested", ["o/r#1"], NOW);
    seedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "J-1",
      title: "Overdue bug",
      modifiedAt: NOW,
      metadata: { status_category: "todo", due_at_ms: Date.parse("2026-11-10") },
    });
    setSnapshot(db, "jira", "assigned", ["J-1"], NOW - 3 * 60_000);
    seedItem(db, {
      service: "gmail",
      type: "email",
      externalId: "m1",
      title: "Hello",
      modifiedAt: NOW - HOUR,
      metadata: { threadId: "T", labelIds: ["UNREAD"], from: "Ann <ann@x>" },
    });
    const b = buildMorningBriefing(input({ readUnreadChat: reader() }));
    expect([b.counts.staleFlags, b.counts.riskyDepPrs]).toEqual([0, 0]);
    expect(b.counts).toMatchObject({
      meetings: 2,
      onCallShifts: 1,
      incidents: 0,
      reviews: 1,
      ticketsDue: 1,
      unreadMail: 1,
      unreadChat: 1,
    });
    const byName = Object.fromEntries(b.sections.map((s) => [s.section, s]));
    expect(byName["calendar"]?.rows).toHaveLength(2);
    expect(byName["oncall"]?.rows).toHaveLength(1);
    expect(byName["incidents"]?.rows).toHaveLength(1);
    expect(byName["tickets"]?.rows).toHaveLength(1);
    expect(byName["chat"]?.notes.join(" ")).toContain("2 min to 10 min old");
    expect(b.gaps.find((g) => g.category === "missing_connector")).toBeUndefined();
    const fresh = Object.fromEntries(b.freshness.map((f) => [f.section, f.text]));
    expect(fresh["Mail"]).toBe("gmail 4 min ago, outlook 4 min ago");
    expect(fresh["Tickets"]).toContain("snapshot 3 min ago");
  });

  test("an unconnected source adds exactly one gap per section and a visible empty block", () => {
    seedItem(db, {
      service: "github",
      type: "pr",
      externalId: "x",
      title: "t",
      modifiedAt: 1,
      metadata: {},
    });
    const b = buildMorningBriefing(input({ sections: ["calendar", "mail", "tickets"] }));
    const gaps = b.gaps.filter((g) => g.category === "missing_connector");
    expect(gaps).toHaveLength(3);
    expect(b.sections.every((s) => s.emptyText?.includes("No source is connected"))).toBe(true);
    expect(b.freshness.find((f) => f.section === "Mail")?.text).toBe(
      "gmail not connected, outlook not connected",
    );
  });

  test("no resolvable person adds a missing_user_identity gap and lists every incident unmarked", () => {
    connectAll();
    seedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "i1",
      title: "Down",
      modifiedAt: NOW,
      metadata: { status: "triggered" },
    });
    const b = buildMorningBriefing(input({ selfPersonId: null, sections: ["incidents"] }));
    expect(b.gaps.some((g) => g.category === "missing_user_identity")).toBe(true);
    expect(b.counts.incidents).toBe(1);
    const row = b.sections[0]?.rows[0] ?? [];
    expect(row.some((p) => p.t === "text" && p.text.startsWith("Assigned to you"))).toBe(false);
  });

  test("an empty index adds one empty_index gap", () => {
    const b = buildMorningBriefing(input());
    expect(b.gaps.filter((g) => g.category === "empty_index")).toHaveLength(1);
  });

  test("the chat section: no reader is a Gaps line; a reader without markers is a gap; unconnected Slack is a gap", () => {
    connectAll();
    const none = buildMorningBriefing(input({ sections: ["chat"] }));
    expect(none.gaps.some((g) => g.detail === CHAT_UNAVAILABLE_TEXT)).toBe(true);
    expect(none.sections[0]?.emptyText).toContain("Not available yet");

    const noMarkers = buildMorningBriefing(
      input({
        sections: ["chat"],
        readUnreadChat: reader({
          totalThreads: 0,
          threads: [],
          channelsWithMarker: 0,
          oldestMarkerCapturedAtMs: null,
          newestMarkerCapturedAtMs: null,
        }),
      }),
    );
    expect(noMarkers.gaps.some((g) => g.detail.includes("No Slack read markers yet"))).toBe(true);

    db.run("DELETE FROM sync_state WHERE connector_id = 'slack'");
    const unconnected = buildMorningBriefing(
      input({ sections: ["chat"], readUnreadChat: reader() }),
    );
    expect(unconnected.gaps.some((g) => g.detail.includes("No chat source"))).toBe(true);
  });

  test("chat renders DMs, group DMs and channels; zero threads reads as none; no marker ages is fine", () => {
    connectAll();
    const thread = (kind: "dm" | "mpim" | "channel", name: string | null) => ({
      itemId: kind,
      channelId: "CID",
      channelName: name,
      channelKind: kind,
      threadKey: kind,
      latestTsMs: NOW,
      title: kind,
      url: null,
      unreadMessages: 1,
    });
    const b = buildMorningBriefing(
      input({
        sections: ["chat"],
        readUnreadChat: reader({
          totalThreads: 13,
          threads: [thread("dm", null), thread("mpim", null), thread("channel", null)],
          oldestMarkerCapturedAtMs: null,
          newestMarkerCapturedAtMs: null,
        }),
      }),
    );
    const text = JSON.stringify(b.sections[0]?.rows);
    expect(text).toContain('"DM"');
    expect(text).toContain("group DM");
    expect(text).toContain("#CID");
    expect(b.sections[0]?.notes).toEqual(["and 10 more"]);
    const empty = buildMorningBriefing(
      input({ sections: ["chat"], readUnreadChat: reader({ totalThreads: 0, threads: [] }) }),
    );
    expect(empty.sections[0]?.emptyText).toBe("No unread Slack threads.");
  });

  test("caps: the lists stop at their cap, say 'and N more', and the counts are pre-cap", () => {
    connectAll();
    for (let i = 0; i < 25; i++) {
      seedGoogleEvent(
        db,
        {
          id: `e${String(i)}`,
          summary: `Event ${String(i).padStart(2, "0")}`,
          start: { dateTime: `2026-11-12T${String(i % 24).padStart(2, "0")}:00:00Z` },
          end: { dateTime: `2026-11-12T${String(i % 24).padStart(2, "0")}:10:00Z` },
        },
        "UTC",
      );
    }
    const b = buildMorningBriefing(input({ sections: ["calendar"] }));
    expect(b.sections[0]?.rows).toHaveLength(CAPS.calendar);
    expect(b.sections[0]?.notes).toContain("and 5 more");
    expect(b.counts.meetings).toBe(25);
  });

  test("a 23 h day and a 25 h day build without error", () => {
    for (const [now, tz] of [
      [Date.UTC(2026, 2, 29, 12), "Europe/London"],
      [Date.UTC(2026, 9, 25, 12), "Europe/London"],
    ] as const) {
      const b = buildMorningBriefing(
        input({ nowMs: now, tz, gatewayZone: tz, sections: ["calendar"] }),
      );
      expect(b.day.endMs - b.day.startMs).toBe(dayRange(now, tz).endMs - dayRange(now, tz).startMs);
    }
  });
});

describe("labels", () => {
  test("ageLabel", () => {
    expect(ageLabel(NOW, NOW - 4 * 60_000)).toBe("4 min ago");
    expect(ageLabel(NOW, NOW - 5 * HOUR)).toBe("5 h ago");
    expect(ageLabel(NOW, NOW - 72 * HOUR)).toBe("3 d ago");
    expect(ageLabel(NOW, NOW + 1000)).toBe("0 min ago");
  });

  test("timeLabel uses the zone and caches its formatter", () => {
    expect(timeLabel(Date.UTC(2026, 6, 1, 8), "Europe/London")).toBe("09:00");
    expect(timeLabel(Date.UTC(2026, 6, 1, 8), "Europe/London")).toBe("09:00");
    expect(timeLabel(Date.UTC(2026, 6, 1, 8), "UTC")).toBe("08:00");
  });
});
