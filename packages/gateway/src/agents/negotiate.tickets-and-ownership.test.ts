import { expect, test } from "bun:test";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { renderNegotiate } from "./_lib/render.ts";
import { OWNERSHIP_LIMIT, runNegotiate } from "./negotiate.ts";
import { ctxFor, freshDb } from "./testing/negotiate.test-helpers.ts";

test("tickets counts opened, and closed via an authored PR's resolves edge", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);

  // Issues must exist BEFORE the PRs: syncPrGraph only wires `resolves` against
  // issue entities already present at PR-sync time.
  for (const n of [7, 8]) {
    upsertIndexedItem(db, {
      service: "github",
      type: "issue",
      externalId: `acme/app#issue-${String(n)}`,
      title: `Issue ${String(n)}`,
      bodyPreview: "",
      modifiedAt: Date.now(),
      syncedAt: Date.now(),
      authorId: "person:me",
      metadata: { repo: "acme/app", number: n },
    });
  }
  // PR 1 resolves BOTH issues; PR 2 resolves issue 7 a second time. Three `resolves` rows
  // over two distinct issues — so `COUNT(DISTINCT res.to_id)` yields 2 and a `COUNT(*)`
  // regression yields 3, which no single-issue fixture could tell apart.
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#1",
    title: "Fix login",
    bodyPreview: "closes #7 and closes #8",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: { repo: "acme/app", number: 1 },
  });
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#2",
    title: "Fix login again",
    bodyPreview: "closes #7",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: { repo: "acme/app", number: 2 },
  });

  const resolvesRows = db
    .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'resolves'")
    .get() as { n: number };
  expect(resolvesRows.n).toBe(3);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.tickets?.opened).toBe(2);
  expect(brief.tickets?.closedByAuthoredPr).toBe(2);
  db.close();
});

test("tickets cites only issues the subject opened, never ones merely closed by their PR", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);

  // Opened by SOMEONE ELSE, closed by the subject's PR. The existing tickets fixture cannot
  // prove this exclusion: there every issue is both opened and closed by the subject, so a
  // regression that cited the closed-by hop would still look correct.
  upsertIndexedItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#issue-42",
    title: "Filed by a colleague",
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:other",
    metadata: { repo: "acme/app", number: 42 },
  });
  // ...alongside one the subject DID open, so the assertion below is positive AND negative.
  // A bare `refs).toEqual([])` would pass just as well against an evidence list that was
  // simply broken and always empty; requiring the opened issue to be present rules that out.
  upsertIndexedItem(db, {
    service: "github",
    type: "issue",
    externalId: "acme/app#issue-43",
    title: "Filed by the subject",
    bodyPreview: "",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: { repo: "acme/app", number: 43 },
  });
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#5",
    title: "Fix the colleague's bug",
    bodyPreview: "closes #42",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    authorId: "person:me",
    metadata: { repo: "acme/app", number: 5 },
  });

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  // The COUNT still credits the work — closing someone's bug is real contribution.
  expect(brief.tickets?.closedByAuthoredPr).toBe(1);
  expect(brief.tickets?.opened).toBe(1);

  // But the CITATION must not, or the brief lists a colleague's ticket under a heading that
  // reads as the subject's own filed work.
  expect(brief.tickets?.evidence.refs.map((r) => r.title)).toEqual(["Filed by the subject"]);
  expect(brief.tickets?.evidence.total).toBe(1);
  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("1 opened, 1 closed by an authored PR");
  expect(markdown).not.toContain("Filed by a colleague");
  db.close();
});

test("ownership reports services and cites the pass timestamp", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  db.run("INSERT INTO ownership_pass_state (id, last_pass_at) VALUES (1, 1700000000000)");
  const me = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:me",
    label: "Me",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, me, svc, "owns", Date.now(), 0.8);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.ownership?.services).toEqual(["api"]);
  expect(brief.ownership?.lastPassAt).toBe(1700000000000);
  db.close();
});

// THE UNDERCOUNT GUARD. Without it, work under an unmapped git alias vanishes silently.
test("an unmapped git identity for the self subject raises a named gap", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
    "person:me",
    "Me",
    "me@work.example",
  ]);
  // Ownership recorded under a DIFFERENT, unmapped email — exactly what resolveOwner emits.
  const ghost = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "git:me@personal.example",
    label: "me@personal.example",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, ghost, svc, "owns", Date.now(), 0.9);

  const brief = await runNegotiate(
    { runGitOverride: async () => "me@personal.example", osUsernameOverride: "" },
    ctxFor(db),
  );

  const gap = brief.gaps.find((g) => g.detail.includes("unmapped git identity"));
  expect(gap).toBeDefined();
  expect(gap?.category).toBe("missing_user_identity");
  db.close();
});

test("--person reports a count of unmapped git identities in the index, never a guess", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:target", "Target Person"]);
  const target = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:target",
    label: "Target Person",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, target, svc, "owns", Date.now(), 0.7);

  // Unrelated `git:` alias elsewhere in the index — must be COUNTED, never attributed to the
  // named subject by name/email matching (spec § 5.A0).
  const ghost = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "git:ghost@example.com",
    label: "ghost@example.com",
  });
  const otherSvc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:other",
    label: "other",
  });
  upsertGraphRelation(db, ghost, otherSvc, "owns", Date.now(), 0.5);

  const brief = await runNegotiate(
    { personId: "person:target", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );

  expect(brief.subject.source).toBe("explicit");
  // Round-trips the lane result through JSON.stringify/JSON.parse (the coordinator boundary).
  expect(brief.ownership?.unmappedIdentitiesInIndex).toBe(1);
  expect(brief.ownership?.services).toEqual(["api"]);

  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("1 git identities in this index are not mapped");
  db.close();
});

test("ownership truncates at OWNERSHIP_LIMIT owned targets and reports truncated", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const me = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:me",
    label: "Me",
  });
  const total = OWNERSHIP_LIMIT + 5;
  for (let i = 0; i < total; i += 1) {
    const svc = upsertGraphEntity<string>(db, {
      type: "service",
      externalId: `svc:${String(i)}`,
      label: `svc-${String(i)}`,
    });
    upsertGraphRelation(db, me, svc, "owns", Date.now(), total - i);
  }

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.ownership?.truncated).toBe(true);
  expect(brief.ownership?.services).toHaveLength(OWNERSHIP_LIMIT);
  db.close();
});

test("ownership at exactly OWNERSHIP_LIMIT owned targets is not truncated", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const me = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:me",
    label: "Me",
  });
  for (let i = 0; i < OWNERSHIP_LIMIT; i += 1) {
    const svc = upsertGraphEntity<string>(db, {
      type: "service",
      externalId: `svc:${String(i)}`,
      label: `svc-${String(i)}`,
    });
    upsertGraphRelation(db, me, svc, "owns", Date.now(), OWNERSHIP_LIMIT - i);
  }

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.ownership?.truncated).toBe(false);
  expect(brief.ownership?.services).toHaveLength(OWNERSHIP_LIMIT);
  db.close();
});

test("ownership reports directories for directory-typed owns targets", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const me = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:me",
    label: "Me",
  });
  const dir = upsertGraphEntity<string>(db, {
    type: "directory",
    externalId: "dir:root:src/api",
    label: "src/api",
  });
  upsertGraphRelation(db, me, dir, "owns", Date.now(), 0.6);

  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.ownership?.directories).toEqual(["src/api"]);
  db.close();
});

// `nimbus owners` states this in EVERY brief; negotiate reads the same `owns` edges, and
// "## Ownership — services: checkout" inside a contribution brief reads as accountability.
test("the ownership section labels itself authorship-derived, unconditionally", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const me = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "person:me",
    label: "Me",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, me, svc, "owns", Date.now(), 0.8);

  const withOwnership = renderNegotiate(
    await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db)),
  );
  expect(withOwnership).toContain("authorship-derived ownership");
  expect(withOwnership).toContain("not who is formally accountable");
  db.close();

  // …and with no recorded ownership at all, where the temptation to omit it is highest.
  const empty = freshDb();
  empty.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const bare = renderNegotiate(
    await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(empty)),
  );
  expect(bare).toContain("no recorded ownership");
  expect(bare).toContain("authorship-derived ownership");
  empty.close();
});

// M2: `--person <your own id>` is still a brief about you, resolved from your own git email.
test("an explicit self subject still carries the unmapped-git-identity caveat", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)", [
    "person:me",
    "Me",
    "me@work.example",
  ]);
  // Blame indexed before the person record was linked: the SAME email exists both as the
  // person's canonical email and as an unmapped `git:` graph entity carrying `owns` edges.
  const ghost = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "git:me@work.example",
    label: "me@work.example",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, ghost, svc, "owns", Date.now(), 0.9);

  // No `mePersonIdOverride` — an override short-circuits `resolveSelfPerson` before it ever
  // consults git, so the caveat has no git email to be about.
  const brief = await runNegotiate(
    {
      personId: "person:me",
      runGitOverride: async () => "me@work.example",
      osUsernameOverride: "",
    },
    ctxFor(db),
  );

  expect(brief.subject.isOther).toBe(false);
  expect(brief.gaps.some((g) => g.detail.includes("unmapped git identity"))).toBe(true);
  db.close();
});
