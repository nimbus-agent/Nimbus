/**
 * Against the REAL migrated schema, not a hand-written one.
 *
 * Every lane here filters on `item.author_id` or joins `graph_relation`/`graph_entity`/`person`,
 * and the `index health` row's `raw_meta` precedent is the reason this is an integration test:
 * that arm cited a column of the LEGACY `items` table that has never existed on the live `item`
 * table, and unit tests over a hand-built schema would have agreed with it. A query naming a
 * column or a table that the migrations do not produce fails HERE and nowhere else.
 */

import { describe, expect, test } from "bun:test";
import {
  selectActivePrs,
  selectIncidentsResponded,
  selectMergedPrs,
  selectReviews,
  selectTicketsOpened,
} from "../../src/agents/standup-queries.ts";
import { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import {
  bitbucketMergedMeta,
  DAY,
  githubMergedMeta,
  gitlabMergedMeta,
  HOUR,
  insertItem,
  linkPersonToIncident,
  ME,
  NOW,
  OTHER,
  openPrMeta,
  W,
} from "./standup-queries.test-helpers.ts";

describe("standup queries against the real migrated schema", () => {
  test("active PRs: mine inside the window, not a colleague's and not one outside it", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "pr-mine",
        service: "github",
        type: "pr",
        title: "Mine, touched today",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: openPrMeta(),
      });
      insertItem(db, {
        id: "pr-theirs",
        service: "github",
        type: "pr",
        title: "Someone else's",
        modifiedAt: NOW - HOUR,
        authorId: OTHER,
        meta: openPrMeta(),
      });
      insertItem(db, {
        id: "pr-stale",
        service: "github",
        type: "pr",
        title: "Mine, untouched for a week",
        modifiedAt: NOW - 7 * DAY,
        authorId: ME,
        meta: openPrMeta(),
      });
      const rows = selectActivePrs(db, W, ME);
      expect(rows.map((r) => r.id)).toEqual(["pr-mine"]);
      expect(rows[0]?.timeBasis).toBe("last_touch");
    } finally {
      db.close();
    }
  });

  test("active PRs exclude a merged one on EITHER merge signal, and on both forges", () => {
    const db = createMemoryIndexDb();
    try {
      // GitHub and GitLab write `merged_at`; Bitbucket writes only `state`. The legacy `merged`
      // flag is a pre-contract shape. Testing one signal would leave merged PRs in the active list.
      insertItem(db, {
        id: "pr-merged-at",
        service: "github",
        type: "pr",
        title: "Merged, has merged_at",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: githubMergedMeta(NOW - 2 * HOUR),
      });
      insertItem(db, {
        id: "pr-state-merged",
        service: "bitbucket",
        type: "pr",
        title: "Merged, state only",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: bitbucketMergedMeta(),
      });
      insertItem(db, {
        id: "pr-gitlab-merged",
        service: "gitlab",
        type: "pr",
        title: "Merged GitLab MR",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: gitlabMergedMeta(NOW - 2 * HOUR),
      });
      insertItem(db, {
        id: "pr-merged-flag",
        service: "bitbucket",
        type: "pr",
        title: "Merged, boolean flag only",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        // Deliberately a shape no current writer produces (the pre-contract `merged` flag): the
        // reader's defensive branch for rows written before A1.
        meta: { merged: 1 },
      });
      insertItem(db, {
        id: "pr-open",
        service: "github",
        type: "pr",
        title: "Still open",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: openPrMeta(),
      });
      expect(selectActivePrs(db, W, ME).map((r) => r.id)).toEqual(["pr-open"]);
    } finally {
      db.close();
    }
  });

  test("active PRs keep a row whose metadata is absent or unparseable", () => {
    const db = createMemoryIndexDb();
    try {
      // `json_valid(NULL)` is NULL, not 0, so a naive `json_valid(...) = 0` arm would drop this
      // row entirely — an unmerged PR of mine vanishing because its connector wrote no metadata.
      insertItem(db, {
        id: "pr-null-meta",
        service: "github",
        type: "pr",
        title: "No metadata at all",
        modifiedAt: NOW - HOUR,
        authorId: ME,
      });
      db.run(
        `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
         VALUES ('pr-bad-meta', 'github', 'pr', 'pr-bad-meta', 'Broken metadata', NULL, ?, ?, 'not json', ?)`,
        [NOW - HOUR, ME, NOW],
      );
      expect(
        selectActivePrs(db, W, ME)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["pr-bad-meta", "pr-null-meta"]);
    } finally {
      db.close();
    }
  });

  test("merged PRs window on metadata.merged_at, not on modified_at", () => {
    const db = createMemoryIndexDb();
    try {
      // The load-bearing case. This PR was MERGED eight days ago and TOUCHED an hour ago (a
      // comment bumps `modified_at`). A standup keyed on the column would report it as today's
      // work; keyed on the event field it is correctly absent.
      insertItem(db, {
        id: "pr-old-merge",
        service: "github",
        type: "pr",
        title: "Merged last week, commented today",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: githubMergedMeta(NOW - 8 * DAY),
      });
      insertItem(db, {
        id: "pr-fresh-merge",
        service: "github",
        type: "pr",
        title: "Merged this morning",
        modifiedAt: NOW - 30 * 60_000,
        authorId: ME,
        meta: githubMergedMeta(NOW - 3 * HOUR),
      });
      const rows = selectMergedPrs(db, W, ME);
      expect(rows.map((r) => r.id)).toEqual(["pr-fresh-merge"]);
      expect(rows[0]?.atMs).toBe(NOW - 3 * HOUR);
      expect(rows[0]?.timeBasis).toBe("event_field");
    } finally {
      db.close();
    }
  });

  test("merged PRs reject a STRING merged_at that SQLite would compare as in-window", () => {
    const db = createMemoryIndexDb();
    try {
      // SQLite orders every text value above every number, so `json_extract(...) >= fromMs`
      // passes for an ISO string and the row would be admitted with `atMs` set to a string.
      // The TypeScript re-check is the only thing that rejects it.
      insertItem(db, {
        id: "pr-string-merge",
        service: "github",
        type: "pr",
        title: "merged_at is an ISO string",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        // Deliberately a shape no writer produces: `merged_at` as an ISO string, not epoch ms.
        meta: { state: "closed", merged_at: "2026-09-11T00:00:00Z" },
      });
      expect(selectMergedPrs(db, W, ME)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("reviews come from the review ITEM and are event_column, not last_touch", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "rev-1",
        service: "github",
        type: "review",
        title: "Review on org/web#12",
        modifiedAt: NOW - 4 * HOUR,
        authorId: ME,
      });
      insertItem(db, {
        id: "rev-theirs",
        service: "github",
        type: "review",
        title: "Review by a colleague",
        modifiedAt: NOW - 4 * HOUR,
        authorId: OTHER,
      });
      const rows = selectReviews(db, W, ME);
      expect(rows.map((r) => r.id)).toEqual(["rev-1"]);
      expect(rows[0]?.timeBasis).toBe("event_column");
    } finally {
      db.close();
    }
  });

  test("tickets opened window on created_at_ms, written by BOTH ticket connectors", () => {
    const db = createMemoryIndexDb();
    try {
      // `jira-sync.ts` writes `created_at_ms` from `fields.created`; `linear-sync.ts` from
      // `createdAt`. Both are covered because a lane that worked for only one would report half
      // a day's tickets with nothing saying so.
      insertItem(db, {
        id: "JIRA-1",
        service: "jira",
        type: "issue",
        title: "Opened today (jira)",
        modifiedAt: NOW - 10 * HOUR,
        authorId: ME,
        meta: { created_at_ms: NOW - 5 * HOUR, status: "To Do" },
      });
      insertItem(db, {
        id: "LIN-1",
        service: "linear",
        type: "issue",
        title: "Opened today (linear)",
        modifiedAt: NOW - 10 * HOUR,
        authorId: ME,
        meta: { created_at_ms: NOW - 6 * HOUR },
      });
      insertItem(db, {
        id: "JIRA-OLD",
        service: "jira",
        type: "issue",
        title: "Opened a month ago, commented today",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: { created_at_ms: NOW - 30 * DAY },
      });
      const rows = selectTicketsOpened(db, W, ME);
      expect(rows.map((r) => r.id)).toEqual(["JIRA-1", "LIN-1"]);
      expect(rows.every((r) => r.timeBasis === "event_field")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("incidents: both edge types count, and one incident carrying both is listed ONCE", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "inc-both",
        service: "pagerduty",
        type: "incident",
        title: "Assigned to me and resolved by me",
        modifiedAt: NOW - 2 * HOUR,
        authorId: null,
        meta: { status: "resolved" },
      });
      insertItem(db, {
        id: "inc-assigned",
        service: "pagerduty",
        type: "incident",
        title: "Only assigned",
        modifiedAt: NOW - 3 * HOUR,
        authorId: null,
        meta: { status: "triggered" },
      });
      insertItem(db, {
        id: "inc-theirs",
        service: "pagerduty",
        type: "incident",
        title: "A colleague's",
        modifiedAt: NOW - 3 * HOUR,
        authorId: null,
        meta: { status: "resolved" },
      });
      linkPersonToIncident(db, {
        personId: ME,
        itemId: "inc-both",
        relation: "assigned",
      });
      linkPersonToIncident(db, {
        personId: ME,
        itemId: "inc-both",
        relation: "resolves",
      });
      linkPersonToIncident(db, {
        personId: ME,
        itemId: "inc-assigned",
        relation: "assigned",
      });
      linkPersonToIncident(db, {
        personId: OTHER,
        itemId: "inc-theirs",
        relation: "resolves",
      });

      const rows = selectIncidentsResponded(db, W, ME);
      // Newest first. `inc-both` must appear exactly once despite carrying two edges — without
      // the DISTINCT it is listed twice and every count downstream is inflated.
      expect(rows.map((r) => r.id)).toEqual(["inc-both", "inc-assigned"]);
      expect(rows.every((r) => r.timeBasis === "last_touch")).toBe(true);
    } finally {
      db.close();
    }
  });
});
