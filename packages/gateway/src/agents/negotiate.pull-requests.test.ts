import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { gitlabMrMetadata } from "../connectors/_lib/gitlab/events.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { renderNegotiate } from "./_lib/render.ts";
import { NEGOTIATE_EVIDENCE_LIMIT, runNegotiate } from "./negotiate.ts";
import { ctxFor, freshDb, seedPr } from "./testing/negotiate.test-helpers.ts";

function seedReview(db: Database, num: number, reviewerId: string, state: string | null): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "review",
    externalId: `acme/app#${String(num)}#review-${String(num)}`,
    title: `Review on acme/app#${String(num)}`,
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: reviewerId,
    metadata: { repo: "acme/app", pr_number: num, review_id: num, state },
  });
}

test("authored PRs are counted, with stats coverage when only some are enriched", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me", { additions: 100, deletions: 20, changed_files: 3 });
  seedPr(db, 2, "person:me"); // no stats
  seedPr(db, 3, "person:other");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs?.count).toBe(2);
  expect(brief.authoredPrs?.statsCoverage).toEqual({ covered: 1, total: 2 });
  expect(brief.authoredPrs?.stats?.additions).toBe(100);
  db.close();
});

test("the merged count discloses PRs whose merge status the index does not know", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me"); // GitHub, merged
  // GitLab MR first seen through an `approved` event with nothing stored: no state, no `merged`.
  upsertIndexedItem(db, {
    service: "gitlab",
    type: "pr",
    externalId: "acme/app!7",
    title: "MR 7",
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: gitlabMrMetadata(
      { pathWithNamespace: "acme/app", iid: 7, actionName: "approved", eventCreatedAt: undefined },
      null,
    ),
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs?.count).toBe(2);
  expect(brief.authoredPrs?.merged).toBe(1);
  expect(brief.authoredPrs?.mergedCoverage).toEqual({ covered: 1, total: 2 });
  expect(renderNegotiate(brief)).toContain("merge status known for 1/2");
  db.close();
});

test("reviewed PRs split by state, with a null-state arm", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:author");
  seedPr(db, 2, "person:author");
  seedPr(db, 3, "person:author");
  seedReview(db, 1, "person:me", "approved");
  seedReview(db, 2, "person:me", "changes_requested");
  seedReview(db, 3, "person:me", null);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.reviewedPrs?.count).toBe(3);
  expect(brief.reviewedPrs?.approved).toBe(1);
  expect(brief.reviewedPrs?.changesRequested).toBe(1);
  expect(brief.reviewedPrs?.otherOrUnknown).toBe(1);
  db.close();
});

test("a review whose metadata is unreadable is still counted, landing in otherOrUnknown", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:author");
  seedPr(db, 2, "person:author");
  seedPr(db, 3, "person:author");
  seedReview(db, 1, "person:me", "approved");
  seedReview(db, 2, "person:me", "approved");
  seedReview(db, 3, "person:me", "approved");
  // The two shapes `json_extract` cannot read. Written with raw SQL on purpose: every
  // production writer goes through `JSON.stringify`, so neither is reachable via `seedReview`.
  db.run("UPDATE item SET metadata = '{not json' WHERE title = ?", ["Review on acme/app#2"]);
  db.run("UPDATE item SET metadata = NULL WHERE title = ?", ["Review on acme/app#3"]);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  // Red-proves the guard's PLACEMENT, not merely its presence. With `json_valid` as a WHERE
  // predicate — the shape this replaced — both rows were dropped from the query entirely, so
  // `count` read 1 and `otherOrUnknown` read 0: two real reviews silently vanished from a
  // document about how much work someone did. The lane's contract is that every review is
  // counted SOMEWHERE, so an unreadable one must survive into `otherOrUnknown`.
  expect(brief.reviewedPrs?.count).toBe(3);
  expect(brief.reviewedPrs?.approved).toBe(1);
  expect(brief.reviewedPrs?.otherOrUnknown).toBe(2);
  db.close();
});

test("lanes cite the items behind their counts, and disclose truncation", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  // One past the cap, so the truncation arm is exercised rather than assumed.
  const total = NEGOTIATE_EVIDENCE_LIMIT + 1;
  for (let n = 1; n <= total; n++) seedPr(db, n, "person:me");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs?.count).toBe(total);
  expect(brief.authoredPrs?.evidence.refs).toHaveLength(NEGOTIATE_EVIDENCE_LIMIT);
  expect(brief.authoredPrs?.evidence.total).toBe(total);

  const markdown = renderNegotiate(brief);
  // A capped list that does not say it is capped reads as exhaustive — the whole reason
  // `evidence.total` is carried separately from `refs.length`.
  expect(markdown).toContain("…and 1 more not listed");
  db.close();
});

test("an evidence ref with no url renders as text, never as a link to nowhere", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me");
  db.run("UPDATE item SET canonical_url = NULL, url = NULL WHERE type = 'pr'");

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.authoredPrs?.evidence.refs[0]?.url).toBeNull();

  const markdown = renderNegotiate(brief);
  // Not `[title]()` — an empty link target is a dead link, and a fabricated one would be
  // worse. The title still appears so the evidence is not silently dropped.
  expect(markdown).not.toContain("]()");
  expect(markdown).toContain("PR title 1");
  db.close();
});

test("a citation cannot break out of its link via a crafted title or url", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me");
  // A title whose backslash re-arms the bracket under naive ordered escaping (`\[` becomes
  // `\\[`), and a url whose `)` would terminate the Markdown target early.
  db.run("UPDATE item SET title = ?, canonical_url = ?, url = NULL WHERE type = 'pr'", [
    "evil\\[x](http://attacker.example)y",
    "https://example.test/a)b c",
  ]);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const markdown = renderNegotiate(brief);

  // Asserted as the WHOLE bullet, because the halves are only safe together: the attacker's
  // `](...)` survives as inert TEXT (its brackets escaped, so it cannot close the link text
  // and open a target), while the real url supplies the only `(...)` target, with its `)`
  // and space percent-encoded so they cannot terminate it early. Checking merely that the
  // attacker string is absent would pass on a render that escaped nothing but dropped it.
  expect(markdown).toContain(
    "- [evil\\\\\\[x\\](http://attacker.example)y](https://example.test/a%29b%20c)",
  );
  db.close();
});

test("a non-http citation url degrades to plain text rather than a live link", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me");
  // This brief renders in the Tauri renderer; a `javascript:` target would be a script
  // vector with only the CSP behind it. The scheme allow-list is written as what MAY pass.
  db.run("UPDATE item SET canonical_url = ?, url = NULL WHERE type = 'pr'", [
    "javascript:alert(1)",
  ]);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  const markdown = renderNegotiate(brief);

  expect(markdown).not.toContain("javascript:");
  // Degraded, not dropped — the evidence is still named.
  expect(markdown).toContain("PR title 1");
  db.close();
});

test("personal sources gate the evidence list exactly as they gate the counts", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  upsertIndexedItem(db, {
    service: "obsidian",
    type: "obsidian_note",
    externalId: "vault/private.md",
    title: "Private vault note",
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: {},
  });

  // Gate OFF: the note contributes to neither the count nor the citations. Evidence that
  // leaked a personal note here would disclose exactly what the opt-in exists to withhold.
  const off = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(off.writing?.notes).toBe(0);
  expect(off.writing?.evidence.refs).toHaveLength(0);
  expect(renderNegotiate(off)).not.toContain("Private vault note");

  // Gate ON: count and citations move together.
  const on = await runNegotiate(
    { mePersonIdOverride: "person:me" },
    {
      ...ctxFor(db),
      personalSources: ["obsidian"],
    },
  );
  expect(on.writing?.notes).toBe(1);
  expect(on.writing?.evidence.refs).toHaveLength(1);
  expect(renderNegotiate(on)).toContain("Private vault note");
  db.close();
});

test("a sub-day window renders its real size, never 0d", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);

  // `--since 1h` is a valid request; the IPC bound is an upper one only. Rounding to whole
  // days printed "last 0d" — the window clause is a DISCLOSURE, so it stating a window the
  // lanes did not query is the same failure it exists to prevent.
  const hour = await runNegotiate(
    { mePersonIdOverride: "person:me", sinceMs: 3_600_000 },
    ctxFor(db),
  );
  expect(renderNegotiate(hour)).toContain("_window: last 1h");
  expect(renderNegotiate(hour)).not.toContain("last 0d");

  const minutes = await runNegotiate(
    { mePersonIdOverride: "person:me", sinceMs: 900_000 },
    ctxFor(db),
  );
  expect(renderNegotiate(minutes)).toContain("_window: last 15m");

  // A whole-day window is unchanged — the step-down applies only below a day.
  const days = await runNegotiate(
    { mePersonIdOverride: "person:me", sinceMs: 90 * 86_400_000 },
    ctxFor(db),
  );
  expect(renderNegotiate(days)).toContain("_window: last 90d");
  db.close();
});

test("stats coverage is complete when every authored PR is enriched", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me", { additions: 10, deletions: 1, changed_files: 1 });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs?.statsCoverage).toEqual({ covered: 1, total: 1 });
  db.close();
});

// M4: "no enriched PR in this window" is a coverage statement, and there is no coverage
// question to answer when the window holds no authored PR at all.
test("the stats-unavailable note is suppressed when there are no authored PRs", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.authoredPrs?.statsCoverage).toEqual({ covered: 0, total: 0 });
  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("0 PR(s), 0 merged");
  expect(markdown).not.toContain("no enriched PR in this window");
  db.close();
});

test("the stats-unavailable note still fires when an unenriched PR exists", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me");
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(renderNegotiate(brief)).toContain("no enriched PR in this window");
  db.close();
});
