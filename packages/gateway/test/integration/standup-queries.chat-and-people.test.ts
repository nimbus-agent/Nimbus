// The standup queries' Slack and thread lanes, the person lookups and the window bounds.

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
import { createMemoryIndexDb } from "../../src/connectors/connector-sync-test-helpers.ts";
import {
  bitbucketMergedMeta,
  githubMergedMeta,
  gitlabMergedMeta,
  HOUR,
  insertItem,
  insertPerson,
  ME,
  NOW,
  OTHER,
  openPrMeta,
  W,
} from "./standup-queries.test-helpers.ts";

describe("standup queries against the real migrated schema", () => {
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
