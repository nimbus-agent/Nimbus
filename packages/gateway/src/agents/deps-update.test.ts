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
  pr,
  service,
} from "./_lib/__fixtures__/deps-seed.ts";
import { fake, issue } from "./_lib/deps-upstream.test-helpers.ts";
import { DEPS_UPSTREAM_GAPS } from "./_lib/deps-upstream.ts";
import {
  DEPS_UPDATE_BUDGET_MS,
  type DepsUpdateContext,
  type DepsUpstreamSource,
  emitDepsUpdateBrief,
  runDepsUpdate,
} from "./deps-update.ts";

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(10);
}

function seed(db: Database): void {
  service(db, "pay", ["github:acme/pay"]);
  linkRoot(db, "/src/pay", "github:acme/pay");
  codeImport(db, "/src/pay", "src/a.ts", ["lodash"]);
  finding(db, { id: "1", version: "4.17.20", fix: "4.17.21" });
  pr(db, { id: "open", number: 42, headSha: "abc" });
  ciRun(db, { id: "c1", headSha: "abc", conclusion: "success" });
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

const ctx = (db: Database, over: Partial<DepsUpdateContext> = {}): DepsUpdateContext => ({
  db,
  projectRepos: {},
  upstream: { mode: "offline" },
  notify: () => {},
  sessionId: "s",
  now: () => NOW,
  ...over,
});

function liveSource(calls: unknown[], own: readonly string[] = []): DepsUpstreamSource {
  const { deps } = fake({
    own,
    reply: async (a) => {
      calls.push(a);
      return {
        status: "ok",
        result: { total_count: 4, incomplete_results: false, items: [issue(3, "Breaks on 22")] },
      };
    },
  });
  const { execute, githubIsDotcom, ownRepos } = deps;
  return { mode: "live", deps: { execute, githubIsDotcom, ownRepos } };
}

describe("runDepsUpdate", () => {
  test("offline: the brief is built from the index, upstream not read, mode stated", async () => {
    const db = freshDb();
    seed(db);
    const brief = await runDepsUpdate({}, ctx(db));
    expect(brief.kind).toBe("deps_update");
    expect(brief.generatedAt).toBe(NOW);
    expect(brief.latencyMs).toBeGreaterThanOrEqual(0);
    expect(brief.upstreamMode).toBe("offline");
    expect(brief.scope.repos).toEqual(["acme/pay"]);
    const b = brief.prs[0]?.bumps[0];
    expect(b?.upstream).toEqual({
      kind: "gap",
      code: "offline",
      reason: DEPS_UPSTREAM_GAPS.offline,
    });
    expect(b?.fixes.status === "matched" && b.fixes.fixed.length).toBe(1);
    // The typed gaps are kept raw; the rendered notes carry the same reasons.
    expect(brief.dataGaps.some((g) => g.code === "upstream")).toBe(true);
    expect(brief.gaps.map((g) => g.detail)).toContain(
      `upstream issues not read: ${DEPS_UPSTREAM_GAPS.offline} (1)`,
    );
    db.close();
  });

  test("live: the slot's deps are handed to the reader with this invocation's clock and deadline", async () => {
    const db = freshDb();
    seed(db);
    const calls: unknown[] = [];
    let t = NOW;
    const brief = await runDepsUpdate(
      {},
      ctx(db, { upstream: liveSource(calls), now: () => t++, budgetMs: 15_000 }),
    );
    expect(calls).toHaveLength(1);
    const up = brief.prs[0]?.bumps[0]?.upstream;
    expect(up?.kind === "fetched" && up.totalCount).toBe(4);
    expect(brief.upstreamMode).toBe("live");
    db.close();
  });

  test("an own repository and an expired budget make no call", async () => {
    const db = freshDb();
    seed(db);
    const calls: unknown[] = [];
    const own = await runDepsUpdate(
      {},
      ctx(db, { upstream: liveSource(calls, ["github:lodash/lodash"]) }),
    );
    expect(own.prs[0]?.bumps[0]?.upstream).toMatchObject({ kind: "gap", code: "own_repo" });
    const late = await runDepsUpdate({}, ctx(db, { upstream: liveSource(calls), budgetMs: 0 }));
    expect(late.prs[0]?.reached).toBe(false);
    expect(late.dataGaps.some((g) => g.code === "budget")).toBe(true);
    expect(calls).toEqual([]);
    expect(DEPS_UPDATE_BUDGET_MS).toBe(15_000);
    db.close();
  });

  test("pkg and service pass through; an unknown service throws before any read", async () => {
    const db = freshDb();
    seed(db);
    const scoped = await runDepsUpdate({ pkg: "lodash", service: "pay" }, ctx(db));
    expect(scoped.scope).toMatchObject({ pkg: "lodash", service: "pay", assessed: 1 });
    const calls: unknown[] = [];
    await expect(
      runDepsUpdate({ service: "nope" }, ctx(db, { upstream: liveSource(calls) })),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
    db.close();
  });
});

describe("emitDepsUpdateBrief", () => {
  test("depsUpdate.briefReady carries the markdown and the brief object", async () => {
    const db = freshDb();
    seed(db);
    const seen: { method: string; params: unknown }[] = [];
    const r = await emitDepsUpdateBrief(
      {},
      ctx(db, { sessionId: "s1", notify: (method, params) => seen.push({ method, params }) }),
    );
    expect(r).toEqual({ sessionId: "s1" });
    await until(() => seen.length > 0);
    expect(seen.map((s) => s.method)).toEqual(["depsUpdate.briefReady"]);
    const p = seen[0]?.params as { sessionId: string; brief: string; findings: { kind: string } };
    expect(p.sessionId).toBe("s1");
    expect(p.brief).toContain("# Dependency updates · every indexed repository");
    expect(p.brief).toContain("## Pull requests");
    expect(p.findings.kind).toBe("deps_update");
    db.close();
  });

  test("depsUpdate.briefError reports an unknown service", async () => {
    const db = freshDb();
    seed(db);
    const seen: { method: string; params: unknown }[] = [];
    await emitDepsUpdateBrief(
      { service: "nope" },
      ctx(db, { sessionId: "s2", notify: (method, params) => seen.push({ method, params }) }),
    );
    await until(() => seen.length > 0);
    expect(seen.map((s) => s.method)).toEqual(["depsUpdate.briefError"]);
    expect(seen[0]?.params).toMatchObject({ sessionId: "s2" });
    db.close();
  });

  test("the runner is handed to synthesis", async () => {
    const db = freshDb();
    seed(db);
    const seen: string[] = [];
    let prompted = false;
    await emitDepsUpdateBrief(
      {},
      ctx(db, {
        notify: (method) => seen.push(method),
        runner: {
          run: () => {
            prompted = true;
            return Promise.resolve({ ok: false as const, reason: "timeout" as const });
          },
        },
      }),
    );
    await until(() => seen.length > 0);
    expect(prompted).toBe(true);
    expect(seen).toEqual(["depsUpdate.briefReady"]);
    db.close();
  });
});
