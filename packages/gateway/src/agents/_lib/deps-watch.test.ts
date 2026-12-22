import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { itemPrimaryKey, upsertIndexedItem } from "../../index/item-store.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { bump, DAY, freshDb, incident, NOW, pr, service } from "./__fixtures__/deps-seed.ts";
import type { DepsPrAssessment } from "./deps-types.ts";
import {
  DEPS_WATCH_PASS_CAP,
  type DepsWatchPassOptions,
  type DepsWatchRow,
  depsWatchMarkers,
  depsWatchSummary,
  depsWatchToKey,
  runDepsWatchPass,
  selectDepsWatchCandidates,
} from "./deps-watch.ts";
import { readDepsWatchMarkers } from "./deps-watch-store.ts";

const id = (ext: string): string => itemPrimaryKey("github", ext);

/** By default every batch is stamped with the pass's `nowMs`, so a test reads one fixed time back. */
const pass = (db: Database, over: Partial<DepsWatchPassOptions> = {}) =>
  runDepsWatchPass(db, {
    threshold: 0.6,
    projectRepos: {},
    nowMs: NOW,
    clock: () => over.nowMs ?? NOW,
    ...over,
  });

/** A past lodash bump on acme/pay (service `pay`) followed by an incident on `pay`: a lodash bump then scores high. */
function seedHistory(db: Database): void {
  service(db, "pay", ["github:acme/pay"]);
  pr(db, {
    id: "past",
    number: 7,
    state: "merged",
    mergedAt: NOW - 30 * DAY,
    bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
  });
  incident(db, "pay", NOW - 29 * DAY);
}

/** An open major lodash bump: jump 1, incidents 1, reverts 0 over a known weight of 0.6 → 0.75. */
const risky = (db: Database, ext: string, number = 42): void =>
  pr(db, { id: ext, number, bumps: [bump({ from: "4.17.21", to: "5.0.0" })] });

const markers = (db: Database, exts: string[]) => readDepsWatchMarkers(db, exts.map(id));

function seedMany(db: Database, prefix: string, n: number): void {
  for (let i = 0; i < n; i++) {
    pr(db, { id: `${prefix}${String(i)}`, number: i + 1, modifiedAt: NOW - i });
  }
}

describe("W2: which PRs are selected", () => {
  test("only open, non-maintenance bot PRs with a non-empty bumps array", async () => {
    const db = freshDb();
    pr(db, { id: "open" });
    pr(db, { id: "maint", kind: "maintenance", bumps: null });
    pr(db, { id: "maint-bumps", kind: "maintenance" });
    pr(db, { id: "unparsed", bumps: null });
    pr(db, { id: "empty", bumps: [] });
    pr(db, { id: "closed", state: "closed" });
    pr(db, { id: "merged", state: "merged", mergedAt: NOW - DAY });
    pr(db, { id: "human", bot: null });
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "not-array",
      title: "t",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: {
        state: "open",
        repo: "acme/pay",
        number: 9,
        bot_pr: "dependabot",
        dependency_bumps: "x",
      },
    });
    // Selected by the SQL (a non-empty array) but no entry reads as a bump: never scored, so never deferred either.
    pr(db, { id: "unreadable", bumps: [{ nope: 1 }] });
    // A PR with no readable number is not scorable either.
    pr(db, { id: "no-number", number: 0 });
    expect([...selectDepsWatchCandidates(db).keys()].sort(codeUnitCompare)).toEqual(
      [id("no-number"), id("open"), id("unreadable")].sort(codeUnitCompare),
    );
    const r = await pass(db);
    expect(r).toEqual({ evaluated: 1, alerted: 0, deferred: 0, firstRun: true });
    expect([
      ...markers(db, ["open", "unreadable", "no-number", "closed", "merged"]).keys(),
    ]).toEqual([id("open")]);
  });

  test("a marked PR is not scored again until its to_key changes", async () => {
    const db = freshDb();
    pr(db, { id: "p" });
    expect((await pass(db)).evaluated).toBe(1);
    expect(selectDepsWatchCandidates(db).get(id("p"))).toBe("lodash\t4.17.21");
    expect(await pass(db, { nowMs: NOW + 1 })).toEqual({
      evaluated: 0,
      alerted: 0,
      deferred: 0,
      firstRun: false,
    });
    pr(db, { id: "p", bumps: [bump({ to: "4.17.22" }), bump({ package: "react", to: "19.0.0" })] });
    expect(await pass(db, { nowMs: NOW + 2 })).toEqual({
      evaluated: 1,
      alerted: 0,
      deferred: 0,
      firstRun: false,
    });
    const m = markers(db, ["p"]).get(id("p"));
    expect(m?.toKey).toBe("lodash\t4.17.22\nreact\t19.0.0");
    expect(m?.evaluatedAtMs).toBe(NOW + 2);
    expect(m?.firstRun).toBe(false);
  });

  test("a PR first seen closed or merged never gets a marker; an empty index is a no-op", async () => {
    const db = freshDb();
    expect(await pass(db)).toEqual({ evaluated: 0, alerted: 0, deferred: 0, firstRun: false });
    pr(db, { id: "c", state: "closed" });
    pr(db, { id: "m", state: "merged", mergedAt: NOW });
    expect((await pass(db)).evaluated).toBe(0);
    expect(markers(db, ["c", "m"]).size).toBe(0);
  });
});

describe("W6 / W3: the first run and the per-pass cap", () => {
  test("the first run evaluates every selected PR past the 100 cap and marks them first_run; later passes cap at 100", async () => {
    const db = freshDb();
    seedMany(db, "a", 120);
    expect(await pass(db)).toEqual({ evaluated: 120, alerted: 0, deferred: 0, firstRun: true });
    expect([...markers(db, ["a0", "a119"]).values()].map((m) => m.firstRun)).toEqual([true, true]);
    seedMany(db, "b", 110);
    expect(await pass(db, { nowMs: NOW + 1 })).toEqual({
      evaluated: DEPS_WATCH_PASS_CAP,
      alerted: 0,
      deferred: 10,
      firstRun: false,
    });
    expect(markers(db, ["b0"]).get(id("b0"))?.firstRun).toBe(false);
    expect(await pass(db, { nowMs: NOW + 2 })).toEqual({
      evaluated: 10,
      alerted: 0,
      deferred: 0,
      firstRun: false,
    });
  });

  test("an aborted pass stops between batches; the rest is deferred, not marked", async () => {
    const db = freshDb();
    seedMany(db, "a", 30);
    const ctl = new AbortController();
    ctl.abort();
    expect(await pass(db, { signal: ctl.signal })).toEqual({
      evaluated: 0,
      alerted: 0,
      deferred: 30,
      firstRun: true,
    });
    // Read twice per batch (before it and before its write): aborted from the third read, after one batch is written.
    let reads = 0;
    const afterOneBatch = {
      get aborted() {
        reads += 1;
        return reads > 2;
      },
    } as AbortSignal;
    expect(await pass(db, { signal: afterOneBatch })).toEqual({
      evaluated: 25,
      alerted: 0,
      deferred: 5,
      firstRun: true,
    });
    expect(await pass(db, { signal: new AbortController().signal })).toEqual({
      evaluated: 5,
      alerted: 0,
      deferred: 0,
      firstRun: false,
    });
  });
});

describe("an abort while a batch is assessed, and an aborted first run", () => {
  test("an abort during assessment writes nothing for that batch", async () => {
    const db = freshDb();
    seedMany(db, "a", 3);
    let reads = 0;
    const duringAssessment = {
      get aborted() {
        reads += 1;
        return reads > 1;
      },
    } as AbortSignal;
    expect(await pass(db, { signal: duringAssessment })).toEqual({
      evaluated: 0,
      alerted: 0,
      deferred: 3,
      firstRun: true,
    });
    expect(markers(db, ["a0", "a1", "a2"]).size).toBe(0);
  });

  test("stated bound: an aborted first run is not resumed as a first run; the rest is capped at 100 per pass", async () => {
    const db = freshDb();
    seedMany(db, "a", 130);
    let reads = 0;
    const afterOneBatch = {
      get aborted() {
        reads += 1;
        return reads > 2;
      },
    } as AbortSignal;
    expect(await pass(db, { signal: afterOneBatch })).toEqual({
      evaluated: 25,
      alerted: 0,
      deferred: 105,
      firstRun: true,
    });
    expect(await pass(db, { nowMs: NOW + 1 })).toEqual({
      evaluated: DEPS_WATCH_PASS_CAP,
      alerted: 0,
      deferred: 5,
      firstRun: false,
    });
    expect(markers(db, ["a0"]).get(id("a0"))?.firstRun).toBe(true);
    expect(markers(db, ["a25"]).get(id("a25"))?.firstRun).toBe(false);
    expect(markers(db, ["a129"]).size).toBe(0);
  });
});

describe("W5: the alert decision", () => {
  test("a known score at or above the threshold alerts; below does not", async () => {
    const db = freshDb();
    seedHistory(db);
    risky(db, "r");
    expect(await pass(db)).toEqual({ evaluated: 1, alerted: 1, deferred: 0, firstRun: true });
    const m = markers(db, ["r"]).get(id("r"));
    expect(m?.score).toBe(0.75);
    expect(m?.alerted).toBe(true);
    const high = freshDb();
    seedHistory(high);
    risky(high, "r");
    expect((await pass(high, { threshold: 0.8 })).alerted).toBe(0);
    expect(markers(high, ["r"]).get(id("r"))?.summary).toBeNull();
    const exact = freshDb();
    seedHistory(exact);
    risky(exact, "r");
    expect((await pass(exact, { threshold: 0.75 })).alerted).toBe(1);
  });

  test("an unknown score is stored as NULL and never alerts, even at threshold 0", async () => {
    const db = freshDb();
    pr(db, { id: "u" });
    expect((await pass(db, { threshold: 0 })).alerted).toBe(0);
    const m = markers(db, ["u"]).get(id("u"));
    expect(m?.score).toBeNull();
    expect(m?.alerted).toBe(false);
    expect(m?.summary).toBeNull();
  });
});

describe("W1: to_key and summary_json", () => {
  test("to_key is package TAB to per bump, in bump order, joined by newlines", () => {
    expect(depsWatchToKey([])).toBe("");
    const b = (p: string, to: string) => ({
      bot: "renovate",
      ecosystem: "npm",
      package: p,
      from: null,
      to,
      manifestPath: null,
      sourceRepoUrl: null,
    });
    expect(depsWatchToKey([b("b", "2"), b("a", "1")])).toBe("b\t2\na\t1");
  });

  test("a grouped PR stores the highest-scoring bump's known factors and its packages first", async () => {
    const db = freshDb();
    seedHistory(db);
    pr(db, {
      id: "g",
      bumps: [
        bump({ package: "react", from: "18.2.0", to: "18.2.1" }),
        bump({ from: "4.17.21", to: "5.0.0" }),
        bump({ package: "react", from: "18.2.0", to: "18.2.1", manifest_path: "web/package.json" }),
        bump({ package: "left-pad", from: "1.0.0", to: "1.0.1" }),
        bump({ package: "a", from: "1.0.0", to: "1.0.1" }),
        bump({ package: "b", from: "1.0.0", to: "1.0.1" }),
        bump({ package: "c", from: "1.0.0", to: "1.0.1" }),
      ],
    });
    expect((await pass(db)).alerted).toBe(1);
    expect(markers(db, ["g"]).get(id("g"))?.summary).toEqual({
      packages: ["lodash", "react", "left-pad", "a", "b"],
      factors: [
        { id: "jump", value: 1, evidence: "major version jump" },
        {
          id: "incidents",
          value: 1,
          evidence: "an incident followed a past bump of this package within 7 days",
        },
        { id: "reverts", value: 0, evidence: "no revert of 1 past bump is indexed" },
      ],
    });
  });
});

describe("depsWatchMarkers / depsWatchSummary over assembled PRs", () => {
  const row: DepsWatchRow = {
    itemId: "x",
    repo: "acme/pay",
    number: 1,
    title: "t",
    matchTitle: "t",
    url: null,
    modifiedAt: NOW,
    bot: "dependabot",
    kind: null,
    branch: null,
    headSha: null,
    mergedAt: null,
    bumps: [
      {
        bot: "dependabot",
        ecosystem: "npm",
        package: "lodash",
        from: "1",
        to: "2",
        manifestPath: null,
        sourceRepoUrl: null,
      },
    ],
    unreadableBumps: 0,
  };
  const assessed = (over: Partial<DepsPrAssessment>): DepsPrAssessment => ({
    itemId: "x",
    repo: "acme/pay",
    number: 1,
    title: "t",
    url: null,
    bot: "dependabot",
    kind: "bumps",
    reached: true,
    ci: null,
    bumps: [],
    bumpsTotal: 1,
    bumpsFilteredOut: 0,
    bumpsNotAssessed: 0,
    score: 0.9,
    ...over,
  });
  const rows = new Map([["x", row]]);

  test("a PR the assembler did not reach writes no marker, so it is retried", () => {
    expect(
      depsWatchMarkers(
        [assessed({ reached: false })],
        rows,
        { threshold: 0.6, evaluatedAtMs: NOW },
        false,
      ),
    ).toEqual([]);
    expect(
      depsWatchMarkers(
        [assessed({ itemId: "other" })],
        rows,
        { threshold: 0.6, evaluatedAtMs: NOW },
        false,
      ),
    ).toEqual([]);
  });

  test("an alerted PR with no scored bump stores no summary", () => {
    const [m] = depsWatchMarkers(
      [assessed({})],
      rows,
      { threshold: 0.6, evaluatedAtMs: NOW },
      true,
    );
    expect(m).toEqual({
      itemId: "x",
      toKey: "lodash\t2",
      evaluatedAtMs: NOW,
      score: 0.9,
      alerted: true,
      firstRun: true,
      summary: null,
    });
    expect(depsWatchSummary(assessed({}), row.bumps)).toBeNull();
  });
});
