import { describe, expect, test } from "bun:test";
import {
  countMessageThreads,
  nonGithubMergedPrCount,
  selectActivePrs,
  selectIncidentsResponded,
  selectMergedPrs,
  selectMessages,
  selectPersonDisplayName,
  selectPersonExists,
  selectReviews,
  selectTicketsOpened,
} from "../../src/agents/standup-queries.ts";
import { gitlabMrMetadata } from "../../src/connectors/_lib/gitlab/events.ts";
import { bitbucketPrMetadata } from "../../src/connectors/bitbucket-sync.ts";
import { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import { extractPrMetadataForIndex } from "../../src/connectors/github-sync.ts";

/**
 * Against the REAL migrated schema, not a hand-written one.
 *
 * Every lane here filters on `item.author_id` or joins `graph_relation`/`graph_entity`/`person`,
 * and the `index health` row's `raw_meta` precedent is the reason this is an integration test:
 * that arm cited a column of the LEGACY `items` table that has never existed on the live `item`
 * table, and unit tests over a hand-built schema would have agreed with it. A query naming a
 * column or a table that the migrations do not produce fails HERE and nowhere else.
 */
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** ABSOLUTE bounds. `sinceMs` as an agent INPUT is a duration repo-wide; `Window` is not an input. */
const W = { fromMs: NOW - DAY, toMs: NOW };
const ME = "person-me";
const OTHER = "person-other";

type Db = ReturnType<typeof createMemoryIndexDb>;

/** An open GitHub PR's metadata from the real GitHub writer mapper. */
function openPrMeta(): Record<string, unknown> {
  return extractPrMetadataForIndex("org/web", { number: 1, state: "open", merged: false }, NOW);
}

/** A merged GitHub PR's metadata (`state: "merged"` plus `merged_at`) from the real mapper. */
function githubMergedMeta(mergedAtMs: number): Record<string, unknown> {
  return extractPrMetadataForIndex(
    "org/web",
    { number: 2, state: "closed", merged: true, merged_at: new Date(mergedAtMs).toISOString() },
    NOW,
  );
}

/** A merged GitLab MR's metadata: an `accepted` event stamps `merged_at`. */
function gitlabMergedMeta(mergedAtMs: number): Record<string, unknown> {
  return gitlabMrMetadata(
    {
      pathWithNamespace: "group/proj",
      iid: 7,
      actionName: "accepted",
      eventCreatedAt: new Date(mergedAtMs).toISOString(),
    },
    null,
  );
}

/** A merged Bitbucket PR's metadata: the API records no merge time, so none is written. */
function bitbucketMergedMeta(): Record<string, unknown> {
  return bitbucketPrMetadata(
    "ws/repo",
    { id: 3, state: "MERGED", created_on: new Date(NOW - 9 * DAY).toISOString() },
    "Ada Lovelace",
  );
}

function insertItem(
  db: Db,
  row: {
    id: string;
    service: string;
    type: string;
    title: string;
    modifiedAt: number;
    authorId: string | null;
    meta?: unknown;
    externalId?: string;
  },
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [
      row.id,
      row.service,
      row.type,
      row.externalId ?? row.id,
      row.title,
      row.modifiedAt,
      row.authorId,
      row.meta === undefined ? null : JSON.stringify(row.meta),
      NOW,
    ],
  );
}

function insertPerson(db: Db, id: string, displayName: string | null): void {
  db.run(`INSERT INTO person (id, display_name) VALUES (?, ?)`, [id, displayName]);
}

/**
 * A person → incident edge, built the way `graph-populator.ts` builds one: a `person` graph
 * entity whose `external_id` is the person id, an `incident` entity whose `external_id` is the
 * ITEM id, and a relation between them. Getting either `external_id` backwards is the mistake
 * this helper exists to make once rather than per test.
 */
function linkPersonToIncident(
  db: Db,
  opts: { personId: string; itemId: string; relation: "assigned" | "resolves" },
): void {
  const pe = `ge-person-${opts.personId}`;
  const ie = `ge-incident-${opts.itemId}`;
  // `graph_relation.type` carries a real FK to `graph_relation_type(name)`, so the type row has
  // to exist before the edge does — `graph-populator.ts` registers these at migration time.
  db.run(`INSERT OR IGNORE INTO graph_relation_type (name) VALUES (?)`, [opts.relation]);
  db.run(
    `INSERT OR IGNORE INTO graph_entity (id, type, external_id, label)
     VALUES (?, 'person', ?, ?)`,
    [pe, opts.personId, opts.personId],
  );
  db.run(
    `INSERT OR IGNORE INTO graph_entity (id, type, external_id, label)
     VALUES (?, 'incident', ?, ?)`,
    [ie, opts.itemId, opts.itemId],
  );
  // `graph_relation.id` is `INTEGER PRIMARY KEY AUTOINCREMENT` — supplying a string id here
  // is what a hand-written schema would have accepted and the real one does not.
  db.run(`INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)`, [
    pe,
    ie,
    opts.relation,
    NOW,
  ]);
}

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

  test("Slack: messages are mine only, and threads count distinct conversations", () => {
    const db = createMemoryIndexDb();
    try {
      // Two replies in one thread plus one standalone post = 3 messages across 2 threads. A
      // message count alone would report three conversations where there were two.
      insertItem(db, {
        id: "msg-a",
        service: "slack",
        type: "message",
        externalId: "C1:100.1",
        title: "reply one",
        modifiedAt: NOW - 5 * HOUR,
        authorId: ME,
        meta: { channel: "C1", thread_ts: "99.0" },
      });
      insertItem(db, {
        id: "msg-b",
        service: "slack",
        type: "message",
        externalId: "C1:100.2",
        title: "reply two",
        modifiedAt: NOW - 4 * HOUR,
        authorId: ME,
        meta: { channel: "C1", thread_ts: "99.0" },
      });
      insertItem(db, {
        id: "msg-c",
        service: "slack",
        type: "message",
        externalId: "C2:200.1",
        title: "a standalone post",
        modifiedAt: NOW - 3 * HOUR,
        authorId: ME,
        meta: { channel: "C2", thread_ts: null },
      });
      insertItem(db, {
        id: "msg-theirs",
        service: "slack",
        type: "message",
        externalId: "C1:100.9",
        title: "not mine",
        modifiedAt: NOW - 3 * HOUR,
        authorId: OTHER,
        meta: { channel: "C1", thread_ts: "99.0" },
      });

      expect(selectMessages(db, W, ME).map((r) => r.id)).toEqual(["msg-c", "msg-b", "msg-a"]);
      expect(countMessageThreads(db, W, ME)).toBe(2);
    } finally {
      db.close();
    }
  });

  test("threads: two unthreaded messages are TWO threads, not one NULL bucket", () => {
    const db = createMemoryIndexDb();
    try {
      // Keying on `thread_ts` alone collapses every top-level message into a single bucket,
      // reporting "1 thread" for a day spent posting in five different channels.
      for (const [i, ch] of ["C1", "C2", "C3"].entries()) {
        insertItem(db, {
          id: `msg-${ch}`,
          service: "slack",
          type: "message",
          externalId: `${ch}:${String(300 + i)}.0`,
          title: `post in ${ch}`,
          modifiedAt: NOW - (i + 1) * HOUR,
          authorId: ME,
          meta: { channel: ch, thread_ts: null },
        });
      }
      expect(countMessageThreads(db, W, ME)).toBe(3);
    } finally {
      db.close();
    }
  });

  test("threads: the same thread_ts in TWO channels is two threads, not one", () => {
    const db = createMemoryIndexDb();
    try {
      // A thread's identity is `(channel, thread_ts)`, not `thread_ts` alone. Keying on the bare
      // `thread_ts` collapsed these two into one — and left the two arms of the same `COALESCE`
      // inconsistent, since the unthreaded arm already carries the channel via `external_id`
      // (`<channel>:<ts>`). Slack `ts` values are microsecond timestamps so a real collision is
      // unlikely rather than impossible, and "unlikely" is not a basis for a printed number.
      for (const [i, ch] of ["C1", "C2"].entries()) {
        insertItem(db, {
          id: `msg-${ch}`,
          service: "slack",
          type: "message",
          externalId: `${ch}:${String(500 + i)}.0`,
          title: `reply in ${ch}`,
          modifiedAt: NOW - (i + 1) * HOUR,
          authorId: ME,
          meta: { channel: ch, thread_ts: "111.000000" },
        });
      }
      expect(countMessageThreads(db, W, ME)).toBe(2);
    } finally {
      db.close();
    }
  });

  test("the chat lane is Slack's: a Discord message by the owner is not selected or counted", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "msg-slack",
        service: "slack",
        type: "message",
        externalId: "C1:700.1",
        title: "slack post",
        modifiedAt: NOW - HOUR,
        authorId: ME,
        meta: { channel: "C1", thread_ts: null },
      });
      insertItem(db, {
        id: "msg-discord",
        service: "discord",
        type: "message",
        externalId: "D1:701.1",
        title: "discord post",
        modifiedAt: NOW - 2 * HOUR,
        authorId: ME,
        meta: { channel: "D1", thread_ts: null },
      });
      expect(selectMessages(db, W, ME).map((r) => r.id)).toEqual(["msg-slack"]);
      expect(countMessageThreads(db, W, ME)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("threads: two replies in ONE channel and thread are still one thread", () => {
    const db = createMemoryIndexDb();
    try {
      // The channel-qualified key must not over-count in the other direction.
      for (const [i, ts] of ["600.1", "600.2"].entries()) {
        insertItem(db, {
          id: `msg-${ts}`,
          service: "slack",
          type: "message",
          externalId: `C1:${ts}`,
          title: `reply ${ts}`,
          modifiedAt: NOW - (i + 1) * HOUR,
          authorId: ME,
          meta: { channel: "C1", thread_ts: "111.000000" },
        });
      }
      expect(countMessageThreads(db, W, ME)).toBe(1);
    } finally {
      db.close();
    }
  });

  test("person existence is distinct from having a display name", () => {
    const db = createMemoryIndexDb();
    try {
      // The distinction `identityGaps` keys on. `selectPersonDisplayName` returns null for BOTH
      // an absent row and a real row with a blank name, so it cannot carry this — and gating the
      // "no indexed person record" gap on the name printed that claim above sections an
      // unnamed-but-real person had legitimately populated.
      insertPerson(db, ME, "Ada Lovelace");
      insertPerson(db, "person-unnamed", null);
      insertPerson(db, "person-blank", "  ");
      expect(selectPersonExists(db, ME)).toBe(true);
      expect(selectPersonExists(db, "person-unnamed")).toBe(true);
      expect(selectPersonExists(db, "person-blank")).toBe(true);
      expect(selectPersonExists(db, "person-nonexistent")).toBe(false);
      // …while the NAME is null for two of those three, which is exactly why it cannot stand in.
      expect(selectPersonDisplayName(db, "person-unnamed")).toBeNull();
      expect(selectPersonDisplayName(db, "person-blank")).toBeNull();
      expect(selectPersonDisplayName(db, "person-nonexistent")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("non-GitHub merged PRs are counted for the disclosure, and GitHub's are not", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "mr-gitlab",
        service: "gitlab",
        type: "pr",
        title: "Merged MR WITH a merge timestamp",
        modifiedAt: NOW - 2 * HOUR,
        authorId: ME,
        // A1 behaviour change: formerly a hand-written `{ state: "merged" }` row that was counted
        // here. The real writer stamps `merged_at`, so it is LISTED and no longer counted.
        meta: gitlabMergedMeta(NOW - 2 * HOUR),
      });
      insertItem(db, {
        id: "pr-bitbucket-state",
        service: "bitbucket",
        type: "pr",
        title: "Merged Bitbucket PR with no merge time",
        modifiedAt: NOW - 2 * HOUR,
        authorId: ME,
        meta: bitbucketMergedMeta(),
      });
      insertItem(db, {
        id: "pr-bitbucket",
        service: "bitbucket",
        type: "pr",
        title: "Merged via boolean flag",
        modifiedAt: NOW - 2 * HOUR,
        authorId: ME,
        // Deliberately a shape no current writer produces (the pre-contract `merged` flag).
        meta: { merged: 1 },
      });
      insertItem(db, {
        id: "pr-github",
        service: "github",
        type: "pr",
        title: "GitHub merge — visible to the merged lane, so not counted here",
        modifiedAt: NOW - 2 * HOUR,
        authorId: ME,
        meta: githubMergedMeta(NOW - 2 * HOUR),
      });
      insertItem(db, {
        id: "mr-theirs",
        service: "bitbucket",
        type: "pr",
        title: "A colleague's merged PR",
        modifiedAt: NOW - 2 * HOUR,
        authorId: OTHER,
        meta: bitbucketMergedMeta(),
      });
      expect(nonGithubMergedPrCount(db, W, ME)).toBe(2);
      expect(
        selectMergedPrs(db, W, ME)
          .map((r) => r.id)
          .sort(),
      ).toEqual(["mr-gitlab", "pr-github"]);
    } finally {
      db.close();
    }
  });

  test("display name: present, blank, and absent are three distinct answers", () => {
    const db = createMemoryIndexDb();
    try {
      insertPerson(db, ME, "Ada Lovelace");
      insertPerson(db, "person-blank", "   ");
      insertPerson(db, "person-null", null);
      expect(selectPersonDisplayName(db, ME)).toBe("Ada Lovelace");
      // A whitespace-only name renders as an empty inline-code span in the brief header, which
      // reads as a bug rather than as missing data — so it is normalised to absent.
      expect(selectPersonDisplayName(db, "person-blank")).toBeNull();
      expect(selectPersonDisplayName(db, "person-null")).toBeNull();
      // No row at all: reachable via `[user] me_person_id`, which is taken verbatim.
      expect(selectPersonDisplayName(db, "person-nonexistent")).toBeNull();
    } finally {
      db.close();
    }
  });

  test("every lane returns empty for a person id nothing is attributed to", () => {
    const db = createMemoryIndexDb();
    try {
      insertItem(db, {
        id: "pr-theirs",
        service: "github",
        type: "pr",
        title: "Not mine",
        modifiedAt: NOW - HOUR,
        authorId: OTHER,
        meta: openPrMeta(),
      });
      const ghost = "person-does-not-exist";
      expect(selectActivePrs(db, W, ghost)).toEqual([]);
      expect(selectMergedPrs(db, W, ghost)).toEqual([]);
      expect(selectReviews(db, W, ghost)).toEqual([]);
      expect(selectTicketsOpened(db, W, ghost)).toEqual([]);
      expect(selectIncidentsResponded(db, W, ghost)).toEqual([]);
      expect(selectMessages(db, W, ghost)).toEqual([]);
      expect(countMessageThreads(db, W, ghost)).toBe(0);
      expect(nonGithubMergedPrCount(db, W, ghost)).toBe(0);
    } finally {
      db.close();
    }
  });

  test("the window is half-open: fromMs is included, toMs is not", () => {
    const db = createMemoryIndexDb();
    try {
      // Run daily over adjacent windows, an inclusive upper bound puts a boundary event in two
      // consecutive standups. `metrics/stats.ts` already records that as a known limit of the
      // inclusive form, which is why this follows it rather than `dora.ts`.
      insertItem(db, {
        id: "pr-at-from",
        service: "github",
        type: "pr",
        title: "Exactly at the lower bound",
        modifiedAt: W.fromMs,
        authorId: ME,
        meta: openPrMeta(),
      });
      insertItem(db, {
        id: "pr-at-to",
        service: "github",
        type: "pr",
        title: "Exactly at the upper bound",
        modifiedAt: W.toMs,
        authorId: ME,
        meta: openPrMeta(),
      });
      expect(selectActivePrs(db, W, ME).map((r) => r.id)).toEqual(["pr-at-from"]);
    } finally {
      db.close();
    }
  });
});
