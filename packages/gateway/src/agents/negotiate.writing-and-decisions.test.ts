import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { resolveSourceMapping } from "../sources/source-mapping.ts";
import { renderNegotiate } from "./_lib/render.ts";
import { runNegotiate } from "./negotiate.ts";
import { ctxFor, freshDb } from "./testing/negotiate.test-helpers.ts";

test("decisions counts authored and reports unattributable separately", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();

  upsertIndexedItem(db, {
    service: "slack",
    type: "message",
    externalId: "C1/1.1",
    title: "we decided X",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "note-1",
    title: "we decided Y",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: null,
    metadata: {},
  });

  for (const [id, src] of [
    ["d1", "slack:C1/1.1"],
    ["d2", "obsidian:note-1"],
  ] as const) {
    db.run(
      `INSERT INTO decision_record
         (id, source_item_id, status, cue_tier, cue_text, priority, confidence, decided_at, updated_at)
       VALUES (?, ?, 'extracted', 'explicit', 'we decided', 1, 0.8, ?, ?)`,
      [id, src, now, now],
    );
  }

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.decisions?.authored).toBe(1);
  expect(brief.decisions?.unattributable).toBe(1);

  // NEGATIVE citation assertion — the exclusion is the point, not a side effect. Evidence is
  // drawn from `authored` only: `unattributable` counts decisions whose source item records
  // no author AT ALL, so citing one would print someone else's decision under this person's
  // name in a document that may affect their compensation. A future "cite everything the
  // lane touched" simplification would look harmless and be exactly wrong.
  expect(brief.decisions?.evidence.refs.map((r) => r.title)).toEqual(["we decided X"]);
  expect(brief.decisions?.evidence.total).toBe(1);
  expect(renderNegotiate(brief)).not.toContain("we decided Y");

  // The undercount failure inverted: `unattributable` must never read as work that might
  // belong to the subject — the rendered line has to say it is an index-wide fact, not
  // part of their total (fix round 1). Mirrors the ownership lane's
  // "attributed to them is not counted here" disambiguation.
  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("1 decision(s) attributed to you");
  expect(markdown).toContain("not counted above");
  expect(markdown).toContain("not necessarily yours");
  db.close();
});

test("a lane that throws yields a gap note, not a zero", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  // Break a table the authored-PR lane depends on so that lane throws.
  db.run("DROP TABLE graph_relation");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs).toBeNull();
  expect(brief.gaps.some((g) => g.detail.toLowerCase().includes("lane"))).toBe(true);
  db.close();
});

test("writing counts work artifacts and reports personal docs as not enabled", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "confluence",
    type: "page",
    externalId: "p1",
    title: "Design doc",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });
  upsertIndexedItem(db, {
    service: "slack",
    type: "message",
    externalId: "C1/2.2",
    title: "hello",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.writing?.docs).toBe(1);
  expect(brief.writing?.messages).toBe(1);
  expect(brief.sources.personalDocsConfigured).toBe(false);
  expect(brief.sources.personalDocsConfigKey).toBe("[negotiate] personal_sources");
  db.close();
});

test("personal notes are excluded when [negotiate] personal_sources is empty", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "note-1",
    title: "1:1 notes",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.writing?.notes).toBe(0);
  db.close();
});

test("personal notes are counted once the source is named in [negotiate] personal_sources", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "note-1",
    title: "1:1 notes",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db, ["obsidian"]));

  expect(brief.writing?.notes).toBe(1);
  expect(brief.sources.personalDocsConfigured).toBe(true);
  db.close();
});

// The gate is per-SERVICE, not per-type: `type: "page"` is emitted by both
// `confluence-sync.ts` and `notion-sync.ts`, so Notion (personal-capable) and Confluence
// (work) must be told apart on `service`, never on `type` alone.

// The negative half is the one that actually proves the gate exists — without it, a
// passing "counted once configured" test alone would also pass an ungated implementation.
test("Notion pages are excluded from docs when [negotiate] personal_sources is empty", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "notion",
    type: "page",
    externalId: "n1",
    title: "Notion page",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.writing?.docs).toBe(0);
  db.close();
});

test("Notion pages are counted in docs once notion is named in [negotiate] personal_sources", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "notion",
    type: "page",
    externalId: "n1",
    title: "Notion page",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db, ["notion"]));

  expect(brief.writing?.docs).toBe(1);
  db.close();
});

// A Google account is as often a private one as a workplace's, so its documents need the same consent.
test("Google Docs are counted in docs, and cited, only once google_drive is named", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "google_drive",
    type: "doc",
    externalId: "g1",
    title: "Quarterly plan",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });
  const me = { mePersonIdOverride: "person:me" };

  const without = await runNegotiate(me, ctxFor(db));
  expect(without.writing?.docs).toBe(0);
  expect(without.writing?.evidence.refs).toEqual([]);

  const named = await runNegotiate(me, ctxFor(db, ["google_drive"]));
  expect(named.writing?.docs).toBe(1);
  expect(named.writing?.evidence.refs.map((ref) => ref.title)).toEqual(["Quarterly plan"]);
  expect(named.sources.personalDocsRecognised).toEqual(["google_drive"]);
  db.close();
});

// Confluence is a work wiki and is never gated. Under-counting a real work artifact is the
// failure direction this whole agent exists to avoid, so it gets its own explicit
// assertion rather than being folded into the combined "writing counts work artifacts"
// test above.
test("Confluence pages are counted in docs even when [negotiate] personal_sources is empty", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "confluence",
    type: "page",
    externalId: "c1",
    title: "Confluence page",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.writing?.docs).toBe(1);
  db.close();
});

// A typo'd/unrecognised service name must silently include nothing — never throw, and
// never widen to "everything" (Task 6 brief's second malformed-input rule).
test("an unrecognised configured service yields zero extra rows and no error", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "note-1",
    title: "1:1 notes",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });

  const brief = await runNegotiate(
    { mePersonIdOverride: "person:me" },
    ctxFor(db, ["obsidain-typo"]),
  );

  expect(brief.writing?.notes).toBe(0);
  // The lane-failure SHAPE (`laneFailureGap`), not any gap that happens to say "writing" —
  // the F26 structural-zero note names every zeroed lane, this one included, and a substring
  // match on the word made an unrelated disclosure look like a lane crash.
  expect(brief.gaps.some((g) => g.detail.includes("lane `writing`"))).toBe(false);
  db.close();
});

test("renderNegotiate names the config key when personal docs are not configured", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("[negotiate] personal_sources");
  expect(markdown).toContain("not enabled");
  db.close();
});

// `personalDocsConfigured` must mean "an entry actually widened the query", not "the user
// typed something": a configured entry that matches nothing is an UNDERCOUNT, and rendering
// it as complete coverage inverts the one section whose job is to disclose the opt-in.
function seedObsidianNote(db: Database): void {
  const now = Date.now();
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "note-1",
    title: "1:1 notes",
    bodyPreview: "",
    modifiedAt: now,
    syncedAt: now,
    authorId: "person:me",
    metadata: {},
  });
}

test("a personal source that matches nothing is not reported as configured coverage", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedObsidianNote(db);

  // "Obsidian" reaching the agent uncased is what `parsePersonalSources` now prevents; the
  // agent must still be honest if any other caller hands it one.
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db, ["Obsidian"]));

  expect(brief.writing?.notes).toBe(0);
  expect(brief.sources.personalDocsConfigured).toBe(false);
  expect(brief.sources.personalDocsRecognised).toEqual([]);
  expect(brief.sources.personalDocsUnrecognised).toEqual(["Obsidian"]);

  const markdown = renderNegotiate(brief);
  expect(markdown).not.toContain("configured and included");
  expect(markdown).toContain('1 unrecognised entry ignored: "Obsidian"');
  db.close();
});

test("a wholly unrecognised personal source is disclosed, never dropped silently", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedObsidianNote(db);

  const brief = await runNegotiate(
    { mePersonIdOverride: "person:me" },
    ctxFor(db, ["obsidian-vault"]),
  );

  expect(brief.sources.personalDocsConfigured).toBe(false);
  expect(renderNegotiate(brief)).toContain('1 unrecognised entry ignored: "obsidian-vault"');
  db.close();
});

test("a recognised source is named, and an unrecognised sibling is still disclosed", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedObsidianNote(db);

  const brief = await runNegotiate(
    { mePersonIdOverride: "person:me" },
    ctxFor(db, ["obsidian", "foo", "bar"]),
  );

  expect(brief.writing?.notes).toBe(1);
  expect(brief.sources.personalDocsConfigured).toBe(true);
  expect(brief.sources.personalDocsRecognised).toEqual(["obsidian"]);

  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("personal document sources: obsidian — configured and included");
  expect(markdown).toContain('2 unrecognised entries ignored: "foo", "bar"');
  db.close();
});

// Five of six lanes filter on `item.modified_at` (GitHub's `updated_at`, i.e. LAST TOUCH),
// so an undisclosed "last 90d" header overstates every headline count.
test("the window line discloses that it windows on last-modified, not creation", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("ACTIVE in this window");
  expect(markdown).toContain("last-modified, not created");
  db.close();
});

test("negotiate excludes hidden decisions", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const now = Date.now();
  for (const [service, type, externalId, title, authorId] of [
    ["slack", "message", "C1/1.1", "slack decision", "person:me"],
    ["jira", "issue", "J-1", "jira decision", "person:me"],
    ["slack", "message", "C1/2.2", "nobody's slack decision", null],
  ] as const) {
    upsertIndexedItem(db, {
      service,
      type,
      externalId,
      title,
      bodyPreview: "",
      modifiedAt: now,
      syncedAt: now,
      authorId,
      metadata: {},
    });
  }
  for (const [id, src] of [
    ["d1", "slack:C1/1.1"],
    ["d2", "jira:J-1"],
    ["d3", "slack:C1/2.2"],
  ] as const) {
    db.run(
      `INSERT INTO decision_record
         (id, source_item_id, status, cue_tier, cue_text, priority, confidence, decided_at, updated_at)
       VALUES (?, ?, 'extracted', 'explicit', 'we decided', 1, 0.8, ?, ?)`,
      [id, src, now, now],
    );
  }

  const all = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(all.decisions?.authored).toBe(2);
  expect(all.decisions?.unattributable).toBe(1);

  const doc = parseLayerDoc(
    { kind: "base", id: "base", path: "/virtual/base.toml" },
    '[sources]\nexclude = ["slack:message"]\n',
  );
  const noSlack = resolveSourceMapping({ doc: mergeLayerDocs([doc]) });
  const brief = await runNegotiate(
    { mePersonIdOverride: "person:me" },
    { ...ctxFor(db), mapping: noSlack },
  );
  expect(brief.decisions?.authored).toBe(1);
  expect(brief.decisions?.unattributable).toBe(0);
  expect(brief.decisions?.evidence.refs.map((r) => r.title)).toEqual(["jira decision"]);
  expect(brief.decisions?.evidence.total).toBe(1);
  db.close();
});
