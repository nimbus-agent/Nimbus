import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { subIncidentResolved, subPrReviewed } from "./expert.ts";

describe("subPrReviewed", () => {
  test("subPrReviewed surfaces a reviewer as pr_reviewed evidence", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:author", "Author"]);
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:reviewer", "Reviewer"]);

    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/app#1",
      title: "Add rate limiter",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId: "person:author",
      metadata: { repo: "acme/app", number: 1 },
    });
    upsertIndexedItem(db, {
      service: "github",
      type: "review",
      externalId: "acme/app#1#review-500",
      title: "Review on acme/app#1",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId: "person:reviewer",
      metadata: { repo: "acme/app", pr_number: 1 },
    });

    const result = subPrReviewed(db, "rate limiter");

    expect(result.gap).toBeUndefined();
    expect(result.stream?.personId).toBe("person:reviewer");
    expect(result.stream?.displayName).toBe("Reviewer");
    expect(result.stream?.evidence).toHaveLength(1);
    expect(result.stream?.evidence[0]?.type).toBe("pr_reviewed");
    expect(result.stream?.evidence[0]?.itemId).toBe("github:acme/app#1");
    // The lane's weight is what `rankExpertFindings` ranks on. It became a
    // call-site argument when the five identical merge blocks were folded into
    // `topLaneStream`, so pin it here: a swapped lane weight silently re-orders
    // every expert brief and no other assertion in this file would notice.
    expect(result.stream?.evidence[0]?.weight).toBe(0.6);
    db.close();
  });

  // The winner rule now lives in ONE place (`topLaneStream`) shared by all five
  // lanes, so a regression in it re-orders every expert brief at once. Two
  // reviewers, one with more evidence than the other: the busier one wins and
  // carries all of their own evidence.
  test("the person with the most evidence in a lane wins, carrying all of it", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    const people: Array<[string, string]> = [
      ["person:author", "Author"],
      ["person:busy", "Busy"],
      ["person:quiet", "Quiet"],
    ];
    for (const [id, name] of people) {
      db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", [id, name]);
    }

    // PR 1 carries an over-long title so the same test also pins the lane title
    // cap, which the extraction moved into `LANE_TITLE_MAX`.
    for (const n of [1, 2, 3]) {
      upsertIndexedItem(db, {
        service: "github",
        type: "pr",
        externalId: `acme/app#${n}`,
        title: n === 1 ? `Add rate limiter ${"x".repeat(900)}` : "Add rate limiter",
        bodyPreview: "",
        modifiedAt: now - n,
        syncedAt: now,
        authorId: "person:author",
        metadata: { repo: "acme/app", number: n },
      });
    }
    // Busy reviews PRs 1 and 2; Quiet reviews PR 3.
    for (const [n, reviewer] of [
      [1, "person:busy"],
      [2, "person:busy"],
      [3, "person:quiet"],
    ] as Array<[number, string]>) {
      upsertIndexedItem(db, {
        service: "github",
        type: "review",
        externalId: `acme/app#${n}#review-${n}`,
        title: `Review on acme/app#${n}`,
        bodyPreview: "",
        modifiedAt: now - n,
        syncedAt: now,
        authorId: reviewer,
        metadata: { repo: "acme/app", pr_number: n },
      });
    }

    const result = subPrReviewed(db, "rate limiter");

    expect(result.gap).toBeUndefined();
    expect(result.stream?.personId).toBe("person:busy");
    expect(result.stream?.evidence).toHaveLength(2);
    // Rows come back newest-first, so evidence[0] is the over-long PR 1 title.
    expect(result.stream?.evidence[0]?.title).toHaveLength(512);
    db.close();
  });

  test("subPrReviewed still reports the gap when no reviewed edges exist", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const result = subPrReviewed(db, "anything");
    expect(result.gap?.category).toBe("missing_relation_emit");
    expect(result.stream).toBeUndefined();
    db.close();
  });

  test("subPrReviewed reports a distinct gap when a reviewed edge exists but its PR does not resolve to an indexed item", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:reviewer", "Reviewer"]);
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:person:reviewer", "person", "person:reviewer", "Reviewer", "github"],
    );
    // PR graph_entity with NO backing `item` row — this is the partial-join
    // failure the old `detectMissingRelationEmit`-only probe couldn't see.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:pr:orphan", "pr", "github:pr:orphan", "Orphan PR", "github"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:person:reviewer",
      "ge:pr:orphan",
      "reviewed",
      now,
    ]);

    const result = subPrReviewed(db, "anything");

    expect(result.stream).toBeUndefined();
    expect(result.gap?.category).toBe("missing_relation_emit");
    // Distinct from the "no edges at all" gap's detail — proves this is the
    // resolution-aware branch, not the pre-existing zero-edges check.
    expect(result.gap?.detail).toContain("none with a pull request and a reviewer");
    db.close();
  });

  test("subPrReviewed emits no gap note when a reviewed edge resolves but the topic just has no match (M-10)", () => {
    // A fully resolvable `reviewed` edge exists (real person + real indexed PR),
    // but the free-text query below matches nothing in it. This must return
    // `null` from `detectUnresolvedReviewedRelation` — a topic with no match is
    // not a data gap — never a false "missing_relation_emit" gap note.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:author", "Author"]);
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:reviewer", "Reviewer"]);

    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/app#1",
      title: "Add rate limiter",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId: "person:author",
      metadata: { repo: "acme/app", number: 1 },
    });
    upsertIndexedItem(db, {
      service: "github",
      type: "review",
      externalId: "acme/app#1#review-500",
      title: "Review on acme/app#1",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId: "person:reviewer",
      metadata: { repo: "acme/app", pr_number: 1 },
    });

    const result = subPrReviewed(db, "no-such-topic-anywhere");

    expect(result.stream).toBeUndefined();
    expect(result.gap).toBeUndefined();
    db.close();
  });
});

describe("subIncidentResolved", () => {
  test("an incident resolved by a person, matching the topic, surfaces incident_resolved evidence", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
      "person:jane",
      "Jane",
      "jane@example.com",
    ]);

    // Index a real PagerDuty-shaped incident item through the same
    // item-store path a connector sync uses, so the REAL graph populator
    // (syncIncidentPersonEdges) builds the `person -> incident "resolves"`
    // edge instead of the test fabricating one.
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "PD-1",
      title: "Checkout 500s",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      metadata: {
        service: "checkout",
        assignee_emails: ["jane@example.com"],
        resolved_by_email: "jane@example.com",
      },
    });

    const result = subIncidentResolved(db, "checkout");

    expect(result.gap).toBeUndefined();
    expect(result.stream?.personId).toBe("person:jane");
    expect(result.stream?.displayName).toBe("Jane");
    expect(result.stream?.evidence).toHaveLength(1);
    expect(result.stream?.evidence[0]?.type).toBe("incident_resolved");
    expect(result.stream?.evidence[0]?.itemId).toBe("pagerduty:PD-1");
    expect(result.stream?.evidence[0]?.weight).toBe(0.8);
    db.close();
  });

  test("a pr --resolves--> issue edge is NOT reported as a resolved incident (pins the ie.type filter)", () => {
    // This fabricates a `person --resolves--> <non-incident>` edge: the
    // `pe.type = 'person'` join already excludes the real `pr -> issue
    // "resolves"` edge production emits (its `from_id` is a `pr` entity, not
    // a `person` one), so pinning `ie.type = 'incident'` requires a fixture
    // that clears every OTHER filter and would slip through on the target
    // side alone if that condition were removed.
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
      "person:jane",
      "Jane",
      "jane@example.com",
    ]);
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["github:acme/app#4", "github", "issue", "acme/app#4", "Login broken", now, now],
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:person:jane", "person", "person:jane", "Jane", "github"],
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:issue:4", "issue", "github:acme/app#4", "Login broken", "github"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:person:jane",
      "ge:issue:4",
      "resolves",
      now,
    ]);

    const result = subIncidentResolved(db, "login");

    // No `incident` graph entity exists at all in this fixture, so the
    // real query correctly finds nothing (the join's `ie.type = 'incident'`
    // condition rejects the `issue` entity) and the lane explains why via a
    // gap note instead of fabricating a finding from the `issue` edge.
    expect(result.stream).toBeUndefined();
    expect(result.gap).toBeDefined();
    db.close();
  });

  test("the empty case still returns a gap note, not silence", () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const result = subIncidentResolved(db, "anything");
    expect(result.stream).toBeUndefined();
    expect(result.gap).toBeDefined();
    expect(result.gap?.category).toBe("missing_entity_type");
    db.close();
  });
});

// Placeholder afterEach — no global state is mutated in these tests.
afterEach(() => {});
