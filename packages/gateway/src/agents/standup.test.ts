import { describe, expect, test } from "bun:test";
import { markSynced } from "../testing/briefing-fixtures.ts";
import { STANDUP_CATEGORY_CAP } from "./standup.ts";
import {
  bitbucketMergedMeta,
  build,
  emptyDb,
  githubMergedMeta,
  gitlabMergedMeta,
  HOUR,
  identity,
  insertItem,
  ME,
  NOW,
  openPrMeta,
} from "./testing/standup.test-helpers.ts";

describe("buildStandupBrief", () => {
  test("says when Azure DevOps tickets may be missing", () => {
    const db = emptyDb();
    try {
      markSynced(db, "azure_devops", NOW);
      const said = build({ db }).gaps.filter((g) => g.detail.startsWith("Azure DevOps: "));
      expect(said).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("an empty index yields zero counts and a brief, not an error", () => {
    const db = emptyDb();
    try {
      const b = build({ db });
      expect(b.kind).toBe("standup");
      expect(b.counts).toEqual({
        prsActive: 0,
        prsMerged: 0,
        reviews: 0,
        reviewedPrs: 0,
        ticketsOpened: 0,
        incidents: 0,
        messages: 0,
      });
      expect(b.threadCount).toBe(0);
      expect(b.approximateCount).toBe(0);
      expect(b.truncatedCount).toBe(0);
    } finally {
      db.close();
    }
  });

  test("query.sinceMs is the ABSOLUTE cutoff, converted from the lookback duration", () => {
    const db = emptyDb();
    try {
      const b = build({ db, lookbackMs: 6 * HOUR });
      // If the duration ever reached SQL unconverted, `created_at_ms >= 21600000` would be
      // January 1970 and every lane would return the whole index as today's work.
      expect(b.query.sinceMs).toBe(NOW - 6 * HOUR);
      expect(b.query.nowMs).toBe(NOW);
    } finally {
      db.close();
    }
  });

  test("latencyMs is measured after the lanes run, so it is never a fabricated ~0", () => {
    const db = emptyDb();
    try {
      // `changelog` shipped a `latencyMs: Date.now() - started` in the CALLER's object literal,
      // which is evaluated before the function body and published ~0 ms in the rendered footer.
      // Asserting non-negative + finite is the strongest claim available without a fake clock;
      // the shape that prevents the defect is `startedAtMs` being an ORIGIN, not a duration.
      const b = build({ db });
      expect(Number.isFinite(b.latencyMs)).toBe(true);
      expect(b.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      db.close();
    }
  });

  test("counts are TRUE pre-cap totals while entry lists are capped", () => {
    const db = emptyDb();
    try {
      const over = STANDUP_CATEGORY_CAP + 11;
      for (let i = 0; i < over; i++) {
        insertItem(db, {
          id: `msg-${String(i).padStart(3, "0")}`,
          type: "message",
          service: "slack",
          externalId: `C1:${String(1000 + i)}.0`,
          modifiedAt: NOW - HOUR - i,
          meta: { channel: "C1", thread_ts: null },
        });
      }
      const b = build({ db });
      // The difference between these two IS the point: a count that quietly meant "shown" would
      // reach the synthesis prompt as authoritative and become prose claiming 50 messages when 61
      // were posted.
      expect(b.counts.messages).toBe(over);
      expect(b.messages).toHaveLength(STANDUP_CATEGORY_CAP);
      expect(b.truncatedCount).toBe(11);
    } finally {
      db.close();
    }
  });

  test("approximateCount counts last_touch rows only, never event_column ones", () => {
    const db = emptyDb();
    try {
      // One active PR (last_touch) + one review and one Slack message (event_column). Only the
      // PR can sit in the wrong window, so only it may be counted — otherwise the disclosure's
      // number would include entries its warning does not apply to.
      insertItem(db, { id: "pr-1", type: "pr", meta: openPrMeta() });
      insertItem(db, { id: "rev-1", type: "review" });
      insertItem(db, {
        id: "msg-1",
        type: "message",
        service: "slack",
        externalId: "C1:1.0",
        meta: { channel: "C1", thread_ts: null },
      });
      const b = build({ db });
      expect(b.counts.prsActive).toBe(1);
      expect(b.counts.reviews).toBe(1);
      expect(b.counts.messages).toBe(1);
      expect(b.approximateCount).toBe(1);
    } finally {
      db.close();
    }
  });

  test("approximateCount is on the PRE-cap basis, like counts", () => {
    const db = emptyDb();
    try {
      const over = STANDUP_CATEGORY_CAP + 5;
      for (let i = 0; i < over; i++) {
        insertItem(db, {
          id: `pr-${String(i).padStart(3, "0")}`,
          type: "pr",
          modifiedAt: NOW - HOUR - i,
          meta: openPrMeta(),
        });
      }
      const b = build({ db });
      // Counting only the LISTED rows would make the time-basis disclosure quietly mean "of the
      // entries shown", putting it on a different basis from `counts` in the same brief.
      expect(b.approximateCount).toBe(over);
      expect(b.prsActive).toHaveLength(STANDUP_CATEGORY_CAP);
    } finally {
      db.close();
    }
  });

  test("the two substrate gaps are UNCONDITIONAL, present even on an empty day", () => {
    const db = emptyDb();
    try {
      const details = build({ db }).gaps.map((g) => g.detail);
      // `ownership`'s standing-disclaimer precedent: a conditional note is absent exactly when
      // the reader needs it. A standup with no deploy line must say that means "not indexed".
      expect(details.some((d) => d.includes("Deployments you triggered are absent"))).toBe(true);
      expect(details.some((d) => d.includes("Tickets you moved or commented on"))).toBe(true);
      expect(details.some((d) => d.includes("attributed through the single indexed person"))).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  test("the review/message time-basis gap appears only when those lanes have entries", () => {
    const db = emptyDb();
    try {
      const anchor = "Reviews and Slack messages are placed by";
      expect(build({ db }).gaps.some((g) => g.detail.includes(anchor))).toBe(false);
      insertItem(db, { id: "rev-1", type: "review" });
      expect(build({ db }).gaps.some((g) => g.detail.includes(anchor))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a merged GitLab MR carrying merged_at is listed under merged, not counted as invisible", () => {
    // A1 behaviour change: this fixture used to be a hand-written `{ state: "merged" }` GitLab
    // row (counted in the unlisted non-GitHub tally). The real writer stamps `merged_at` from the
    // `accepted` event, so the MR is LISTED and no gap is raised.
    const db = emptyDb();
    try {
      insertItem(db, {
        id: "mr-1",
        type: "pr",
        service: "gitlab",
        modifiedAt: NOW - 2 * HOUR,
        meta: gitlabMergedMeta(NOW - 2 * HOUR),
      });
      const b = build({ db });
      expect(b.nonGithubMergedPrs).toBe(0);
      expect(b.prsMerged.map((r) => r.id)).toEqual(["mr-1"]);
      expect(b.prsActive).toEqual([]);
      expect(b.gaps.some((g) => g.detail.includes("non-GitHub forge"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a non-GitHub merged PR is counted and disclosed, and the note says it is an estimate", () => {
    const db = emptyDb();
    try {
      // Bitbucket is the writer that really produces a merged row with no `merged_at`.
      insertItem(db, {
        id: "mr-1",
        type: "pr",
        service: "bitbucket",
        meta: bitbucketMergedMeta(),
      });
      const b = build({ db });
      expect(b.nonGithubMergedPrs).toBe(1);
      const gap = b.gaps.find((g) => g.detail.includes("non-GitHub forge"));
      expect(gap).toBeDefined();
      // The count is itself windowed on `modified_at`, so presenting it beside event-windowed
      // numbers without saying so would read as the same kind of figure.
      expect(gap?.detail).toContain("estimate");
      // And it must not also appear as an ACTIVE PR — it is merged.
      expect(b.counts.prsActive).toBe(0);
    } finally {
      db.close();
    }
  });

  test("forge brief: lists the GitLab MR, reports the Bitbucket PR in the gaps", () => {
    const db = emptyDb();
    try {
      insertItem(db, {
        id: "gitlab-mr",
        type: "pr",
        service: "gitlab",
        title: "GitLab MR",
        modifiedAt: NOW - 2 * HOUR,
        meta: gitlabMergedMeta(NOW - 2 * HOUR),
      });
      insertItem(db, {
        id: "bb-pr",
        type: "pr",
        service: "bitbucket",
        title: "Bitbucket PR",
        modifiedAt: NOW - 3 * HOUR,
        meta: bitbucketMergedMeta(),
      });
      const b = build({ db });
      expect(b.prsMerged.map((r) => r.title)).toEqual(["GitLab MR"]);
      expect(b.counts.prsMerged).toBe(1);
      expect(b.nonGithubMergedPrs).toBe(1);
      const gap = b.gaps.find((g) => g.detail.includes("non-GitHub forge"));
      expect(gap).toBeDefined();
      expect(gap?.remediation).toContain("incomplete_merge_data");
    } finally {
      db.close();
    }
  });

  test("an identity naming no person row gets its own gap explaining the empty brief", () => {
    const db = emptyDb();
    try {
      const b = build({
        db,
        identity: identity({ displayName: null, personRowExists: false, source: "override" }),
      });
      const gap = b.gaps.find((g) => g.detail.includes("No indexed person record"));
      expect(gap).toBeDefined();
      expect(gap?.detail).toContain(ME);
      // Remediation is source-specific: the owner wrote this id, so finding the right one is the
      // action — not "check your connectors have synced".
      expect(gap?.remediation).toContain("`[user] me_person_id` in nimbus.toml names nobody");
    } finally {
      db.close();
    }
  });

  test("an UNNAMED but REAL person gets no 'no record' gap — the lanes work fine", () => {
    const db = emptyDb();
    try {
      // `person.display_name` is nullable and `person-store.ts` permits a row with no name, so a
      // null name means either "no such person" OR "a person nobody named". Keying this gap on
      // the NAME printed "every section below is empty because nothing can match it" directly
      // above sections that had legitimately populated — a disclosure that is wrong, which this
      // brief's own rules rank as worse than one that is absent.
      insertItem(db, { id: "pr-1", type: "pr", meta: openPrMeta() });
      const b = build({
        db,
        identity: identity({ displayName: null, personRowExists: true }),
      });
      expect(b.counts.prsActive).toBe(1);
      expect(b.gaps.some((g) => g.detail.includes("No indexed person record"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a MISSING person row still gets the gap, even with a name somehow present", () => {
    const db = emptyDb();
    try {
      // The inverse, pinning that the gap keys on existence and nothing else.
      const b = build({
        db,
        identity: identity({ displayName: "Ada Lovelace", personRowExists: false }),
      });
      expect(b.gaps.some((g) => g.detail.includes("No indexed person record"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("an OS-username resolution is disclosed as a heuristic that can hit a colleague", () => {
    const db = emptyDb();
    try {
      const b = build({ db, identity: identity({ source: "os" }) });
      expect(b.gaps.some((g) => g.detail.includes("operating-system username"))).toBe(true);
      // A git-resolved identity makes no such claim.
      const git = build({ db, identity: identity({ source: "git" }) });
      expect(git.gaps.some((g) => g.detail.includes("operating-system username"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a merged PR appears under merged and NOT under active, exactly once", () => {
    const db = emptyDb();
    try {
      insertItem(db, {
        id: "pr-merged",
        type: "pr",
        meta: githubMergedMeta(NOW - 2 * HOUR),
      });
      const b = build({ db });
      expect(b.prsMerged.map((r) => r.id)).toEqual(["pr-merged"]);
      expect(b.prsActive).toEqual([]);
    } finally {
      db.close();
    }
  });
});
