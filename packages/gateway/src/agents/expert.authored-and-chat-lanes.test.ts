import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runExpert } from "./expert.ts";
import { makePopulatedDb } from "./testing/expert.test-helpers.ts";

describe("runExpert — subPrAuthored data path", () => {
  test("PR authored within 90 days surfaces pr_authored evidence", async () => {
    const db = makePopulatedDb();
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:bob", "Bob"]);
    // PR within 90 days matching the topic
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["github:pr:1", "github", "pr", "pr:1", "auth refactor PR", now, now, "person:bob"],
    );

    const ctx = { db, notify: () => {}, sessionId: "s-pr-authored" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);

    const bob = brief.ranked.find((r) => r.personId === "person:bob");
    expect(bob).toBeDefined();
    expect(bob?.evidence.some((e) => e.type === "pr_authored")).toBe(true);
  });

  test("no matching PRs returns empty stream (subPrAuthored empty branch)", async () => {
    const db = makePopulatedDb();
    // No PR items at all
    const ctx = { db, notify: () => {}, sessionId: "s-pr-authored-empty" };
    const brief = await runExpert({ topicOrFile: "xyzzy" }, ctx);
    expect(brief.ranked).toEqual([]);
  });

  test("multiple PRs by same author merges evidence (subPrAuthored merge-existing branch)", async () => {
    const db = makePopulatedDb();
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:carol", "Carol"]);
    // Two PRs from Carol within 90 days matching the topic
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["github:pr:10", "github", "pr", "pr:10", "auth overhaul", now, now, "person:carol"],
    );
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ["github:pr:11", "github", "pr", "pr:11", "auth fix 2", now - 1000, now, "person:carol"],
    );

    const ctx = { db, notify: () => {}, sessionId: "s-pr-authored-merge" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);

    const carol = brief.ranked.find((r) => r.personId === "person:carol");
    expect(carol).toBeDefined();
    expect(carol?.evidence.filter((e) => e.type === "pr_authored").length).toBeGreaterThanOrEqual(
      2,
    );
  });
});

describe("runExpert — subPrReviewed / subIncidentResolved suppressed gaps", () => {
  test("existing reviewed + resolves relations and an incident entity produce no gap for those", async () => {
    const db = makePopulatedDb();
    const now = Date.now();
    // Populate graph with a 'reviewed' relation whose endpoints genuinely
    // resolve through the join chain `subPrReviewed` reads — a real `item`
    // row backing the `pr` graph_entity (id matches its external_id) and a
    // real `person` row backing the `person` graph_entity (id matches its
    // external_id) — so `subPrReviewed`'s resolution-aware probe finds a
    // resolvable edge and stays quiet.
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["github:pr:1", "github", "pr", "pr:1", "auth overhaul", now, now],
    );
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:1", "Person"]);
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:pr:1", "pr", "github:pr:1", "PR", "github"],
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:person:1", "person", "person:1", "Person", "github"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:person:1",
      "ge:pr:1",
      "reviewed",
      now,
    ]);
    // Populate graph with 'incident' entity so the entity-type check passes,
    // AND a 'resolves' relation so the relation-emit check also passes.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:inc:1", "incident", "inc:1", "Incident", "pagerduty"],
    );
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:person:1",
      "ge:inc:1",
      "resolves",
      now,
    ]);

    const ctx = { db, notify: () => {}, sessionId: "s-reviewed-inc" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);

    // The commit-authorship lane legitimately reports no indexed git commits here; this test is
    // about the reviewed/resolves lanes, so set that one aside.
    const cats = brief.gaps
      .filter((g) => g.remediation?.includes("git_aware") !== true)
      .map((g) => g.category);
    expect(cats).not.toContain("missing_relation_emit");
    expect(cats).not.toContain("missing_entity_type");
  });
});

describe("runExpert — subIncidentResolved regression: entity exists but relation does not", () => {
  test("indexing a real PagerDuty-shaped incident item still surfaces a gap note (no silent empty lane)", async () => {
    const db = makePopulatedDb();
    const now = Date.now();

    // Index a real PagerDuty-shaped incident item through the same
    // item-store path a connector sync uses. This drives the real graph
    // populator, so `incident` graph entities genuinely exist. The metadata
    // deliberately omits `assignee_emails`/`resolved_by_email`, so
    // `syncIncidentPersonEdges` emits no person edge here — this fixture is
    // exercising the genuinely-empty case, not a populator gap.
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "PD-1",
      title: "Checkout 500s",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      metadata: { service: "checkout" },
    });

    // I-2: also index a real GitHub issue + a PR whose body says "closes #4" —
    // this branch's graph populator now emits a genuine `pr -> issue "resolves"`
    // edge for that. On unscoped code, `detectMissingRelationEmit(db, "resolves")`
    // finds THIS edge (wrong endpoint type) and wrongly suppresses the incident
    // lane's gap note — the exact silent-empty-lane bug this fixture proves fixed.
    upsertIndexedItem(db, {
      service: "github",
      type: "issue",
      externalId: "acme/app#4",
      title: "Login broken",
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      metadata: { repo: "acme/app" },
    });
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "acme/app#1",
      title: "Fix login",
      bodyPreview: "closes #4",
      modifiedAt: now,
      syncedAt: now,
      metadata: { repo: "acme/app" },
    });

    const ctx = { db, notify: () => {}, sessionId: "s-incident-entity-no-relation" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);

    // The old `detectMissingEntityType`-only check would find `incident`
    // entities and silently drop this lane with no explanation at all. The
    // lane must still explain itself via a `missing_relation_emit` gap note
    // keyed on the `resolves` relation it actually needs — even though a
    // `resolves` edge now genuinely exists elsewhere in the graph (pr -> issue).
    const cats = brief.gaps.map((g) => g.category);
    expect(cats).toContain("missing_relation_emit");
    const relationGap = brief.gaps.find(
      (g) =>
        g.category === "missing_relation_emit" && g.detail.includes("who resolved an incident"),
    );
    expect(relationGap).toBeDefined();
  });
});

describe("runExpert — subChatMentions data path", () => {
  test("chat message data surfaces chat_post evidence", async () => {
    const db = makePopulatedDb();
    const now = Date.now();
    db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:dave", "Dave"]);
    // Message item matching the topic
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["slack:msg:1", "slack", "message", "msg:1", "auth discussion", now, now],
    );
    // graph_entity for the message (external_id = item.id)
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:msg:1", "message", "slack:msg:1", "msg label", "slack"],
    );
    // graph_entity for the person (external_id = person.id)
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service) VALUES (?, ?, ?, ?, ?)",
      ["ge:prsn:1", "person", "person:dave", "Dave", "slack"],
    );
    // 'posted' relation: from person entity → message entity
    db.run("INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES (?, ?, ?, ?)", [
      "ge:prsn:1",
      "ge:msg:1",
      "posted",
      now,
    ]);

    const ctx = { db, notify: () => {}, sessionId: "s-chat" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);

    const dave = brief.ranked.find((r) => r.personId === "person:dave");
    expect(dave).toBeDefined();
    expect(dave?.evidence.some((e) => e.type === "chat_post")).toBe(true);
  });

  test("no matching messages + slack not registered → missing_connector gap for slack", async () => {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const now = Date.now();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["seed:1", "jira", "issue", "seed:1", "auth seed", now, now],
    );
    // Only github registered, NOT slack
    db.run("INSERT INTO sync_state (connector_id) VALUES (?)", ["github"]);

    const ctx = { db, notify: () => {}, sessionId: "s-chat-noslack" };
    const brief = await runExpert({ topicOrFile: "auth" }, ctx);
    const slackGaps = brief.gaps.filter(
      (g) => g.category === "missing_connector" && g.detail.includes("slack"),
    );
    expect(slackGaps.length).toBeGreaterThan(0);
  });

  test("no matching messages + slack registered → no missing_connector gap for slack", async () => {
    const db = makePopulatedDb();
    // slack IS registered but no messages match the topic
    const ctx = { db, notify: () => {}, sessionId: "s-chat-slack-ok" };
    const brief = await runExpert({ topicOrFile: "xyzzy" }, ctx);
    const slackGaps = brief.gaps.filter(
      (g) => g.category === "missing_connector" && g.detail.includes("slack"),
    );
    expect(slackGaps).toHaveLength(0);
  });
});

// Placeholder afterEach — no global state is mutated in these tests.
afterEach(() => {});
