import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import type { BlameSpawn } from "./_lib/blame-on-demand.ts";
import { ctxFor, freshDb, refAt } from "./testing/why.test-helpers.ts";
import { runWhy } from "./why.ts";

/**
 * The prUrl arm's fixture: the same PR + ticket + discussion shape
 * `seedWhyFixture` builds for the ref arm — a github PR referencing a linear
 * ticket, and a Slack message mentioning that ticket — but deliberately NO
 * blame row and NO filesystem-anchored commit. That absence is the point of
 * this arm: `resolvePrSubject` resolves the PR straight from the index, no
 * local checkout and no `git blame` process required.
 */
function seedPrWithTicketAndDiscussion(db: Database): void {
  const t = Date.now();

  upsertIndexedItem(db, {
    service: "linear",
    type: "issue",
    externalId: "NIM-88",
    title: "Retry backoff is wrong",
    bodyPreview: "",
    url: "https://linear.app/acme/issue/NIM-88",
    modifiedAt: t,
    syncedAt: t,
    metadata: {},
  });

  // github PR — externalId/metadata shape from github-sync.ts, same as
  // seedWhyFixture's `pr` part, but under acme/web#482 (the URL the prUrl
  // arm's tests resolve against).
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/web#482",
    title: "Fix retry backoff",
    bodyPreview: "part of NIM-88",
    url: "https://github.com/acme/web/pull/482",
    modifiedAt: t,
    syncedAt: t,
    metadata: {
      number: 482,
      repo: "acme/web",
      state: "merged",
      draft: false,
      merged: true,
    },
  });

  // Slack message mentioning the ticket — same shape as the ref arm's
  // discussion-lane fixture.
  upsertIndexedItem(db, {
    service: "slack",
    type: "message",
    externalId: "C1/1000.1",
    title: "anyone looking at NIM-88?",
    bodyPreview: "anyone looking at NIM-88?",
    modifiedAt: t,
    syncedAt: t,
    metadata: { channel: "C1" },
  });
}

describe("runWhy — the prUrl arm", () => {
  test("answers the pull_request, ticket and discussion lanes without a checkout, and spawns no blame", async () => {
    const db = freshDb();
    // Seed the PR, its ticket and its discussion exactly as the ref-arm fixtures
    // do, but DO NOT seed blame or filesystem roots — the point of this arm.
    seedPrWithTicketAndDiscussion(db);
    let spawned = 0;
    const brief = await runWhy(
      { prUrl: "https://github.com/acme/web/pull/482" },
      {
        db,
        roots: [],
        notify: () => {},
        sessionId: "why-pr-1",
        spawn: (() => {
          spawned += 1;
          return null;
        }) as unknown as BlameSpawn,
      },
    );

    expect(spawned).toBe(0);
    expect(brief.subject).toBeNull();
    expect(brief.changeSubject?.repo).toBe("acme/web");
    expect(brief.query).toEqual({ ref: "https://github.com/acme/web/pull/482", line: null });
    const lanes = new Set(brief.findings.map((f) => f.lane));
    expect(lanes.has("pull_request")).toBe(true);
    expect(lanes.has("ticket")).toBe(true);
    // The Slack message mentions the ticket, which `subDiscussion` reaches via the PR's
    // resolved ticket entity — this fixture answers discussion too, not just PR/ticket.
    expect(lanes.has("discussion")).toBe(true);
    expect(lanes.has("authorship")).toBe(false);
    expect(lanes.has("downstream")).toBe(false);
  });

  test("a miss returns a brief with a null changeSubject, not a failure", async () => {
    const db = freshDb();
    const brief = await runWhy(
      { prUrl: "https://github.com/acme/web/pull/999" },
      { db, roots: [], notify: () => {}, sessionId: "why-pr-2" },
    );
    expect(brief.kind).toBe("why");
    expect(brief.changeSubject).toBeNull();
    expect(brief.subject).toBeNull();
    expect(brief.findings).toEqual([]);
  });

  test("the ref arm leaves changeSubject absent", async () => {
    const db = freshDb();
    const brief = await runWhy({ ref: refAt(12) }, ctxFor(db));
    // NOT `"changeSubject" in brief && brief.changeSubject !== undefined` — that passes both
    // when the key is absent AND when it is present-and-`undefined`, which is exactly the
    // distinction `why.ts`'s `...(changeSubject === undefined ? {} : { changeSubject })`
    // spread exists to preserve (the repo compiles with `exactOptionalPropertyTypes`).
    expect("changeSubject" in brief).toBe(false);
  });

  test("a resolved prUrl brief carries neither the authorship-anchor nor the no-symbols gap note — the change arm never had a file/line subject to report as missing", async () => {
    const db = freshDb();
    seedPrWithTicketAndDiscussion(db);

    const brief = await runWhy(
      { prUrl: "https://github.com/acme/web/pull/482" },
      { db, roots: [], notify: () => {}, sessionId: "why-pr-3" },
    );

    expect(
      brief.gaps.some(
        (g) =>
          g.detail === "Cannot anchor authorship: no resolvable file/line subject for this ref.",
      ),
    ).toBe(false);
    expect(
      brief.gaps.some(
        (g) =>
          g.detail ===
          "No indexed code symbols for this file — enable code_index on the root and sync.",
      ),
    ).toBe(false);
  });
});

describe("runWhy — the itemUrl arm", () => {
  const ISSUE_URL = "https://acme.atlassian.net/browse/PLAT-9";

  /** A Jira issue. `upsertIndexedItem` writes the graph entity for `type: "issue"` itself. */
  function seedIssue(db: Database): void {
    const t = Date.now();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PLAT-9",
      title: "Checkout times out",
      bodyPreview: "",
      url: ISSUE_URL,
      modifiedAt: t,
      syncedAt: t,
      metadata: { number: 9 },
    });
  }

  test("names the item, and leaves the other two subjects alone", async () => {
    const db = freshDb();
    seedIssue(db);

    const brief = await runWhy(
      { itemUrl: ISSUE_URL },
      { db, roots: [], notify: () => {}, sessionId: "why-item-1" },
    );

    expect(brief.itemSubject?.title).toBe("Checkout times out");
    expect(brief.itemSubject?.service).toBe("jira");
    expect(brief.itemSubject?.type).toBe("issue");
    expect(brief.itemSubject?.number).toBe(9);
    expect(brief.itemSubject?.entityId).toBeTruthy();
    expect(brief.subject).toBeNull();
    expect("changeSubject" in brief).toBe(false);
    expect(brief.query).toEqual({ ref: ISSUE_URL, line: null });
  });

  test("a miss returns a null itemSubject, not a failure", async () => {
    const db = freshDb();
    const brief = await runWhy(
      { itemUrl: "https://acme.atlassian.net/browse/NOPE-1" },
      { db, roots: [], notify: () => {}, sessionId: "why-item-2" },
    );
    expect(brief.kind).toBe("why");
    expect(brief.itemSubject).toBeNull();
    expect(brief.subject).toBeNull();
  });

  // The bound this arm is scoped by. A Confluence page is `type: "page"`, which appears in
  // neither ITEM_LINKED_ENTITY_TYPES nor GRAPH_SYNC_BY_TYPE, so `syncGraphFromIndexedItem`
  // writes no entity for it — and every lane here answers from graph edges. Recorded as a
  // test so the exclusion reads as a decision rather than an omission someone later "fixes".
  test("an indexed page resolves by URL but has no graph entity, so it is a miss", async () => {
    const db = freshDb();
    const t = Date.now();
    const pageUrl = "https://acme.atlassian.net/wiki/spaces/ENG/pages/1/Runbook";
    upsertIndexedItem(db, {
      service: "confluence",
      type: "page",
      externalId: "1",
      title: "Checkout runbook",
      bodyPreview: "",
      url: pageUrl,
      modifiedAt: t,
      syncedAt: t,
      metadata: {},
    });

    // It really is indexed — the miss below is about the graph, not the index.
    expect(
      db.query("SELECT COUNT(*) AS n FROM item WHERE type = 'page'").get() as { n: number },
    ).toEqual({ n: 1 });

    const brief = await runWhy(
      { itemUrl: pageUrl },
      { db, roots: [], notify: () => {}, sessionId: "why-item-3" },
    );
    expect(brief.itemSubject).toBeNull();
    expect(brief.findings).toEqual([]);
  });

  test("the file/line lanes are silent on an item, not gapped", async () => {
    const db = freshDb();
    seedIssue(db);

    const brief = await runWhy(
      { itemUrl: ISSUE_URL },
      { db, roots: [], notify: () => {}, sessionId: "why-item-4" },
    );

    // Same suppression the prUrl arm gets, and for the same reason: neither question
    // ever had a file subject, so reporting one as missing would invent a gap.
    expect(
      brief.gaps.some(
        (g) =>
          g.detail === "Cannot anchor authorship: no resolvable file/line subject for this ref.",
      ),
    ).toBe(false);
    const lanes = new Set(brief.findings.map((f) => f.lane));
    expect(lanes.has("authorship")).toBe(false);
    expect(lanes.has("downstream")).toBe(false);
  });

  // The defect this arm exists to avoid. `ticketRowsForPr` joins `pe.type = 'pr'` on
  // `from_id`, so handed an issue entity it returns zero rows — without the inverse
  // traversal the item arm would ship a well-formed EMPTY brief for every issue.
  test("finds the PR that resolved the issue, walking `resolves` inward", async () => {
    const db = freshDb();
    seedIssue(db);
    const t = Date.now();
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/web#482",
      title: "Cache the checkout lookup",
      bodyPreview: "closes PLAT-9",
      url: "https://github.com/acme/web/pull/482",
      modifiedAt: t,
      syncedAt: t,
      metadata: { number: 482, repo: "acme/web" },
    });

    const issueEntity = db
      .query("SELECT id FROM graph_entity WHERE type = 'issue' AND external_id = ?")
      .get("jira:PLAT-9") as { id: string } | null;
    const prEntity = db
      .query("SELECT id FROM graph_entity WHERE type = 'pr' AND external_id = ?")
      .get("github:acme/web#482") as { id: string } | null;
    expect(issueEntity).not.toBeNull();
    expect(prEntity).not.toBeNull();
    upsertGraphRelation(db, prEntity?.id ?? "", issueEntity?.id ?? "", "resolves", t);

    const brief = await runWhy(
      { itemUrl: ISSUE_URL },
      { db, roots: [], notify: () => {}, sessionId: "why-item-6" },
    );

    const prFindings = brief.findings.filter((f) => f.lane === "pull_request");
    expect(prFindings.length).toBeGreaterThan(0);
    expect(JSON.stringify(prFindings)).toContain("482");
  });

  test("an issue is never listed as its own ticket", async () => {
    const db = freshDb();
    seedIssue(db);
    const t = Date.now();
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/web#482",
      title: "Cache the checkout lookup",
      bodyPreview: "closes PLAT-9",
      url: "https://github.com/acme/web/pull/482",
      modifiedAt: t,
      syncedAt: t,
      metadata: { number: 482, repo: "acme/web" },
    });
    const issueEntity = db
      .query("SELECT id FROM graph_entity WHERE type = 'issue' AND external_id = ?")
      .get("jira:PLAT-9") as { id: string } | null;
    const prEntity = db
      .query("SELECT id FROM graph_entity WHERE type = 'pr' AND external_id = ?")
      .get("github:acme/web#482") as { id: string } | null;
    upsertGraphRelation(db, prEntity?.id ?? "", issueEntity?.id ?? "", "resolves", t);

    const brief = await runWhy(
      { itemUrl: ISSUE_URL },
      { db, roots: [], notify: () => {}, sessionId: "why-item-7" },
    );

    // The PR was found by walking `resolves` FROM this issue, so the issue is always in
    // its own ticket list. Reporting it back would be circular.
    const ticketFindings = brief.findings.filter((f) => f.lane === "ticket");
    expect(ticketFindings.some((f) => f.entityId === issueEntity?.id)).toBe(false);
  });

  test("the ref and prUrl arms leave itemSubject absent", async () => {
    const db = freshDb();
    const refBrief = await runWhy({ ref: refAt(12) }, ctxFor(db));
    // Absent, not present-and-undefined — the same distinction the changeSubject
    // spread preserves, under `exactOptionalPropertyTypes`.
    expect("itemSubject" in refBrief).toBe(false);

    const prBrief = await runWhy(
      { prUrl: "https://github.com/acme/web/pull/482" },
      { db, roots: [], notify: () => {}, sessionId: "why-item-5" },
    );
    expect("itemSubject" in prBrief).toBe(false);
  });
});

/**
 * The regression fence for the defect this arm was designed around: a lane pinned to the
 * PR-shaped traversal answers nothing on an item and reports nothing either, so the brief
 * comes back well-formed and empty. Findings OR gaps — never neither.
 */
describe.each(["issue", "incident"] as const)("the item arm on %s", (itemType) => {
  test("produces findings or gaps, never a well-formed empty brief", async () => {
    const db = freshDb();
    const t = Date.now();
    const url = `https://example.test/${itemType}/1`;
    upsertIndexedItem(db, {
      service: itemType === "issue" ? "jira" : "pagerduty",
      type: itemType,
      externalId: `${itemType}-1`,
      title: `A ${itemType}`,
      bodyPreview: "",
      url,
      modifiedAt: t,
      syncedAt: t,
      metadata: {},
    });

    const brief = await runWhy(
      { itemUrl: url },
      { db, roots: [], notify: () => {}, sessionId: `why-matrix-${itemType}` },
    );
    expect(brief.findings.length + brief.gaps.length).toBeGreaterThan(0);
  });
});
