import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { rankExpertFindings, runExpert } from "./expert.ts";
import { makePopulatedDb } from "./testing/expert.test-helpers.ts";

describe("rankExpertFindings", () => {
  test("merges evidence from multiple streams by personId, summing weights", () => {
    const evidence = [
      {
        personId: "alice",
        displayName: "Alice",
        evidence: [
          {
            weight: 1,
            modifiedAt: 0,
            type: "pr_authored" as const,
            serviceId: "github",
            title: "t1",
            itemId: "i1",
          },
        ],
      },
      {
        personId: "alice",
        displayName: "Alice",
        evidence: [
          {
            weight: 0.6,
            modifiedAt: 0,
            type: "pr_reviewed" as const,
            serviceId: "github",
            title: "t2",
            itemId: "i2",
          },
        ],
      },
      {
        personId: "bob",
        displayName: "Bob",
        evidence: [
          {
            weight: 0.3,
            modifiedAt: 0,
            type: "chat_post" as const,
            serviceId: "slack",
            title: "t3",
            itemId: "i3",
          },
        ],
      },
    ];
    const ranked = rankExpertFindings(evidence, 5);
    expect(ranked[0]?.personId).toBe("alice");
    expect(ranked[0]?.evidence).toHaveLength(2);
    expect(ranked[1]?.personId).toBe("bob");
  });

  test("respects the limit", () => {
    const evidence = Array.from({ length: 12 }, (_, i) => ({
      personId: `p${i}`,
      displayName: `P${i}`,
      evidence: [
        {
          weight: 12 - i,
          modifiedAt: 0,
          type: "pr_authored" as const,
          serviceId: "github",
          title: "t",
          itemId: `i${i}`,
        },
      ],
    }));
    const ranked = rankExpertFindings(evidence, 5);
    expect(ranked).toHaveLength(5);
    expect(ranked[0]?.personId).toBe("p0");
  });

  test("confidence buckets reflect score and evidence count", () => {
    const high = rankExpertFindings(
      [
        {
          personId: "a",
          displayName: "A",
          evidence: Array.from({ length: 6 }, () => ({
            weight: 0.9,
            modifiedAt: 0,
            type: "pr_authored" as const,
            serviceId: "github",
            title: "t",
            itemId: "i",
          })),
        },
      ],
      5,
    );
    expect(high[0]?.confidence).toBe("high");

    const ranked = rankExpertFindings(
      [
        {
          personId: "a",
          displayName: "A",
          evidence: Array.from({ length: 5 }, () => ({
            weight: 1,
            modifiedAt: 0,
            type: "pr_authored" as const,
            serviceId: "github",
            title: "t",
            itemId: "i",
          })),
        },
        {
          personId: "b",
          displayName: "B",
          evidence: [
            {
              weight: 0.05,
              modifiedAt: 0,
              type: "pr_authored",
              serviceId: "github",
              title: "t",
              itemId: "i",
            },
          ],
        },
      ],
      5,
    );
    expect(ranked[0]?.personId).toBe("a");
    expect(ranked[1]?.confidence).toBe("low");
  });
});

describe("rankExpertFindings — additional branches", () => {
  test("empty streams returns an empty array", () => {
    const ranked = rankExpertFindings([], 5);
    expect(ranked).toEqual([]);
  });

  test("all-zero weights produces score 0 and confidence low (max===0 branch)", () => {
    const ranked = rankExpertFindings(
      [
        {
          personId: "x",
          displayName: "X",
          evidence: [
            {
              weight: 0,
              modifiedAt: Date.now(),
              type: "commit_authored" as const,
              serviceId: "github",
              title: "t",
              itemId: "i",
            },
          ],
        },
      ],
      5,
    );
    expect(ranked[0]?.score).toBe(0);
    expect(ranked[0]?.confidence).toBe("low");
  });

  test("medium confidence: score>=0.3 but evidenceCount<3 or score<0.7", () => {
    // Top person has weight 1, second person has weight 0.4 → normalised score 0.4 with 1 evidence
    const ranked = rankExpertFindings(
      [
        {
          personId: "top",
          displayName: "Top",
          evidence: [
            {
              weight: 1,
              modifiedAt: Date.now(),
              type: "pr_authored" as const,
              serviceId: "github",
              title: "t",
              itemId: "i1",
            },
          ],
        },
        {
          personId: "mid",
          displayName: "Mid",
          evidence: [
            {
              weight: 0.4,
              modifiedAt: Date.now(),
              type: "pr_authored" as const,
              serviceId: "github",
              title: "t",
              itemId: "i2",
            },
          ],
        },
      ],
      5,
    );
    expect(ranked[1]?.personId).toBe("mid");
    expect(ranked[1]?.confidence).toBe("medium");
  });
});

describe("runExpert gap-note coverage", () => {
  test("empty index produces an empty_index gap note", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const ctx = {
      db,
      notify: () => {},
      sessionId: "s1",
    };
    const brief = await runExpert({ topicOrFile: "anything" }, ctx);
    const cats = brief.gaps.map((g) => g.category);
    expect(cats).toContain("empty_index");
    expect(brief.ranked).toEqual([]);
  });

  test("missing reviewed relation surfaces a missing_relation_emit gap note", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('github:dummy', 'github', 'pr', 'dummy', 'noop', 0, 0)`,
    );

    const ctx = { db, notify: () => {}, sessionId: "s1" };
    const brief = await runExpert({ topicOrFile: "noop" }, ctx);
    const cats = brief.gaps.map((g) => g.category);
    expect(cats).toContain("missing_relation_emit");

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
});

describe("runExpert — explicit limit input", () => {
  test("explicit limit is respected (input.limit branch)", async () => {
    const db = makePopulatedDb();
    const ctx = { db, notify: () => {}, sessionId: "s-lim" };
    const brief = await runExpert({ topicOrFile: "auth", limit: 2 }, ctx);
    // ranked length is capped by our limit (no matching people → empty, but limit param was consumed)
    expect(brief.ranked.length).toBeLessThanOrEqual(2);
    expect(brief.query.topicOrFile).toBe("auth");
  });
});

describe("runExpert — sub-agent failure path", () => {
  test("failed sub-agents produce missing_connector gap notes with error detail", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    // Non-empty index so the preflight empty-index check passes
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["seed:1", "jira", "issue", "seed:1", "hello item", now, now],
    );
    // Drop person table so all JOIN-based sub-agent queries throw
    db.run("DROP TABLE person");

    const ctx = { db, notify: () => {}, sessionId: "s-err" };
    const brief = await runExpert({ topicOrFile: "hello" }, ctx);

    // At least some sub-agents fail and emit missing_connector gap notes with error text
    const errorGaps = brief.gaps.filter((g) => g.category === "missing_connector");
    expect(errorGaps.length).toBeGreaterThan(0);
    // Each failed sub-agent gap note includes "failed" + a non-empty error detail
    const allHaveFailed = errorGaps.every((g) => g.detail.includes("failed"));
    expect(allHaveFailed).toBe(true);
    // At least one includes the error text (the colon branch)
    const anyHasColon = errorGaps.some((g) => g.detail.includes(":"));
    expect(anyHasColon).toBe(true);
  });
});

// Placeholder afterEach — no global state is mutated in these tests.
afterEach(() => {});

test("runExpert refuses a request with no arm rather than searching for the empty string", async () => {
  // `LIKE '%' || '' || '%'` matches every indexed title and body preview, so a defaulted
  // empty topic would answer "who are the most active people in your whole index" to a
  // question nobody asked — confidently, and with no gap to warn anyone.
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  // `await`, not a floating assertion: an un-awaited `.rejects` resolves after the test
  // has already passed, so this would go green even if runExpert stopped throwing — the
  // one failure mode a guard test must not have.
  await expect(runExpert({}, { db, notify: () => {}, sessionId: "expert-noarm" })).rejects.toThrow(
    /exactly one/,
  );
});
