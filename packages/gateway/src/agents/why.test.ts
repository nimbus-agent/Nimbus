import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import { ctxFor, freshDb, ROOT, refAt, seedWhyFixture } from "./testing/why.test-helpers.ts";
import { runWhy } from "./why.ts";

describe("runWhy", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d !== undefined) {
        await fs.rm(d, { recursive: true, force: true });
      }
    }
  });

  test("authorship lane: blame row → author + commit subject finding", async () => {
    const db = freshDb();
    seedWhyFixture(db, { commit: true, blame: { lineNo: 42 } });

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const authorship = brief.findings.filter((f) => f.lane === "authorship");
    expect(authorship).toHaveLength(1);
    expect(authorship[0]?.title).toContain("alice");
    expect(authorship[0]?.detail).toBe("Fix retry backoff");
    expect(authorship[0]?.occurredAt).toBe(1_700_000_000_000);
    expect(authorship[0]?.entityId).not.toBeNull();
  });

  test("pull_request lane: merged_as reverse walk finds the PR by SHA portion", async () => {
    const db = freshDb();
    seedWhyFixture(db, { pr: true, blame: { lineNo: 42 } });

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const prFindings = brief.findings.filter((f) => f.lane === "pull_request");
    expect(prFindings).toHaveLength(1);
    expect(prFindings[0]?.title).toContain("412");
    expect(prFindings[0]?.url).toBe("https://github.com/acme/app/pull/412");
    expect(
      brief.gaps.some(
        (g) => g.category === "missing_relation_emit" && g.detail.includes("reviewed"),
      ),
    ).toBe(true);

    // C-1: the zero-edge `reviewed` gap note must not claim the populator
    // fails to emit `reviewed` (it does, since `syncReviewGraph` shipped),
    // and must not tell the user to run a `nimbus index backfill` command
    // that does not exist anywhere in the shipped CLI.
    const reviewedGap = brief.gaps.find(
      (g) => g.category === "missing_relation_emit" && g.detail.includes("reviewed"),
    );
    expect(reviewedGap).toBeDefined();
    expect(reviewedGap?.detail).not.toMatch(/not yet emitted by the graph populator/);
    // The check finds only that no reviewer link exists; it does not know that no review is indexed.
    expect(reviewedGap?.detail).toContain("either no review is indexed, or");
    expect(reviewedGap?.detail).not.toContain("has not indexed any review");
    for (const g of brief.gaps) {
      expect(g.detail).not.toMatch(/index backfill/);
      expect(g.remediation ?? "").not.toMatch(/index backfill/);
    }
  });

  test("the pull_request lane names reviewers when reviewed edges exist", async () => {
    const db = freshDb();
    seedWhyFixture(db, { commit: true, issue: true, pr: true, blame: { lineNo: 12 } });
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:reviewer", "Reviewer"]);

    upsertIndexedItem(db, {
      service: "github",
      type: "review",
      externalId: "acme/app#412#review-500",
      title: "Review on acme/app#412",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId: "person:reviewer",
      metadata: { repo: "acme/app", pr_number: 412 },
    });

    const brief = await runWhy({ ref: refAt(12) }, ctxFor(db));
    const prFinding = brief.findings.find((f) => f.lane === "pull_request");

    expect(prFinding?.detail).toContain("Reviewed by");
    expect(brief.gaps.some((g) => g.detail.includes("`reviewed`"))).toBe(false);
  });

  test("I-5: a reviewer list beyond the display limit names the cut instead of silently truncating", async () => {
    const db = freshDb();
    seedWhyFixture(db, { commit: true, issue: true, pr: true, blame: { lineNo: 12 } });
    const now = Date.now();

    // 6 reviewers — one past the 5-reviewer display limit.
    for (let i = 1; i <= 6; i++) {
      const personId = `person:reviewer-${String(i)}`;
      db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", [personId, `R${String(i)}`]);
      upsertIndexedItem(db, {
        service: "github",
        type: "review",
        externalId: `acme/app#412#review-${String(500 + i)}`,
        title: "Review on acme/app#412",
        bodyPreview: "",
        modifiedAt: now,
        syncedAt: now,
        authorId: personId,
        metadata: { repo: "acme/app", pr_number: 412 },
      });
    }

    const brief = await runWhy({ ref: refAt(12) }, ctxFor(db));
    const prFinding = brief.findings.find((f) => f.lane === "pull_request");

    expect(prFinding?.detail).toContain("Reviewed by");
    // The cut is named, not silent: exactly 5 reviewers are listed by name,
    // and the overflow count (1) is stated explicitly.
    expect(prFinding?.detail).toContain("R1, R2, R3, R4, R5, and 1 more");
  });

  test("pull_request lane: a reviewed edge that exists but doesn't resolve still yields a gap note, not silence", async () => {
    const db = freshDb();
    seedWhyFixture(db, { pr: true, blame: { lineNo: 42 } });

    // A `reviewed` edge exists in the graph, but it targets a `pr`
    // graph_entity with NO backing `item` row — the partial-join failure the
    // old `detectMissingRelationEmit`-only probe couldn't see. It does not
    // reference this PR at all, so the reviewer query for THIS PR also finds
    // nothing: exactly the "silently empty AND no gap note" regression.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      [
        "ge:person:orphan-reviewer",
        "person",
        "person:orphan-reviewer",
        "Orphan Reviewer",
        "github",
      ],
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:pr:orphan", "pr", "github:pr:orphan", "Orphan PR", "github"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:person:orphan-reviewer",
      "ge:pr:orphan",
      "reviewed",
      Date.now(),
    ]);

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const prFinding = brief.findings.find((f) => f.lane === "pull_request");
    expect(prFinding?.detail).not.toContain("Reviewed by");

    const reviewedGap = brief.gaps.find(
      (g) => g.category === "missing_relation_emit" && g.detail.includes("reviewed"),
    );
    expect(reviewedGap).toBeDefined();
    // Distinct from the "no `reviewed` edges at all" gap's detail — proves
    // this is the resolution-aware branch, not the pre-existing zero-edges
    // check (which a bare "edges exist / don't exist" probe would also pass
    // for the zero-edges case, proving nothing about state (b)).
    expect(reviewedGap?.detail).toContain("none with a pull request and a reviewer");
  });

  test("pull_request lane: a per-PR reviewed edge that doesn't resolve still yields a gap note even when a DIFFERENT PR's reviewed edge resolves cleanly", async () => {
    const db = freshDb();
    const t = Date.now();

    // PR A — from the shared fixture, healthy: a `reviewed` edge that
    // resolves cleanly (real person row + real reviewer graph_entity).
    seedWhyFixture(db, { pr: true, blame: { lineNo: 42 } });
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", [
      "person:reviewer-a",
      "Reviewer A",
    ]);
    upsertIndexedItem(db, {
      service: "github",
      type: "review",
      externalId: "acme/app#412#review-1",
      title: "Review on acme/app#412",
      bodyPreview: "",
      modifiedAt: t,
      syncedAt: t,
      authorId: "person:reviewer-a",
      metadata: { repo: "acme/app", pr_number: 412 },
    });

    // PR B — a second, REAL pr item constructed the same way the fixture
    // builds PR A (not a hand-rolled graph_entity row), merged via a
    // distinct commit SHA and blamed at a distinct line so this `why`
    // invocation resolves to PR B, not PR A.
    const SHA_B = "b2c3d4e5f60718293a4b5c6d7e8f9012345678a1";
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/app#413",
      title: "Second PR",
      bodyPreview: "",
      url: "https://github.com/acme/app/pull/413",
      modifiedAt: t,
      syncedAt: t,
      metadata: {
        number: 413,
        repo: "acme/app",
        state: "merged",
        draft: false,
        merged: true,
        merge_commit_sha: SHA_B,
      },
    });
    upsertBlameLines(db, ROOT, "src/retry.ts", [
      {
        lineNo: 99,
        commitSha: SHA_B,
        authorName: "bob",
        authorEmail: "bob@example.com",
        authorTimeMs: 1_700_000_000_000,
      },
    ]);

    // PR B's `reviewed` edge is broken: its `from_id` resolves to a real
    // graph_entity row (satisfying the FK), but NOT one of type `person` —
    // "no matching person graph_entity" — so it can never resolve through
    // the join the reviewer query (and the probe) both use.
    const prBRow = db
      .query("SELECT id FROM graph_entity WHERE type = 'pr' AND external_id = ?")
      .get("github:acme/app#413") as { id: string };
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:not-a-person", "ghost", "ghost:not-a-person", "Not A Person", "github"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:not-a-person",
      prBRow.id,
      "reviewed",
      t,
    ]);

    const brief = await runWhy({ ref: refAt(99) }, ctxFor(db));

    const prFinding = brief.findings.find((f) => f.lane === "pull_request");
    expect(prFinding?.title).toContain("413");
    expect(prFinding?.detail).not.toContain("Reviewed by");

    // The bug this test guards against: an UNSCOPED probe finds PR A's
    // healthy `reviewed` edge and reports "all clear" globally, silencing
    // the gap note for PR B even though PR B's own reviewers never resolve.
    const reviewedGap = brief.gaps.find(
      (g) => g.category === "missing_relation_emit" && g.detail.includes("reviewed"),
    );
    expect(reviewedGap).toBeDefined();
  });

  test("ticket lane: pr → resolves → issue, endpoint-scoped", async () => {
    const db = freshDb();
    seedWhyFixture(db, { issue: true, pr: true, blame: { lineNo: 42 } });

    // Polysemy guard #1: a person→incident `resolves` edge between two extra
    // entities, unconnected to the PR, must NOT surface in the ticket lane.
    // (Excluded regardless of type scoping — `WHERE r.from_id = ?` alone
    // would already reject it, since its from_id isn't the PR entity.)
    const personId = upsertGraphEntity<string>(db, {
      type: "person",
      externalId: "person:bob",
      label: "bob",
    });
    const incidentId = upsertGraphEntity(db, {
      type: "incident",
      externalId: "incident:PD-99",
      label: "Some unrelated incident",
    });
    upsertGraphRelation(db, personId, incidentId, "resolves", Date.now());

    // Polysemy guard #2 (the falsifiable one): a stray `resolves` edge FROM
    // THE PR ENTITY ITSELF to a non-issue entity. `WHERE r.from_id = ?` alone
    // would happily include this row — only the `ie.type = 'issue'` join
    // scope on the target endpoint excludes it. This is what makes the test
    // fail if that type scope is removed.
    const prRow = db.query("SELECT id FROM graph_entity WHERE type = 'pr' LIMIT 1").get() as {
      id: string;
    };
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "PD-100",
      title: "Another unrelated incident",
      bodyPreview: "",
      modifiedAt: Date.now(),
      syncedAt: Date.now(),
      metadata: {},
    });
    const strayIncidentRow = db
      .query(
        `SELECT ge.id AS id FROM graph_entity ge
           JOIN item i ON i.id = ge.external_id
          WHERE ge.type = 'incident' AND i.external_id = 'PD-100'`,
      )
      .get() as { id: string };
    const strayIncidentId = strayIncidentRow.id;
    upsertGraphRelation(db, prRow.id, strayIncidentId, "resolves", Date.now());

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const ticketFindings = brief.findings.filter((f) => f.lane === "ticket");
    expect(ticketFindings).toHaveLength(1);
    expect(ticketFindings[0]?.title).toContain("NIM-88");
    expect(ticketFindings.every((f) => f.entityId !== incidentId)).toBe(true);
    expect(ticketFindings.every((f) => f.entityId !== strayIncidentId)).toBe(true);
  });

  test("discussion lane: message → mentions → issue surfaces the thread", async () => {
    const db = freshDb();
    seedWhyFixture(db, { commit: true, issue: true, pr: true, blame: { lineNo: 42 } });

    const t = Date.now();
    // Slack message mentioning the ticket — shape per slack-sync.ts message
    // items (confirmed externalId/metadata against 1a's
    // graph-populator-mentions.test.ts seedMessage: "C1/1000.1" + {channel}).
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

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const discussion = brief.findings.filter((f) => f.lane === "discussion");
    expect(discussion).toHaveLength(1);
    expect(discussion[0]?.title).toBe("anyone looking at NIM-88?");
  });

  test("git-only degradation: lanes 2-5 emit GapNotes, not errors; brief still renders", async () => {
    const db = freshDb();
    seedWhyFixture(db, { commit: true, blame: { lineNo: 42 } });

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    expect(brief.kind).toBe("why");
    const authorship = brief.findings.filter((f) => f.lane === "authorship");
    expect(authorship).toHaveLength(1);
    expect(brief.gaps.length).toBeGreaterThanOrEqual(3);
  });

  test("unresolvable ref: subject null, gap note, six lanes all degrade", async () => {
    const db = freshDb();

    const brief = await runWhy({ ref: "nope" }, ctxFor(db));

    expect(brief.subject).toBeNull();
    expect(brief.findings).toEqual([]);
    expect(brief.gaps.length).toBeGreaterThan(0);
  });

  test("unresolvable ref: the authorship and downstream gap notes are still emitted — the ref arm's genuine gaps must survive the prUrl arm's suppression of the same notes", async () => {
    const db = freshDb();

    const brief = await runWhy({ ref: "nope" }, ctxFor(db));

    expect(
      brief.gaps.some(
        (g) =>
          g.detail === "Cannot anchor authorship: no resolvable file/line subject for this ref.",
      ),
    ).toBe(true);
    expect(
      brief.gaps.some(
        (g) =>
          g.detail ===
          "No indexed code symbols for this file — enable code_index on the root and sync.",
      ),
    ).toBe(true);
  });
});
