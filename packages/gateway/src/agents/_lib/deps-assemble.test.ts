import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  bump,
  ciRun,
  codeImport,
  DAY,
  finding,
  freshDb,
  incident,
  linkRoot,
  NOW,
  ownFile,
  pr,
  service,
} from "./__fixtures__/deps-seed.ts";
import {
  assembleDepsUpdate,
  assembleDepsUpdateWith,
  type DepsAssembleOptions,
} from "./deps-assemble.ts";
import { type DepsReaders, sqlDepsReaders } from "./deps-queries.ts";
import type { DepsPrAssessment, DepsUpdateResult } from "./deps-types.ts";
import type { DepsUpstreamOutcome, DepsUpstreamRequest } from "./deps-upstream.ts";

const fetched = (totalCount: number): DepsUpstreamOutcome => ({
  kind: "fetched",
  repo: "lodash/lodash",
  to: "4.17.21",
  totalCount,
  issues: [],
  summary: `${totalCount} open issues mention 4.17.21; showing 0`,
});

const run = (db: Database, over: Partial<DepsAssembleOptions> = {}): Promise<DepsUpdateResult> =>
  assembleDepsUpdate(db, {
    projectRepos: {},
    nowMs: () => NOW,
    deadlineMs: NOW + 15_000,
    readAtMs: NOW,
    ...over,
  });

async function ok(p: Promise<DepsUpdateResult>) {
  const r = await p;
  if (!r.ok) throw new Error(r.message);
  return r;
}

const factor = (pa: DepsPrAssessment | undefined, i: number, id: string) =>
  pa?.bumps[i]?.risk.factors.find((f) => f.id === id)?.value;

/** The full picture: imports, a fixed finding, a past bump followed by an incident, CI, upstream. */
function seedFull(db: Database): void {
  service(db, "pay", ["github:acme/pay"]);
  linkRoot(db, "/src/pay", "github:acme/pay");
  codeImport(db, "/src/pay", "src/a.ts", ["lodash"]);
  codeImport(db, "/src/pay", "src/b.ts", ["lodash", "react"]);
  ownFile(db, "/src/pay", "src/a.ts", "Dana");
  finding(db, { id: "1", version: "4.17.20", fix: "4.17.21" });
  pr(db, {
    id: "open",
    number: 42,
    headSha: "abc",
    branch: "dependabot/npm_and_yarn/lodash-4.17.21",
  });
  ciRun(db, { id: "c1", headSha: "abc", conclusion: "failure" });
  pr(db, {
    id: "past",
    number: 7,
    state: "merged",
    mergedAt: NOW - 30 * DAY,
    title: "Bump lodash from 4.17.19 to 4.17.20",
    bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
  });
  incident(db, "pay", NOW - 29 * DAY);
}

describe("assembleDepsUpdate", () => {
  test("one open Dependabot PR: every section, the upstream result, the score", async () => {
    const db = freshDb();
    seedFull(db);
    const seen: DepsUpstreamRequest[][] = [];
    const r = await ok(
      run(db, {
        upstream: (reqs) => {
          seen.push([...reqs]);
          return Promise.resolve(reqs.map(() => fetched(2)));
        },
      }),
    );
    expect(seen).toEqual([[{ sourceRepoUrl: "https://github.com/lodash/lodash", to: "4.17.21" }]]);
    expect(r.scope).toEqual({
      pkg: null,
      service: null,
      matched: 1,
      assessed: 1,
      repos: ["acme/pay"],
    });
    const p = r.prs[0];
    expect(p?.ci).toEqual({ state: "failure", runs: 1, complete: true });
    const a = p?.bumps[0];
    expect(a?.jump).toBe("patch");
    expect(
      a?.imports.status === "searched" && a.imports.files.map((f) => [f.path, f.owner]),
    ).toEqual([
      ["src/a.ts", "Dana"],
      ["src/b.ts", null],
    ]);
    expect(a?.fixes.status === "matched" && a.fixes.fixed.length).toBe(1);
    expect(a?.history.past[0]?.incidents.length).toBe(1);
    expect(a?.upstream).toEqual(fetched(2));
    // jump 0.1×0.25 + imports 0.4×0.15 + incidents 1×0.2 + reverts 0×0.15 + ci 1×0.15 + upstream 0.4×0.1 = 0.475,
    // over a known weight of 1, minus the fix relief 0.2 → 0.275 → 0.28
    expect(a?.risk.score).toBe(0.28);
    expect(a?.risk.fixRelief).toBe(true);
    expect(p?.score).toBe(0.28);
  });

  test("no upstream reader: section 6 is a fixed gap and the factor unknown", async () => {
    const db = freshDb();
    seedFull(db);
    const r = await ok(run(db));
    const a = r.prs[0]?.bumps[0];
    expect(a?.upstream).toEqual({
      kind: "gap",
      code: "unavailable",
      reason: "the upstream reader is not available on this gateway; no upstream search was made",
    });
    expect(factor(r.prs[0], 0, "upstream")).toBeNull();
    expect(r.gaps.find((g) => g.code === "upstream")?.count).toBe(1);
  });

  test("a grouped Renovate PR with known and unknown bump scores: the PR score is the max of the known", async () => {
    const db = freshDb();
    seedFull(db);
    pr(db, {
      id: "renovate",
      number: 43,
      bot: "renovate",
      headSha: "def",
      modifiedAt: NOW + 1,
      bumps: [
        bump({ ecosystem: "npm", package: "lodash", from: "3.0.0", to: "4.17.21" }),
        bump({ ecosystem: "docker", package: "node", from: "18", to: "20", source_repo_url: null }),
      ],
    });
    ciRun(db, { id: "c2", headSha: "def", conclusion: "success" });
    const r = await ok(run(db));
    const p = r.prs.find((x) => x.number === 43);
    expect(p?.bumps.map((b) => b.risk.score === null)).toEqual([false, true]);
    expect(p?.score).toBe(p?.bumps[0]?.risk.score ?? -1);
    expect(p?.bumpsTotal).toBe(2);
  });

  test("gomod and an unlinked root score imports unknown, not 0", async () => {
    const db = freshDb();
    codeImport(db, "/elsewhere", "x.ts", ["lodash"]);
    pr(db, { id: "a", number: 1, repo: "acme/pay" });
    pr(db, {
      id: "b",
      number: 2,
      repo: "acme/go",
      bumps: [
        bump({ ecosystem: "gomod", package: "golang.org/x/net", from: "v0.1.0", to: "v0.2.0" }),
      ],
    });
    const r = await ok(run(db));
    for (const p of r.prs) expect(factor(p, 0, "imports")).toBeNull();
    const a = r.prs.find((p) => p.number === 1)?.bumps[0]?.imports;
    expect(a?.status === "searched" && a.scope).toBe("all_roots");
    expect(r.gaps.map((g) => g.code)).toEqual(
      expect.arrayContaining(["imports_no_linked_root", "imports_no_data"]),
    );
  });

  test("a null-ecosystem bump's findings are a Gap in both sections", async () => {
    const db = freshDb();
    finding(db, { id: "1", version: "4.17.20", fix: "4.17.21" });
    pr(db, { id: "a", bumps: [bump({ ecosystem: null })] });
    const r = await ok(run(db));
    const a = r.prs[0]?.bumps[0];
    expect(a?.fixes).toEqual({ status: "not_matched", why: "ecosystem_unknown" });
    expect(a?.target).toEqual({ status: "not_matched", why: "ecosystem_unknown" });
    expect(
      r.gaps.filter((g) => g.code === "findings_ecosystem_unknown").map((g) => g.subject),
    ).toEqual(["acme/pay#1 lodash"]);
  });

  test("incidents unknown with no owning service or no incident record; no data at all is unknown", async () => {
    const db = freshDb();
    pr(db, { id: "open", number: 42 });
    pr(db, {
      id: "past",
      number: 7,
      state: "merged",
      mergedAt: NOW - 30 * DAY,
      title: "Bump lodash",
    });
    let r = await ok(run(db));
    expect(factor(r.prs[0], 0, "incidents")).toBeNull();
    expect(r.prs[0]?.bumps[0]?.risk.score).toBeNull();
    service(db, "pay", ["github:acme/pay"]);
    r = await ok(run(db));
    expect(factor(r.prs[0], 0, "incidents")).toBeNull();
    incident(db, "pay", NOW - 100 * DAY);
    r = await ok(run(db));
    expect(factor(r.prs[0], 0, "incidents")).toBe(0);
  });

  test("an unparsed open bot PR, a maintenance PR, a missing head commit and unreadable bumps", async () => {
    const db = freshDb();
    pr(db, { id: "u", number: 1, bumps: null });
    pr(db, {
      id: "m",
      number: 2,
      bumps: null,
      kind: "maintenance",
      headSha: "x",
      modifiedAt: NOW - 1,
    });
    pr(db, { id: "n", number: 3, bumps: [bump(), { package: 5 }], modifiedAt: NOW });
    const r = await ok(run(db));
    expect(r.prs.map((p) => [p.number, p.kind, p.bumps.length, p.score])).toEqual([
      [3, "bumps", 1, null],
      [2, "maintenance", 0, null],
    ]);
    const codes = r.gaps.map((g) => [g.code, g.subject, g.count]);
    expect(codes).toContainEqual(["pr_unparsed", "acme/pay#1", null]);
    expect(codes).toContainEqual(["ci_no_head_sha", "acme/pay#3", null]);
    expect(codes).toContainEqual(["bumps_unreadable", "acme/pay#3", 1]);
  });

  test("more than 20 bumps: 20 assessed, the rest counted; <pkg> assesses only its bumps", async () => {
    const db = freshDb();
    const many = Array.from({ length: 22 }, (_, i) => bump({ package: `p${i}` }));
    pr(db, { id: "big", number: 1, bumps: many });
    const r = await ok(run(db));
    expect(r.prs[0]?.bumps.length).toBe(20);
    expect(r.prs[0]?.bumpsNotAssessed).toBe(2);
    expect(r.gaps.find((g) => g.code === "bump_cap")?.count).toBe(2);
    const one = await ok(run(db, { pkg: "P3" }));
    expect(one.prs[0]?.bumps.map((b) => b.bump.package)).toEqual(["p3"]);
    expect(one.prs[0]?.bumpsFilteredOut).toBe(21);
    expect(one.scope.pkg).toBe("P3");
  });

  test("a budget that expires mid-loop still returns, with the unreached bumps in Gaps", async () => {
    const db = freshDb();
    pr(db, {
      id: "a",
      number: 1,
      modifiedAt: NOW,
      bumps: [bump({ package: "x" }), bump({ package: "y" })],
    });
    pr(db, { id: "b", number: 2, modifiedAt: NOW - 1, bumps: [bump({ package: "z" })] });
    let calls = 0;
    // Three readings of the clock see the budget; every later one is past it.
    const nowMs = () => (calls++ < 3 ? NOW : NOW + 20_000);
    const r = await ok(run(db, { nowMs }));
    // Reads: PR 1 (ok), bump x (ok), bump y (ok), PR 2 (expired).
    const assessed = r.prs.flatMap((p) => p.bumps.map((b) => b.bump.package));
    expect(assessed).toEqual(["x", "y"]);
    expect(r.gaps.filter((g) => g.code === "budget").map((g) => [g.subject, g.count])).toEqual([
      ["acme/pay#2", 1],
    ]);
    expect(r.prs.map((p) => [p.number, p.reached, p.bumpsNotAssessed, p.ci])).toEqual([
      [1, true, 0, null],
      [2, false, 1, null],
    ]);
  });

  test("a budget that expires between two bumps of one PR counts the rest of that PR", async () => {
    const db = freshDb();
    pr(db, { id: "a", number: 1, bumps: [bump({ package: "x" }), bump({ package: "y" })] });
    let calls = 0;
    const nowMs = () => (calls++ < 2 ? NOW : NOW + 20_000);
    const r = await ok(run(db, { nowMs }));
    expect(r.prs[0]?.bumps.map((b) => b.bump.package)).toEqual(["x"]);
    expect(r.prs[0]?.bumpsNotAssessed).toBe(1);
    expect(r.gaps.find((g) => g.code === "budget")).toMatchObject({
      subject: "acme/pay#1",
      count: 1,
    });
  });

  test("an unknown --service is an error before any work (no read but the service views)", async () => {
    const db = freshDb();
    pr(db, { id: "a" });
    const calls: string[] = [];
    const real = sqlDepsReaders(db, { projectRepos: {} });
    const spied = Object.fromEntries(
      Object.entries(real).map(([k, fn]) => [
        k,
        (...args: unknown[]) => {
          calls.push(k);
          return (fn as (...a: unknown[]) => unknown)(...args);
        },
      ]),
    ) as unknown as DepsReaders;
    let upstreamCalled = false;
    const r = await assembleDepsUpdateWith(spied, {
      projectRepos: {},
      nowMs: () => NOW,
      deadlineMs: NOW + 15_000,
      readAtMs: NOW,
      service: "nope",
      upstream: () => {
        upstreamCalled = true;
        return Promise.resolve([]);
      },
    });
    expect(r.ok).toBe(false);
    expect(calls).toEqual(["serviceViews"]);
    expect(upstreamCalled).toBe(false);
  });

  test("the incident-record probe is an index read made before the upstream step", async () => {
    const db = freshDb();
    seedFull(db);
    const order: string[] = [];
    const real = sqlDepsReaders(db, { projectRepos: {} });
    const readers: DepsReaders = {
      ...real,
      hasAnyIncidentRecord: () => {
        order.push("probe");
        return real.hasAnyIncidentRecord();
      },
    };
    await assembleDepsUpdateWith(readers, {
      projectRepos: {},
      nowMs: () => NOW,
      deadlineMs: NOW + 15_000,
      readAtMs: NOW,
      upstream: (reqs) => {
        order.push("upstream");
        return Promise.resolve(reqs.map(() => fetched(0)));
      },
    });
    expect(order).toEqual(["probe", "upstream"]);
  });
});
