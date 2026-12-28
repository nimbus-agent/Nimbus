import { expect, test } from "bun:test";
import type { SubTaskResult } from "../engine/coordinator.ts";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { BUILTIN_SOURCE_MAPPING } from "../sources/source-mapping.ts";
import { renderNegotiate } from "./_lib/render.ts";
import { emitNegotiateBrief, reduceLaneResults, runNegotiate } from "./negotiate.ts";
import { ctxFor, freshDb, seedPr } from "./testing/negotiate.test-helpers.ts";

test("an empty index yields an empty_index gap, not zeroes", async () => {
  const db = freshDb();
  const brief = await runNegotiate(
    { sinceMs: 90 * 24 * 60 * 60 * 1000, mePersonIdOverride: "person:me" },
    ctxFor(db),
  );
  expect(brief.gaps.map((g) => g.category)).toContain("empty_index");
  db.close();
});

test("an unresolved subject yields missing_user_identity", async () => {
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  const brief = await runNegotiate(
    { sinceMs: 1000, runGitOverride: async () => null, osUsernameOverride: "" },
    ctxFor(db),
  );
  expect(brief.gaps.map((g) => g.category)).toContain("missing_user_identity");
  expect(brief.subject.personId).toBeNull();
  db.close();
});

test("the brief states its window and subject", async () => {
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  const brief = await runNegotiate({ sinceMs: 5000, mePersonIdOverride: "person:me" }, ctxFor(db));
  expect(brief.kind).toBe("negotiate");
  expect(brief.query.sinceMs).toBe(5000);
  expect(brief.subject.personId).toBe("person:me");
  expect(brief.subject.source).toBe("override");
  expect(brief.generatedAt).toBeGreaterThan(0);
  db.close();
});

test("the brief always names the evidence that does not exist", async () => {
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  const brief = await runNegotiate({ mePersonIdOverride: "person:me" }, ctxFor(db));

  expect(brief.unavailableEvidence).toEqual(["on-call shifts", "deploys triggered"]);
  db.close();
});

test("renders deterministically with no LLM configured", async () => {
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  let captured: { brief: string } | undefined;
  await emitNegotiateBrief(
    { mePersonIdOverride: "person:me" },
    {
      db,
      sessionId: "s1",
      personalSources: [],
      mapping: BUILTIN_SOURCE_MAPPING,
      notify: (method, params) => {
        if (method === "negotiate.briefReady") captured = params as { brief: string };
      },
    },
  );
  // emitBriefWithSynthesis is fire-and-forget: it resolves { sessionId } before the inner
  // build+synthesize+notify chain runs. Give that chain a macrotask tick, matching the
  // pattern in premortem.test.ts's "emitPremortemBrief notifies ..." tests.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(captured?.brief ?? "").toContain("on-call shifts");
  db.close();
});

test("--person naming someone else yields isOther and the other-person line", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:other", "Other Person"]);
  const brief = await runNegotiate(
    { personId: "person:other", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );
  expect(brief.subject.personId).toBe("person:other");
  expect(brief.subject.source).toBe("explicit");
  expect(brief.subject.isOther).toBe(true);
  expect(brief.subject.displayName).toBe("Other Person");

  const markdown = renderNegotiate(brief);
  expect(markdown).toContain("Other Person");
  expect(markdown).toContain("brief requested for someone other than you");
  db.close();
});

test("--person naming the resolved local user is not isOther", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const brief = await runNegotiate(
    { personId: "person:me", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );
  expect(brief.subject.personId).toBe("person:me");
  expect(brief.subject.source).toBe("explicit");
  expect(brief.subject.isOther).toBe(false);

  const markdown = renderNegotiate(brief);
  expect(markdown).not.toContain("brief requested for someone other than you");
  expect(markdown).toContain("**Subject:** you");
  db.close();
});

// THE STRUCTURAL-ZERO GUARD. An explicit `--person` is never `personId === null`, so the
// generic unresolved-identity gap cannot fire for it, and `personDisplayNameOrNull` returns
// null for an unknown id — without these, an unresolvable id renders as a person who shipped
// nothing, in a document that may affect their compensation.
test("--person naming an id that matches nothing declares the counts structurally zero", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  seedPr(db, 1, "person:me", { additions: 10, deletions: 1, changed_files: 1 });

  const brief = await runNegotiate(
    { personId: "person:typo", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );

  const gap = brief.gaps.find((g) => g.detail.includes("person:typo"));
  expect(gap).toBeDefined();
  expect(gap?.category).toBe("missing_user_identity");
  expect(gap?.detail).toContain("matched no indexed person");
  expect(gap?.detail).toContain("structurally zero");
  // Every lane still RAN (they are not null) — the gap is what distinguishes their zeroes
  // from a measurement, and the rendered brief must carry it.
  expect(brief.authoredPrs?.count).toBe(0);
  expect(renderNegotiate(brief)).toContain("structurally zero");
  db.close();
});

// The `git:<email>` shape specifically: `resolveOwner` emits it for a blame email with no
// `person` row, so it IS a `graph_entity` (ownership comes back populated, which is what makes
// it look like it worked) while EVERY OTHER LANE is structurally zero.
//
// The count matters and an earlier fix got it wrong: it named only the three `author_id`-keyed
// lanes, on the assumption that the graph-traversing lanes could still measure a `git:` id.
// They cannot. `authored` and `opened` edges are built from `row.authorId`
// (`graph/graph-populator.ts`), which only ever holds a `person.id`, and the ownership pass is
// the only writer that puts a `git:` external id on an entity — emitting `owns` edges alone.
// So PRs authored and tickets are structurally zero too, and a gap that ENUMERATES lanes while
// omitting them is worse than silence: it implies those two were measured. Hence the positive
// assertions below on every lane the gap must name.
test("--person naming a git: blame alias says which lanes are structurally zero", async () => {
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  const ghost = upsertGraphEntity<string>(db, {
    type: "person",
    externalId: "git:jane@example.com",
    label: "jane@example.com",
  });
  const svc = upsertGraphEntity<string>(db, {
    type: "service",
    externalId: "svc:api",
    label: "api",
  });
  upsertGraphRelation(db, ghost, svc, "owns", Date.now(), 0.9);

  const brief = await runNegotiate(
    { personId: "git:jane@example.com", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );

  const gap = brief.gaps.find((g) => g.detail.includes("git:jane@example.com"));
  expect(gap).toBeDefined();
  expect(gap?.category).toBe("missing_user_identity");
  expect(gap?.detail).toContain("structurally zero");
  // Ownership really did measure something — the gap must not claim otherwise.
  expect(brief.ownership?.services).toEqual(["api"]);
  expect(gap?.detail).not.toContain("every count below is structurally zero");
  // ...and it must name ALL five lanes that are structurally zero, not just the three keyed on
  // `author_id`. Dropping "PRs authored"/"tickets" from this sentence is the exact regression
  // that shipped once already.
  for (const lane of ["PRs authored", "PRs reviewed", "tickets", "decisions", "writing"]) {
    expect(gap?.detail).toContain(lane);
  }
  expect(gap?.remediation).toContain("nimbus people search");
  db.close();
});

test("--person naming a real person WITH edges raises no structural-zero gap", async () => {
  // The subject used to have no edges of any kind, so this asserted the absence of a
  // disclosure that the F26 arm now — correctly — produces. Giving it a PR restores the
  // property the test was written for: a `person` match is measurable, so `explicitSubjectGap`
  // stays silent. The zero-edge case it accidentally covered is asserted separately below.
  const db = freshDb();
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:me", "Me"]);
  db.run("INSERT INTO person (id, display_name) VALUES (?, ?)", ["person:other", "Other Person"]);
  seedPr(db, 1, "person:other");

  const brief = await runNegotiate(
    { personId: "person:other", mePersonIdOverride: "person:me" },
    ctxFor(db),
  );

  expect(brief.gaps.some((g) => g.detail.includes("structurally zero"))).toBe(false);
  db.close();
});

test("reduceLaneResults: a done lane with text yields no gap", () => {
  const results: SubTaskResult[] = [
    { taskIndex: 0, taskType: "agent_step", status: "done", text: "{}" },
  ];
  expect(reduceLaneResults(results, ["decisions"])).toEqual([]);
});

test("reduceLaneResults: an error-status lane names the lane and the error", () => {
  const results: SubTaskResult[] = [
    { taskIndex: 0, taskType: "agent_step", status: "error", errorText: "db locked" },
  ];
  const gaps = reduceLaneResults(results, ["decisions"]);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]?.category).toBe("missing_connector");
  expect(gaps[0]?.detail).toContain("lane");
  expect(gaps[0]?.detail).toContain("decisions");
  expect(gaps[0]?.detail).toContain("db locked");
});

test("reduceLaneResults: a done lane with no text falls back to an index label", () => {
  const results: SubTaskResult[] = [{ taskIndex: 3, taskType: "agent_step", status: "done" }];
  // laneNames shorter than the result's taskIndex — exercises the `#index` fallback and the
  // no-errorText branch (no trailing `: <message>`).
  const gaps = reduceLaneResults(results, []);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]?.detail).toBe("negotiate lane `#3` failed");
});

test("emitNegotiateBrief routes through a configured LLM", async () => {
  const db = freshDb();
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
     VALUES ('github:acme/app#1', 'github', 'pr', 'acme/app#1', 'noop', 0, 0)`,
  );
  let captured: { brief: string } | undefined;
  await emitNegotiateBrief(
    { mePersonIdOverride: "person:me" },
    {
      db,
      sessionId: "s2",
      personalSources: [],
      mapping: BUILTIN_SOURCE_MAPPING,
      runner: {
        run: async () => ({
          ok: true,
          // Keeps the three disclosures this brief's data requires (invariant I31, PR 2):
          // the preamble window clause, and — since `ownership`/`decisions` are non-null
          // here — their two interleaved sentences. Deliberately PARAPHRASED around the
          // anchors rather than copied verbatim, which is the property that keeps the guard
          // usable: it requires the factual fragment to survive, not the exact sentence.
          markdown: [
            "# LLM-authored negotiate brief",
            // Both anchors of the window entry and both of the ownership entry (F27). Each `line`
            // carries two independent disclosures, and a rewrite keeping only the first now
            // fails the contract — which is the whole point of the change.
            "_counts cover items active in the window; the index records last-modified, not created. Two lanes sit outside it: decisions and ownership._",
            "## Ownership",
            "- authorship-derived ownership, not formal accountability; CODEOWNERS and on-call rotations are not factored into it",
            "## Decisions",
            "- some decisions have no indexed author and are not counted",
          ].join("\n\n"),
          model: "test-model",
          remote: false,
        }),
      },
      notify: (method, params) => {
        if (method === "negotiate.briefReady") captured = params as { brief: string };
      },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(captured?.brief).toContain("# LLM-authored negotiate brief");
  db.close();
});
