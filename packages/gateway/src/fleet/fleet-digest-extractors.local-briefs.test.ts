import { describe, expect, test } from "bun:test";
import { summarizeBrief } from "./fleet-digest-extractors.ts";

const base = { agentVersion: 1, generatedAt: 0, latencyMs: 0, gaps: [] };

describe("gateway-local briefs", () => {
  test("glossary keys on term and lifts stats to metrics", () => {
    const json = JSON.stringify({
      ...base,
      kind: "glossary",
      query: { term: null, limit: 20 },
      mode: "list",
      entries: [{ term: "vault" }, { term: "brief" }],
      matchedVia: null,
      suggestions: [],
      stats: { total: 9, pending: 2, vetoed: 1, manual: 3, lastPassAt: null },
    });
    const s = summarizeBrief("agents.glossary", json);
    expect(s?.keys).toEqual(["brief", "vault"]);
    expect(s?.metrics).toMatchObject({
      total: 9,
      pending: 2,
      vetoed: 1,
      manual: 3,
      entries_listed: 2,
    });
  });

  test("ownership keys on owner externalId and is EMPTY in coverage mode", () => {
    const coverage = {
      lastPassAt: null,
      lastDurationMs: 0,
      rootsTotal: 2,
      rootsCovered: 1,
      rootsWithRemote: 1,
      filesCovered: 40,
      filesExcluded: 3,
      servicesBound: 1,
      ownersEmitted: 5,
      entitiesReaped: 0,
    };
    const withTarget = JSON.stringify({
      ...base,
      kind: "ownership",
      query: { path: "src", service: null, itemUrl: null },
      target: {
        kind: "directory",
        displayPath: "src",
        owners: [{ externalId: "git:a@b.c", label: "A", share: 1, resolved: true }],
        ownerCount: 1,
        ownersAboveFloor: 1,
        truncated: false,
      },
      parentDirectory: null,
      service: null,
      coverage,
    });
    const summaryMode = JSON.stringify({
      ...base,
      kind: "ownership",
      query: { path: null, service: null, itemUrl: null },
      target: null,
      parentDirectory: null,
      service: null,
      coverage,
    });
    expect(summarizeBrief("agents.ownership", withTarget)?.keys).toEqual(["git:a@b.c"]);
    expect(summarizeBrief("agents.ownership", summaryMode)?.keys).toEqual([]);
    expect(summarizeBrief("agents.ownership", summaryMode)?.metrics).toMatchObject({
      files_covered: 40,
      files_excluded: 3,
      roots_covered: 1,
      owners_emitted: 5,
    });
  });

  test("a malformed ownership target is a shape failure, not coverage mode", () => {
    const coverage = {
      lastPassAt: null,
      lastDurationMs: 0,
      rootsTotal: 1,
      rootsCovered: 1,
      rootsWithRemote: 0,
      filesCovered: 1,
      filesExcluded: 0,
      servicesBound: 0,
      ownersEmitted: 0,
      entitiesReaped: 0,
    };
    const withTarget = (target: unknown) =>
      JSON.stringify({
        ...base,
        kind: "ownership",
        query: { path: null, service: null, itemUrl: null },
        target,
        parentDirectory: null,
        service: null,
        coverage,
      });
    // null is the ONLY legitimate empty case.
    expect(summarizeBrief("agents.ownership", withTarget(null))?.keys).toEqual([]);
    // These are corrupted rows and must NOT be reported as "no owners".
    expect(summarizeBrief("agents.ownership", withTarget("oops"))).toBeUndefined();
    expect(summarizeBrief("agents.ownership", withTarget([]))).toBeUndefined();
    expect(summarizeBrief("agents.ownership", withTarget(7))).toBeUndefined();
  });

  test("decisions keys on entry id", () => {
    const json = JSON.stringify({
      ...base,
      kind: "decisions",
      query: { sinceMs: 0, service: null, minConfidence: 0, explain: false },
      entries: [{ id: "d1" }],
      stats: {
        total: 4,
        pending: 1,
        extracted: 3,
        vetoed: 0,
        lastPassAt: null,
        truncatedSources: 2,
      },
    });
    const s = summarizeBrief("agents.decisions", json);
    expect(s?.keys).toEqual(["d1"]);
    expect(s?.metrics).toMatchObject({ total: 4, pending: 1, extracted: 3, truncated_sources: 2 });
  });

  test("a glossary brief missing stats yields undefined, not a throw", () => {
    const json = JSON.stringify({ ...base, kind: "glossary", entries: [] });
    expect(summarizeBrief("agents.glossary", json)).toBeUndefined();
  });

  test("the changelog extractor tracks entry identities and per-category counts", () => {
    // `counts` is the TRUE pre-cap total for the window (`ChangelogCounts`'s own doc comment);
    // the entry arrays are capped at `CHANGELOG_CATEGORY_CAP` and can legitimately be shorter.
    // `mergedPrs: 53` here vs. two LISTED entries below is that gap, deliberately reproduced
    // rather than "fixed" by making the two agree — metrics must come from `counts`, never from
    // `.length`.
    const json = JSON.stringify({
      ...base,
      kind: "changelog",
      query: { sinceMs: 0, nowMs: 0, service: null },
      counts: { mergedPrs: 53, deployments: 1, incidentsOpened: 0, incidentsResolved: 2 },
      mergedPrs: [{ id: "github:1" }, { id: "github:2" }],
      deployments: [{ id: "gha:9" }],
      incidentsOpened: [],
      incidentsResolved: [{ id: "pd:1" }],
      indexTimedCount: 0,
      nonGithubMergedPrs: 0,
      truncatedCount: 51,
    });
    const s = summarizeBrief("agents.changelog", json);
    // `summary()` sorts with `codeUnitCompare` — NOT insertion order.
    expect(s?.keys).toEqual(["gha:9", "github:1", "github:2", "pd:1"]);
    expect(s?.metrics).toEqual({
      mergedPrs: 53,
      deployments: 1,
      incidentsOpened: 0,
      incidentsResolved: 2,
    });
  });

  test("a brief of the wrong kind is not summarizable", () => {
    expect(
      summarizeBrief("agents.changelog", JSON.stringify({ kind: "ownership" })),
    ).toBeUndefined();
  });

  /**
   * The four shape guards, each exercised on its own.
   *
   * `summarizeBrief` answers `undefined` for both "this JSON did not parse" and "this JSON is
   * not the shape I expect" because the caller's response to either is identical — disclose the
   * brief as not summarizable rather than drop it. That makes the guards easy to leave untested:
   * every one of them returns the same value the happy path returns on malformed input, so a
   * regression that removed one would not change any existing assertion here. Each case below
   * is a `changelog` brief that is well-formed EXCEPT for one field, so it can only fail for
   * the reason it names.
   */
  const changelogBrief = (over: Record<string, unknown>): string =>
    JSON.stringify({
      ...base,
      kind: "changelog",
      query: { sinceMs: 0, nowMs: 0, service: null },
      counts: { mergedPrs: 1, deployments: 0, incidentsOpened: 0, incidentsResolved: 0 },
      mergedPrs: [{ id: "github:1" }],
      deployments: [],
      incidentsOpened: [],
      incidentsResolved: [],
      indexTimedCount: 0,
      nonGithubMergedPrs: 0,
      truncatedCount: 0,
      ...over,
    });

  test("the control: the brief this suite mutates IS summarizable when untouched", () => {
    // Without this, a typo in `changelogBrief` would make all four guard tests below pass for
    // the wrong reason — they would be rejecting a brief that was malformed to begin with.
    expect(summarizeBrief("agents.changelog", changelogBrief({}))?.metrics).toEqual({
      mergedPrs: 1,
      deployments: 0,
      incidentsOpened: 0,
      incidentsResolved: 0,
    });
  });

  test("a missing `counts` object is not summarizable", () => {
    expect(summarizeBrief("agents.changelog", changelogBrief({ counts: null }))).toBeUndefined();
  });

  test("a `counts` field that is not a number is not summarizable", () => {
    // A string where a number belongs is the shape connector-written JSON actually produces;
    // reporting it as a metric would put a non-numeric value into a delta comparison.
    expect(
      summarizeBrief(
        "agents.changelog",
        changelogBrief({
          counts: { mergedPrs: "1", deployments: 0, incidentsOpened: 0, incidentsResolved: 0 },
        }),
      ),
    ).toBeUndefined();
  });

  test("an entry field that is not an array is not summarizable", () => {
    expect(
      summarizeBrief("agents.changelog", changelogBrief({ deployments: { id: "gha:9" } })),
    ).toBeUndefined();
  });

  test("an entry whose `id` is not a string is not summarizable", () => {
    expect(
      summarizeBrief("agents.changelog", changelogBrief({ mergedPrs: [{ id: 42 }] })),
    ).toBeUndefined();
  });

  // `Number.isFinite` alone admitted the whole real line. Every value these extractors read is a
  // COUNT, so -1 and 1.5 are as unreadable as "1" — and a count is the one thing a digest
  // compares between runs, so publishing an impossible one is worse than declining the brief.
  test("a negative count is not summarizable", () => {
    expect(
      summarizeBrief(
        "agents.changelog",
        changelogBrief({
          counts: { mergedPrs: -1, deployments: 0, incidentsOpened: 0, incidentsResolved: 0 },
          mergedPrs: [],
        }),
      ),
    ).toBeUndefined();
  });

  test("a fractional count is not summarizable", () => {
    expect(
      summarizeBrief(
        "agents.changelog",
        changelogBrief({
          counts: { mergedPrs: 1, deployments: 1.5, incidentsOpened: 0, incidentsResolved: 0 },
        }),
      ),
    ).toBeUndefined();
  });

  test("a count below its own listed entry count is not summarizable", () => {
    // The display cap makes a listed array SHORTER than its count, never longer — `counts` is
    // the pre-cap total. A brief claiming 1 merged PR while listing 2 contradicts itself, and
    // digesting it would publish a number its own entry list disproves.
    expect(
      summarizeBrief(
        "agents.changelog",
        changelogBrief({ mergedPrs: [{ id: "github:1" }, { id: "github:2" }] }),
      ),
    ).toBeUndefined();
  });

  test("a count ABOVE its listed entry count is still summarizable — that is the cap", () => {
    // The positive control for the check above: truncation is the normal case, not an error.
    const s = summarizeBrief(
      "agents.changelog",
      changelogBrief({
        counts: { mergedPrs: 53, deployments: 0, incidentsOpened: 0, incidentsResolved: 0 },
      }),
    );
    expect(s?.metrics["mergedPrs"]).toBe(53);
    expect(s?.keys).toEqual(["github:1"]);
  });
});
