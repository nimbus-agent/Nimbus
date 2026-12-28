import { describe, expect, test } from "bun:test";

import {
  markSynced,
  seedGoogleEvent,
  seedItem,
  setSnapshot,
} from "../../testing/briefing-fixtures.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import {
  connectAll,
  db,
  HOUR,
  input,
  NOW,
  setupBriefingDb,
} from "./briefing-build.test-helpers.ts";
import { buildMorningBriefing } from "./briefing-build.ts";

setupBriefingDb();

describe("buildMorningBriefing", () => {
  test("notes for unreadable, capped and no-time calendar rows; an all-day and a day-spanning label", () => {
    connectAll();
    seedItem(db, {
      service: "apple",
      type: "event",
      externalId: "old",
      title: "Old",
      modifiedAt: 1,
      metadata: {},
    });
    seedItem(db, {
      service: "apple",
      type: "event",
      externalId: "bad",
      title: "Bad",
      modifiedAt: 2,
      metadata: {},
    });
    db.run("UPDATE item SET metadata = '{x' WHERE external_id = 'bad'");
    seedGoogleEvent(
      db,
      { id: "ad", summary: "Holiday", start: { date: "2026-11-12" }, end: { date: "2026-11-13" } },
      "UTC",
    );
    seedGoogleEvent(
      db,
      {
        id: "long",
        summary: "Overnight",
        start: { dateTime: "2026-11-11T22:00:00Z" },
        end: { dateTime: "2026-11-12T02:00:00Z" },
      },
      "UTC",
    );
    seedGoogleEvent(
      db,
      {
        id: "late",
        summary: "Late",
        start: { dateTime: "2026-11-12T23:00:00Z" },
        end: { dateTime: "2026-11-13T01:00:00Z" },
      },
      "UTC",
    );
    const b = buildMorningBriefing(input({ sections: ["calendar"] }));
    const notes = b.sections[0]?.notes.join("|") ?? "";
    expect(notes).toContain("1 events have no time recorded");
    expect(notes).toContain("1 calendar rows were unreadable");
    const rows = JSON.stringify(b.sections[0]?.rows);
    expect(rows).toContain("All day ");
    expect(rows).toContain("until 02:00");
    expect(rows).toContain("from 23:00");
  });

  test("on call: the owner's shifts are never lost to the 50-row display cap", () => {
    connectAll();
    for (let i = 0; i < 60; i += 1) {
      const me = i === 59;
      seedItem(db, {
        service: "pagerduty",
        type: "oncall_shift",
        externalId: `cap${String(i)}`,
        title: "x",
        modifiedAt: NOW,
        metadata: {
          source: "pagerduty",
          user_name: `User ${String(i).padStart(2, "0")}`,
          is_me: me,
          schedule_name: "A sched",
          start_ms: NOW - HOUR,
          end_ms: NOW + HOUR,
          fetched_at_ms: NOW - 60_000,
        },
      });
    }
    const b = buildMorningBriefing(input({ sections: ["oncall"] }));
    expect(JSON.stringify(b.sections[0]?.rows)).toContain("You are on call: ");
    expect(b.sections[0]?.emptyText).toBeNull();
  });

  test("on call: a later shift today, a binding line, a stale source and the no-data gap", () => {
    connectAll();
    const shift = (id: string, meta: Record<string, unknown>) =>
      seedItem(db, {
        service: "pagerduty",
        type: "oncall_shift",
        externalId: id,
        title: id,
        modifiedAt: NOW,
        metadata: {
          source: "pagerduty",
          user_name: "Someone",
          fetched_at_ms: NOW - 3 * HOUR,
          ...meta,
        },
      });
    shift("later", {
      is_me: true,
      policy_name_unused: 1,
      escalation_policy_name: "Policy",
      start_ms: NOW + 2 * HOUR,
      end_ms: NOW + 10 * HOUR,
      service_ids: ["PSVC"],
    });
    shift("other", {
      user_name: "Bob",
      is_me: false,
      start_ms: NOW - HOUR,
      end_ms: NOW + HOUR,
      service_ids: ["PSVC"],
    });
    shift("nextweek", { is_me: true, start_ms: NOW + 3 * 24 * HOUR, service_ids: ["PSVC"] });
    const b = buildMorningBriefing(
      input({
        sections: ["oncall"],
        serviceConfigs: [{ serviceId: "payment-service", pagerdutyServices: ["PSVC"] }],
      }),
    );
    const text = JSON.stringify(b.sections[0]?.rows);
    expect(text).toContain("You are on call from 10:30");
    expect(text).toContain("payment-service: ");
    expect(text).toContain("Bob");
    expect(b.counts.onCallShifts).toBe(1);
    expect(b.sections[0]?.notes.join(" ")).toContain("pagerduty shift data is stale");

    const none = openMemoryIndexDatabase();
    try {
      const n = buildMorningBriefing(input({ db: none, sections: ["oncall"] }));
      expect(n.gaps.some((g) => g.detail.includes("No on-call schedules"))).toBe(true);
      expect(n.freshness[0]?.text).toBe("no on-call data indexed");
      expect(n.sections[0]?.emptyText).toBe("No on-call shift for you today.");
    } finally {
      none.close();
    }
  });

  test("reviews: authored PRs show CI, an empty snapshot is not 'nothing assigned'", () => {
    connectAll();
    const empty = buildMorningBriefing(input({ sections: ["reviews"] }));
    expect(empty.sections[0]?.emptyText).toContain("or its last refresh failed");
    expect(empty.sections[0]?.notes).toContain(
      "GitHub only: GitLab and Bitbucket reviews are not tracked.",
    );

    seedItem(db, {
      service: "github",
      type: "pr",
      externalId: "o/r#2",
      title: "Mine",
      modifiedAt: NOW,
      metadata: { repo: "o/r", number: 2, state: "open" },
    });
    seedItem(db, {
      service: "github",
      type: "pr",
      externalId: "o/r#3",
      title: "Mine too",
      modifiedAt: NOW,
      metadata: { state: "open", branch: "b", repo: "o/r" },
    });
    seedItem(db, {
      service: "github_actions",
      type: "ci_run",
      externalId: "r",
      title: "ci",
      modifiedAt: NOW,
      metadata: { repo: "o/r", branch: "b", conclusion: "failure" },
    });
    setSnapshot(db, "github", "authored_open", ["o/r#2", "o/r#3"], NOW);
    const b = buildMorningBriefing(input({ sections: ["reviews"] }));
    const text = JSON.stringify(b.sections[0]?.rows);
    expect(text).toContain("CI: ");
    expect(text).toContain("failure");
    expect(text).toContain("o/r#2");
    expect(b.sections[0]?.notes.join(" ")).toContain("1 PRs have no branch recorded");
    expect(b.counts.reviews).toBe(0);
  });

  test("tickets: github due labels, 'nothing due' when rows exist, unreadable rows", () => {
    connectAll();
    seedItem(db, {
      service: "github",
      type: "issue",
      externalId: "o/r#9",
      title: "Gh issue",
      modifiedAt: NOW,
      metadata: { state: "open", due_at_ms: NOW - HOUR },
    });
    seedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "J-2",
      title: "Later",
      modifiedAt: NOW,
      metadata: { status_category: "todo", due_at_ms: Date.parse("2026-12-01") },
    });
    seedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "J-3",
      title: "Broken",
      modifiedAt: NOW,
      metadata: {},
    });
    db.run("UPDATE item SET metadata = '{x' WHERE external_id = 'J-3'");
    setSnapshot(db, "github", "assigned", ["o/r#9"], NOW);
    setSnapshot(db, "jira", "assigned", ["J-2", "J-3"], NOW);
    const b = buildMorningBriefing(input({ sections: ["tickets"] }));
    const text = JSON.stringify(b.sections[0]?.rows);
    expect(text).toContain("Overdue: ");
    expect(text).toContain("github, due 2026-11-12 07:30");
    const notes = b.sections[0]?.notes.join("|") ?? "";
    expect(notes).toContain("1 other open assigned items");
    expect(notes).toContain("1 rows were unreadable");

    db.run("DELETE FROM work_snapshot WHERE service = 'github'");
    const r2 = buildMorningBriefing(input({ sections: ["tickets"] }));
    expect(r2.sections[0]?.rows).toHaveLength(0);
    expect(r2.sections[0]?.emptyText).toBe("Nothing assigned to you is due today or overdue.");
    db.run("DELETE FROM work_snapshot");
    const r3 = buildMorningBriefing(input({ sections: ["tickets"] }));
    expect(r3.sections[0]?.emptyText).toContain("or its last refresh failed");
  });

  test("mail: Outlook notes, predate tracking, unreadable rows, the cap and thread message counts", () => {
    connectAll();
    seedItem(db, {
      service: "outlook",
      type: "email",
      externalId: "a",
      title: "Out unread",
      modifiedAt: NOW - HOUR,
      metadata: { receivedDateTime: new Date(NOW - HOUR).toISOString(), is_read: false },
    });
    seedItem(db, {
      service: "outlook",
      type: "email",
      externalId: "b",
      title: "Old",
      modifiedAt: NOW - HOUR,
      metadata: { receivedDateTime: new Date(NOW - HOUR).toISOString() },
    });
    for (const [i, id] of ["g1", "g2"].entries()) {
      seedItem(db, {
        service: "gmail",
        type: "email",
        externalId: id,
        title: `G ${id}`,
        modifiedAt: NOW - (i + 1) * HOUR,
        metadata: { threadId: "T", labelIds: ["UNREAD"], from: "Ann" },
      });
    }
    seedItem(db, {
      service: "gmail",
      type: "email",
      externalId: "bad",
      title: "Bad",
      modifiedAt: NOW,
      metadata: {},
    });
    db.run("UPDATE item SET metadata = '\"UNREAD\" {' WHERE external_id = 'bad'");
    const b = buildMorningBriefing(input({ sections: ["mail"] }));
    const notes = b.sections[0]?.notes.join("|") ?? "";
    expect(notes).toContain("counted per message");
    expect(notes).toContain("1 Outlook messages predate read tracking");
    expect(notes).toContain("1 mail rows were unreadable");
    expect(JSON.stringify(b.sections[0]?.rows)).toContain("(2 messages)");
    expect(b.counts.unreadMail).toBe(2);

    const none = openMemoryIndexDatabase();
    try {
      markSynced(none, "gmail", NOW);
      const n = buildMorningBriefing(input({ db: none, sections: ["mail"] }));
      expect(n.sections[0]?.emptyText).toBe("No unread mail from the last 7 days.");
    } finally {
      none.close();
    }
  });
});
