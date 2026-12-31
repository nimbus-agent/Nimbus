import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { isRevertTitle } from "../../util/revert-title.ts";
import {
  bump,
  ciRun,
  DAY,
  freshDb,
  incident,
  NOW,
  type PrSeed,
  pr,
  service,
} from "./__fixtures__/deps-seed.ts";
import { type DepsReaders, sqlDepsReaders } from "./deps-queries.ts";
import { depsRiskFactors } from "./deps-score.ts";
import { ciSummary, historySection, prCiSection } from "./deps-sections-history.ts";
import type { DepsBump } from "./deps-types.ts";

const readers = (db: Database): DepsReaders => sqlDepsReaders(db, { projectRepos: {} });

const lodash: DepsBump = {
  bot: "dependabot",
  ecosystem: "npm",
  package: "lodash",
  from: "4.17.20",
  to: "4.17.21",
  manifestPath: "package.json",
  sourceRepoUrl: "https://github.com/lodash/lodash",
};

const history = (db: Database, b: DepsBump = lodash, r: DepsReaders = readers(db)) =>
  historySection(r, b, r.mergedBotPrs(), NOW);

/** The `incidents` factor a history yields, with incident records in the index. */
const incidentsFactor = (h: ReturnType<typeof history>) =>
  depsRiskFactors({
    jump: null,
    imports: { status: "no_import_data" },
    fixes: { status: "not_matched", why: "ecosystem_unknown" },
    history: h.section,
    incidentsKnown: h.incidentsKnown,
    anyIncidentRecord: true,
    ci: null,
    upstream: null,
  }).find((f) => f.id === "incidents")?.value;

const MERGED = NOW - 30 * DAY;

/** A merged bump of lodash on acme/pay, PR #`n`. */
const pastBump = (db: Database, n: number, over: Partial<PrSeed> = {}) =>
  pr(db, {
    id: `past-${n}`,
    number: n,
    state: "merged",
    mergedAt: MERGED,
    title: `Bump lodash from 4.0.${n} to 4.0.${n + 1}`,
    bumps: [bump({ from: `4.0.${n}`, to: `4.0.${n + 1}` })],
    ...over,
  });

describe("§4 history: past bumps", () => {
  test("merged bot PRs of the same normalized package, any repo, newest first, at most 10", () => {
    const db = freshDb();
    for (let i = 1; i <= 12; i++)
      pastBump(db, i, { mergedAt: MERGED + i * DAY, repo: i % 2 ? "acme/pay" : "acme/web" });
    pr(db, {
      id: "other",
      number: 50,
      state: "merged",
      mergedAt: NOW,
      bumps: [bump({ package: "react" })],
    });
    pr(db, { id: "open", number: 51, state: "open" });
    const h = history(db);
    expect(h.section.total).toBe(12);
    expect(h.section.past.map((p) => p.number)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
    expect(new Set(h.section.past.map((p) => p.repo))).toEqual(new Set(["acme/pay", "acme/web"]));
    expect(h.section.totalIsLowerBound).toBe(false);
  });

  test("a truncated merged scan marks the total a lower bound", () => {
    const db = freshDb();
    pastBump(db, 1);
    const r = readers(db);
    const h = historySection(r, lodash, { ...r.mergedBotPrs(), truncated: true }, NOW);
    expect(h.section).toMatchObject({ total: 1, totalIsLowerBound: true });
  });

  test("no past bump: empty history, incidents not known", () => {
    const h = history(freshDb());
    expect(h.section).toEqual({ past: [], total: 0, totalIsLowerBound: false });
    expect(h.incidentsKnown).toBe(false);
  });
});

describe("§4 history: reverts (exact title rule)", () => {
  test('isRevertTitle: exactly Revert "<title>", optionally ` (#N)`; no substring match', () => {
    const t = "Bump foo from 1.0 to 1.1";
    expect(isRevertTitle(`Revert "${t}"`, t)).toBe(true);
    expect(isRevertTitle(`Revert "${t}" (#123)`, t)).toBe(true);
    expect(isRevertTitle(`Revert "${t}" (#12a)`, t)).toBe(false);
    expect(isRevertTitle(`Revert "${t}"  (#1)`, t)).toBe(false);
    expect(isRevertTitle(`Revert "${t}" extra`, t)).toBe(false);
    expect(isRevertTitle(`revert "${t}"`, t)).toBe(false);
    // `… to 1.10` never matches a revert of `… to 1.1`, nor the reverse.
    expect(isRevertTitle('Revert "Bump foo from 1.0 to 1.10"', t)).toBe(false);
    expect(isRevertTitle(`Revert "${t}"`, "Bump foo from 1.0 to 1.10")).toBe(false);
  });

  test("a revert is an indexed PR on the SAME repo with the exact title", () => {
    const db = freshDb();
    pastBump(db, 1, { title: "Bump lodash from 1.0 to 1.1" });
    pastBump(db, 2, { title: "Bump lodash from 1.0 to 1.10", mergedAt: MERGED - DAY });
    pr(db, {
      id: "rv",
      number: 90,
      bot: null,
      bumps: null,
      title: 'Revert "Bump lodash from 1.0 to 1.1" (#1)',
    });
    pr(db, {
      id: "rv-elsewhere",
      number: 91,
      bot: null,
      bumps: null,
      repo: "acme/web",
      title: 'Revert "Bump lodash from 1.0 to 1.10"',
    });
    const h = history(db);
    const byNumber = new Map(h.section.past.map((p) => [p.number, p]));
    expect(byNumber.get(1)?.reverts).toEqual([
      { number: 90, title: 'Revert "Bump lodash from 1.0 to 1.1" (#1)' },
    ]);
    expect(byNumber.get(2)?.reverts).toEqual([]);
    expect(byNumber.get(2)?.revertsComplete).toBe(true);
  });

  test("a bump title longer than the display cap still matches its revert (compared uncapped)", () => {
    const db = freshDb();
    const long = `Bump lodash from 1.0 to 1.1 ${"x".repeat(250)}`;
    pastBump(db, 1, { title: long });
    pr(db, { id: "rv", number: 90, bot: null, bumps: null, title: `Revert "${long}" (#1)` });
    const past = history(db).section.past[0];
    expect(past?.title.length).toBe(200);
    expect(past?.reverts.map((r) => [r.number, r.title.length])).toEqual([[90, 200]]);
  });

  test("a bump title over the match cap: reverts not known (+ Gap), never 'none'", () => {
    const db = freshDb();
    const huge = `Bump lodash ${"x".repeat(1100)}`;
    pastBump(db, 1, { title: huge });
    pr(db, { id: "rv", number: 90, bot: null, bumps: null, title: `Revert "${huge}"` });
    const h = history(db);
    expect(h.section.past[0]?.reverts).toEqual([]);
    expect(h.section.past[0]?.revertsComplete).toBe(false);
    expect(h.gaps.map((g) => [g.code, g.subject])).toContainEqual([
      "reverts_title_too_long",
      "acme/pay#1",
    ]);
  });

  test("a truncated revert-candidate read: reverts not known (+ Gap), the factor unknown", () => {
    const db = freshDb();
    pastBump(db, 1);
    const r: DepsReaders = {
      ...readers(db),
      revertCandidates: () => ({ rows: [], truncated: true }),
    };
    const h = history(db, lodash, r);
    expect(h.section.past[0]?.revertsComplete).toBe(false);
    expect(h.gaps.map((g) => [g.code, g.subject])).toContainEqual([
      "reverts_truncated",
      "acme/pay",
    ]);
  });
});

describe("§4 history: incidents within 7 days after the merge", () => {
  test("window edges: at the merge and at +7 d count; 1 ms before and 7 d + 1 ms do not", () => {
    for (const [offset, counted] of [
      [0, true],
      [7 * DAY, true],
      [-1, false],
      [7 * DAY + 1, false],
    ] as const) {
      const db = freshDb();
      service(db, "pay", ["github:acme/pay"]);
      pastBump(db, 1);
      incident(db, "pay", MERGED + offset);
      const h = history(db);
      expect(h.section.past[0]?.incidents.length).toBe(counted ? 1 : 0);
      expect(h.incidentsKnown).toBe(true);
    }
  });

  test("an incident of a service that does not own the repo does not count", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    service(db, "web", ["github:acme/web"]);
    pastBump(db, 1);
    incident(db, "web", MERGED + DAY);
    const h = history(db);
    expect(h.section.past[0]?.owningServices).toEqual(["pay"]);
    expect(h.section.past[0]?.incidents).toEqual([]);
  });

  test("no owning service, or a past bump with no merge time: incidents not known (+ Gap)", () => {
    const db = freshDb();
    pastBump(db, 1);
    expect(history(db).incidentsKnown).toBe(false);
    service(db, "pay", ["github:acme/pay"]);
    pr(db, {
      id: "nomerge",
      number: 2,
      state: "merged",
      title: "Bump lodash from 4.0.2 to 4.0.3",
      bumps: [bump()],
    });
    const h = history(db);
    expect(h.incidentsKnown).toBe(false);
    expect(h.gaps.map((g) => [g.code, g.subject])).toContainEqual([
      "history_no_merged_at",
      "acme/pay#2",
    ]);
  });

  test("a truncated read whose kept records start after the window: incidents unknown, never 0", () => {
    const db = freshDb();
    service(db, "pay", ["github:acme/pay"]);
    pastBump(db, 1, { mergedAt: NOW - DAY });
    // 501 newer records: the window's own incident is never read.
    for (let i = 0; i < 501; i++) incident(db, "pay", NOW + 30 * DAY + i);
    incident(db, "pay", NOW - DAY + 1);
    const h = history(db);
    const codes = h.gaps.map((g) => [g.code, g.subject]);
    expect(codes).toContainEqual(["history_incidents_truncated", "pay"]);
    expect(codes).toContainEqual(["history_incidents_partial", "acme/pay#1"]);
    expect(h.section.past[0]?.incidents.length).toBe(0);
    expect(h.section.past[0]?.incidentsComplete).toBe(false);
    expect(h.incidentsKnown).toBe(false);
    expect(incidentsFactor(h)).toBeNull();
  });

  test("a truncated read that still covers the window: the bump's incidents count (0 or 1)", () => {
    const base = NOW - 10 * DAY;
    for (const [inWindow, value] of [
      [false, 0],
      [true, 1],
    ] as const) {
      const db = freshDb();
      service(db, "pay", ["github:acme/pay"]);
      // Kept records run from base + 1 ms; the merge is after that, so its window was read in full.
      for (let i = 0; i <= 500; i++) incident(db, "pay", base + i);
      if (inWindow) incident(db, "pay", NOW - 8 * DAY + 5);
      pastBump(db, 1, { mergedAt: NOW - 8 * DAY });
      const h = history(db);
      expect(h.section.past[0]?.incidentsComplete).toBe(true);
      expect(h.incidentsKnown).toBe(true);
      expect(incidentsFactor(h)).toBe(value);
    }
  });

  test("a window still open at read time: no incident yet is unknown, an incident already found counts", () => {
    for (const [found, value] of [
      [false, null],
      [true, 1],
    ] as const) {
      const db = freshDb();
      service(db, "pay", ["github:acme/pay"]);
      incident(db, "pay", NOW - 30 * DAY);
      if (found) incident(db, "pay", NOW - 2 * DAY);
      pastBump(db, 1, { mergedAt: NOW - 3 * DAY });
      const h = history(db);
      expect(h.section.past[0]?.incidentsComplete).toBe(false);
      expect(h.incidentsKnown).toBe(false);
      expect(h.gaps.map((g) => g.code)).toContain("history_window_open");
      expect(incidentsFactor(h)).toBe(value);
    }
  });
});

describe("§4 undated incidents", () => {
  test("an undated incident record (kept or cut by the cap) makes no-incident unknown; a dated one still counts", () => {
    for (const [found, value] of [
      [false, null],
      [true, 1],
    ] as const) {
      const db = freshDb();
      service(db, "pay", ["github:acme/pay"]);
      incident(db, "pay", null);
      if (found) incident(db, "pay", NOW - 8 * DAY + 5);
      pastBump(db, 1, { mergedAt: NOW - 8 * DAY });
      const h = history(db);
      expect(h.section.past[0]?.incidentsComplete).toBe(false);
      expect(h.gaps.map((g) => g.code)).toContain("history_incidents_undated");
      expect(h.gaps.map((g) => g.code)).not.toContain("history_incidents_partial");
      expect(incidentsFactor(h)).toBe(value);
    }
  });
});

describe("§5 CI", () => {
  test("ciSummary: the latest run per workflow; failure > running > all success; else unknown", () => {
    const run = (workflow: string, conclusion: string, modifiedAt: number) => ({
      workflow,
      conclusion,
      modifiedAt,
    });
    const all = (...rows: ReturnType<typeof run>[]) => ({ rows, truncated: false });
    // newest first, as the reader returns them
    expect(
      ciSummary(all(run("a", "success", 3), run("a", "failure", 1), run("b", "success", 2))),
    ).toEqual({ state: "success", runs: 2, complete: true });
    expect(ciSummary(all(run("a", "failure", 3), run("b", "running", 2))).state).toBe("failure");
    expect(ciSummary(all(run("a", "success", 3), run("b", "running", 2))).state).toBe("running");
    expect(ciSummary(all(run("a", "success", 3), run("b", "cancelled", 2))).state).toBe("unknown");
    expect(ciSummary(all())).toEqual({ state: "unknown", runs: 0, complete: true });
  });

  test("ciSummary over a truncated read keeps only a failure; success and running become unknown", () => {
    const run = (workflow: string, conclusion: string) => ({ workflow, conclusion, modifiedAt: 1 });
    const cut = (...rows: ReturnType<typeof run>[]) => ({ rows, truncated: true });
    expect(ciSummary(cut(run("a", "success")))).toEqual({
      state: "unknown",
      runs: 1,
      complete: false,
    });
    expect(ciSummary(cut(run("a", "success"), run("b", "running"))).state).toBe("unknown");
    expect(ciSummary(cut(run("a", "success"), run("b", "failure"))).state).toBe("failure");
  });

  test("this PR: runs on its repo and head_sha only; no head_sha → null", () => {
    const db = freshDb();
    ciRun(db, { id: "1", headSha: "abc", conclusion: "failure", workflow: "test" });
    ciRun(db, { id: "2", headSha: "abc", conclusion: "success", workflow: "lint" });
    ciRun(db, {
      id: "3",
      headSha: "abc",
      conclusion: "success",
      workflow: "test",
      repo: "acme/web",
    });
    ciRun(db, { id: "4", headSha: "zzz", conclusion: "failure" });
    const r = readers(db);
    const base = { repo: "Acme/Pay", headSha: "abc" };
    expect(prCiSection(r, base)).toEqual({ state: "failure", runs: 2, complete: true });
    expect(prCiSection(r, { ...base, headSha: null })).toBeNull();
  });

  test("past bumps: matched by branch on the same repo only; unmatched counted in Gaps", () => {
    const db = freshDb();
    pastBump(db, 1, { branch: "dependabot/npm_and_yarn/lodash-4.0.2" });
    pastBump(db, 2, { mergedAt: MERGED - DAY });
    ciRun(db, { id: "1", branch: "dependabot/npm_and_yarn/lodash-4.0.2", conclusion: "success" });
    ciRun(db, {
      id: "2",
      branch: "dependabot/npm_and_yarn/lodash-4.0.2",
      conclusion: "failure",
      repo: "acme/web",
    });
    const h = history(db);
    expect(h.section.past.map((p) => p.ci)).toEqual([
      { state: "success", runs: 1, complete: true },
      null,
    ]);
    expect(h.gaps.filter((g) => g.code === "ci_past_unknown").map((g) => g.count)).toEqual([1]);
  });
});
