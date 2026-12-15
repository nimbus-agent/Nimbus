/**
 * Phase 12 slice 6 (U3, U4, U5, U8): the dependency-bot PR pass, called directly with a fake GitHub
 * (global fetch) and real SQLite. Back-off and the cursor are in `github-bot-prs.backoff.test.ts`; the
 * sync-level wiring (order, etag, GHES, carried keys) in `github-bot-prs.sync.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { UnauthenticatedError } from "../sync/types.ts";
import type { BotPrRun } from "./github-bot-prs.ts";
import {
  botHit,
  details,
  fullPage,
  gh,
  HOUR,
  harness,
  installFakeGithub,
  iso,
  MIN,
  meta,
  NOW,
  q,
  repoOf,
  restoreFetch,
  rotationZero,
  route,
  search,
  searches,
} from "./testing/github-bot-prs-harness.ts";

beforeEach(installFakeGithub);
afterEach(restoreFetch);

describe("bot-PR pass: queries and cadence", () => {
  test("a first run issues the open and the year-of-closed search per bot, with the exact queries", async () => {
    const { run } = harness(["o/r"]);
    const out = await run(null);
    expect(searches().map(q)).toEqual([
      "repo:o/r is:pr is:open author:app/dependabot",
      "repo:o/r is:pr is:closed author:app/dependabot closed:>=2025-12-15",
      "repo:o/r is:pr is:open author:app/renovate",
      "repo:o/r is:pr is:closed author:app/renovate closed:>=2025-12-15",
    ]);
    for (const u of searches()) {
      const p = new URL(u).searchParams;
      expect([p.get("sort"), p.get("order"), p.get("per_page"), p.get("page")]).toEqual([
        "updated",
        "desc",
        "100",
        "1",
      ]);
    }
    expect(out).toEqual([["o/r", NOW, NOW]]);
  });

  test("a later run issues one updated:>= search per bot, ten minutes before the last run", async () => {
    const { run } = harness(["o/r"]);
    const last = NOW - 61 * MIN;
    const out = await run([["o/r", last, last]]);
    expect(searches().map(q)).toEqual([
      `repo:o/r is:pr author:app/dependabot updated:>=${iso(last - 10 * MIN)}`,
      `repo:o/r is:pr author:app/renovate updated:>=${iso(last - 10 * MIN)}`,
    ]);
    expect(out).toEqual([["o/r", NOW, NOW]]);
  });

  test("a repo run less than 60 minutes ago is not due", async () => {
    const { run } = harness(["o/r"]);
    const out = await run([["o/r", NOW - 59 * MIN, NOW - 59 * MIN]]);
    expect(gh.seen).toEqual([]);
    expect(out).toEqual([["o/r", NOW - 59 * MIN, NOW - 59 * MIN]]);
  });

  test("a new repo starts only while fewer than 6 searches were used: two first runs, the third waits", async () => {
    const { run } = harness(["a/one", "b/two", "c/three"]);
    const out = await run(null, rotationZero(3));
    expect(searches()).toHaveLength(8);
    expect([...new Set(searches().map(repoOf))]).toEqual(["a/one", "b/two"]);
    expect(out).toEqual([
      ["a/one", rotationZero(3), rotationZero(3)],
      ["b/two", rotationZero(3), rotationZero(3)],
    ]);
  });

  test("never-tried repos go by name rotated by the hour, so no repo is first every hour", async () => {
    const { run } = harness(["a/one", "b/two", "c/three"]);
    const firstAt = async (t: number): Promise<string | undefined> => {
      installFakeGithub();
      await run(null, t);
      return repoOf(searches()[0] ?? "");
    };
    const t0 = rotationZero(3);
    expect(await firstAt(t0)).toBe("a/one");
    expect(await firstAt(t0 + HOUR)).toBe("b/two");
    expect(await firstAt(t0 + 2 * HOUR)).toBe("c/three");
  });

  test("the three oldest later-run repos complete and the newest waits", async () => {
    const { run } = harness(["a/a", "b/b", "c/c", "d/d"]);
    const at = (repo: string, m: number): BotPrRun => [repo, NOW - m * MIN, NOW - m * MIN];
    const out = await run([at("a/a", 70), at("b/b", 200), at("c/c", 90), at("d/d", 300)]);
    expect(searches()).toHaveLength(6);
    expect([...new Set(searches().map(repoOf))]).toEqual(["d/d", "b/b", "c/c"]);
    expect(new Map(out.map(([r, l]) => [r, l]))).toEqual(
      new Map([
        ["a/a", NOW - 70 * MIN],
        ["b/b", NOW],
        ["c/c", NOW],
        ["d/d", NOW],
      ]),
    );
  });

  test("more watched repos than the cap warns once with the dropped count", async () => {
    const { run, logs } = harness([], { dropped: 3 });
    await run(null);
    expect(logs.filter((l) => l.level === "warn").map((l) => l.obj["dropped"])).toEqual([3]);
  });
});

describe("bot-PR pass: paging, failures and limits", () => {
  test("a full page is followed to at most three pages, and more is logged as capped", async () => {
    const { run, logs } = harness(["o/r"]);
    route((repo, bot, _q, page) => (bot === "renovate" ? search([]) : fullPage(repo, page, 450)));
    const out = await run([["o/r", NOW - 120 * MIN, NOW - 120 * MIN]]);
    const pages = searches()
      .filter((u) => q(u).includes("dependabot"))
      .map((u) => new URL(u).searchParams.get("page"));
    expect(pages).toEqual(["1", "2", "3"]);
    expect(logs.some((l) => l.obj["capped"] === true && l.obj["repo"] === "o/r")).toBe(true);
    expect(out).toEqual([["o/r", NOW, NOW]]);
  });

  test("a first run needing 12 requests (4 queries x 3 pages) completes in one run", async () => {
    const { run } = harness(["o/r"]);
    route((repo, _bot, _q, page) => fullPage(repo, page, 300));
    const out = await run(null);
    expect(searches()).toHaveLength(12);
    expect(out).toEqual([["o/r", NOW, NOW]]);
  });

  test("incomplete_results and a non-ok page record an attempt, leave lastRun, and the next repo runs", async () => {
    const { run, logs } = harness(["a/a", "b/b", "c/c"]);
    route((repo) => {
      if (repo === "a/a") return search([], { incomplete_results: true });
      if (repo === "b/b") return new Response("boom", { status: 502 });
      return search([]);
    });
    const out = await run([
      ["a/a", NOW - 300 * MIN, NOW - 300 * MIN],
      ["b/b", NOW - 200 * MIN, NOW - 200 * MIN],
      ["c/c", NOW - 100 * MIN, NOW - 100 * MIN],
    ]);
    expect(out).toEqual([
      ["a/a", NOW - 300 * MIN, NOW],
      ["b/b", NOW - 200 * MIN, NOW],
      ["c/c", NOW, NOW],
    ]);
    expect(logs.filter((l) => l.level === "warn").map((l) => l.obj["status"])).toEqual([200, 502]);
  });

  test("a tryAcquire miss before a repo's first search ends the pass and records nothing", async () => {
    const { run } = harness(["o/r"], { tokens: 0 });
    expect(await run(null)).toEqual([]);
    expect(searches()).toHaveLength(0);
  });

  test("a limiter miss after a run spent searches records its attempt; the next repo gets its turn", async () => {
    const t0 = rotationZero(2);
    route((repo, _bot, _q, page) => fullPage(repo, page, 300));
    const first = await harness(["a/a", "b/b"], { tokens: 3 }).run(null, t0);
    expect(searches().map(repoOf)).toEqual(["a/a", "a/a", "a/a"]);
    expect(first).toEqual([["a/a", null, t0]]);
    installFakeGithub();
    route((repo, _bot, _q, page) => fullPage(repo, page, 300));
    const second = await harness(["a/a", "b/b"]).run(first, t0 + 10 * MIN);
    expect([...new Set(searches().map(repoOf))]).toEqual(["b/b"]);
    expect(second).toEqual([
      ["a/a", null, t0],
      ["b/b", t0 + 10 * MIN, t0 + 10 * MIN],
    ]);
  });

  test("a 403 rate limit aborts the loop, keeps repos completed before it, and changes neither time", async () => {
    const { run, penalised } = harness(["a/a", "b/b"]);
    route((repo) =>
      repo === "b/b"
        ? new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } })
        : search([]),
    );
    const out = await run([
      ["a/a", NOW - 300 * MIN, NOW - 300 * MIN],
      ["b/b", NOW - 200 * MIN, NOW - 200 * MIN],
    ]);
    expect(out).toEqual([
      ["a/a", NOW, NOW],
      ["b/b", NOW - 200 * MIN, NOW - 200 * MIN],
    ]);
    expect(searches()).toHaveLength(3);
    expect(penalised).toHaveLength(1);
  });

  test("a 401 is rethrown; an unexpected error records the attempt, warns and ends the pass", async () => {
    const a = harness(["o/r"]);
    route(() => new Response("{}", { status: 401 }));
    await expect(a.run(null)).rejects.toBeInstanceOf(UnauthenticatedError);
    const b = harness(["o/r", "p/q"]);
    gh.seen = [];
    gh.handler = () => {
      throw new TypeError("network down");
    };
    const out = await b.run([
      ["o/r", NOW - 90 * MIN, NOW - 90 * MIN],
      ["p/q", NOW - 80 * MIN, NOW - 80 * MIN],
    ]);
    expect(out).toEqual([
      ["o/r", NOW - 90 * MIN, NOW],
      ["p/q", NOW - 80 * MIN, NOW - 80 * MIN],
    ]);
    expect(searches()).toHaveLength(1);
    expect(b.logs.some((l) => l.level === "warn" && String(l.obj["err"]).includes("network"))).toBe(
      true,
    );
  });
});

describe("bot-PR pass: items and the detail fetch", () => {
  test("items carry bot_pr and dependency_bumps; a Renovate onboarding PR is maintenance", async () => {
    const { db, run } = harness(["o/r"]);
    route((_repo, bot, query) => {
      if (!query.includes("is:open")) return search([]);
      return bot === "dependabot"
        ? search([botHit("o/r", 1, { state: "closed" })])
        : search([
            botHit("o/r", 2, {
              state: "closed",
              title: "Configure Renovate",
              body: "Welcome to Renovate!",
              user: { login: "renovate[bot]" },
            }),
          ]);
    });
    await run(null);
    const dep = meta(db, "github:o/r#1");
    expect(dep["bot_pr"]).toBe("dependabot");
    expect(dep["dependency_bumps"]).toEqual([
      expect.objectContaining({ package: "lodash", from: "4.17.20", to: "4.17.21" }),
    ]);
    expect("bot_pr_kind" in dep).toBe(false);
    const onboarding = meta(db, "github:o/r#2");
    expect(onboarding["bot_pr"]).toBe("renovate");
    expect(onboarding["bot_pr_kind"]).toBe("maintenance");
    expect("dependency_bumps" in onboarding).toBe(false);
  });

  test("a Search-API merged hit is stored merged; a closed one with merged_at null stays closed", async () => {
    const { db, run } = harness(["o/r"]);
    route((_r, bot, query) =>
      bot === "dependabot" && query.includes("is:closed")
        ? search([
            botHit("o/r", 3, {
              state: "closed",
              pull_request: { url: "x", merged_at: "2026-12-03T00:00:00Z" },
            }),
            botHit("o/r", 5, { state: "closed" }),
          ])
        : search([]),
    );
    await run(null);
    const m = meta(db, "github:o/r#3");
    expect([m["state"], m["merged_at"]]).toEqual(["merged", Date.parse("2026-12-03T00:00:00Z")]);
    const c = meta(db, "github:o/r#5");
    expect([c["state"], c["merged"], "merged_at" in c]).toEqual(["closed", false, false]);
  });

  test("an open PR is detail-fetched once, again only when updated_at advances, never when closed", async () => {
    const { db, run } = harness(["o/r"]);
    let updated = "2026-12-02T00:00:00Z";
    route(
      (_r, bot, query) =>
        bot !== "dependabot" || query.includes("is:closed")
          ? search(query.includes("is:closed") ? [botHit("o/r", 9, { state: "closed" })] : [])
          : search([botHit("o/r", 4, { updated_at: updated })]),
      (url) =>
        url.endsWith("/repos/o/r/pulls/4")
          ? new Response(
              JSON.stringify({
                ...botHit("o/r", 4, { updated_at: updated }),
                head: { ref: "dependabot/npm_and_yarn/lodash-4.17.21", sha: `sha-${updated}` },
              }),
              { status: 200 },
            )
          : new Response("{}", { status: 404 }),
    );
    await run(null);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/4"]);
    const m = meta(db, "github:o/r#4");
    expect(m["head_sha"]).toBe("sha-2026-12-02T00:00:00Z");
    expect(m["head_sha_updated_at_ms"]).toBe(Date.parse(updated));
    expect(m["dependency_bumps"]).toEqual([expect.objectContaining({ ecosystem: "npm" })]);

    // A later run (the updated:>= search returns the same PR, unchanged): no detail fetch.
    gh.seen = [];
    await run([["o/r", NOW, NOW]], NOW + 61 * MIN);
    expect(details()).toEqual([]);

    updated = "2026-12-16T00:00:00Z";
    gh.seen = [];
    await run([["o/r", NOW, NOW]], NOW + 61 * MIN);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/4"]);
    expect(meta(db, "github:o/r#4")["head_sha"]).toBe("sha-2026-12-16T00:00:00Z");
  });

  test("at most 5 detail fetches per repo; the run completes at the oldest left-over, which the next run re-finds", async () => {
    const { run } = harness(["o/r"]);
    // A tick whose detail rotation over 7 needs is zero, so the first five in search order go.
    const t0 = rotationZero(7);
    const open = Array.from({ length: 7 }, (_, i) =>
      botHit("o/r", i + 1, { updated_at: new Date(t0 - (7 - i) * 3_600_000).toISOString() }),
    );
    route(
      (_r, bot, query) =>
        bot === "dependabot" && !query.includes("is:closed") ? search(open) : search([]),
      (url) => {
        const num = Number(url.slice(url.lastIndexOf("/") + 1));
        const hit = open[num - 1] ?? botHit("o/r", num);
        return new Response(JSON.stringify({ ...hit, head: { ref: "x", sha: `s${String(num)}` } }));
      },
    );
    const first = await run(null, t0);
    expect(details()).toHaveLength(5);
    const oldestLeft = t0 - 2 * 3_600_000; // PR 6; PR 7 is newer
    expect(first).toEqual([["o/r", oldestLeft, t0]]);
    gh.seen = [];
    const second = await run(first, t0 + 61 * MIN);
    expect(searches().map(q)[0]).toContain(`updated:>=${iso(oldestLeft - 10 * MIN)}`);
    expect(new Set(details())).toEqual(
      new Set([
        "https://api.github.com/repos/o/r/pulls/6",
        "https://api.github.com/repos/o/r/pulls/7",
      ]),
    );
    expect(second).toEqual([["o/r", t0 + 61 * MIN, t0 + 61 * MIN]]);
  });

  test("10 detail fetches per tick in all; a repo past the cap completes at its oldest left-over, never past a year", async () => {
    const { run } = harness(["a/a", "b/b", "c/c"]);
    const twoYears = new Date(NOW - 2 * 365 * 24 * HOUR).toISOString();
    route(
      (repo, bot) =>
        bot === "dependabot"
          ? search(
              Array.from({ length: 6 }, (_, i) => botHit(repo, i + 1, { updated_at: twoYears })),
            )
          : search([]),
      (url) => {
        const num = Number(url.slice(url.lastIndexOf("/") + 1));
        return new Response(JSON.stringify({ number: num, head: { ref: "x", sha: "s" } }));
      },
    );
    const at = (repo: string, m: number): BotPrRun => [repo, NOW - m * MIN, NOW - m * MIN];
    const out = await run([at("a/a", 300), at("b/b", 200), at("c/c", 100)]);
    expect(details()).toHaveLength(10);
    const yearAgo = NOW - 365 * 24 * HOUR;
    expect(out).toEqual([
      ["a/a", yearAgo, NOW],
      ["b/b", yearAgo, NOW],
      ["c/c", yearAgo, NOW],
    ]);
  });

  test("a hit from another repository is not written", async () => {
    const { db, run } = harness(["o/r"]);
    route((_r, bot, query) =>
      bot === "dependabot" && query.includes("is:open")
        ? search([botHit("evil/other", 5, { state: "closed" })])
        : search([]),
    );
    await run(null);
    expect(db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 0 });
  });
});
