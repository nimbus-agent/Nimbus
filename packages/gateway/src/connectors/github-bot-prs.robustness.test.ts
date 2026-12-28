/**
 * Phase 12 slice 6, final review: a 403 is a rate limit only with `x-ratelimit-remaining: 0`,
 * `retry-after` or a body saying "rate limit" (else the repo's own failure), every request is bounded by a deadline, a PR seen on two
 * pages is detail-fetched once, and a new head SHA is never stored beside the previous SHA's time.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { BotPrRun } from "./github-bot-prs.ts";
import {
  botHit,
  details,
  gh,
  HOUR,
  harness,
  installFakeGithub,
  iso,
  MIN,
  meta,
  NOW,
  restoreFetch,
  route,
  search,
  searches,
} from "./testing/github-bot-prs-harness.ts";

beforeEach(installFakeGithub);
afterEach(restoreFetch);

const PREV: [string, number, number][] = [
  ["a/a", NOW - 300 * MIN, NOW - 300 * MIN],
  ["b/b", NOW - 200 * MIN, NOW - 200 * MIN],
];

describe("bot-PR pass: a 403", () => {
  test("without rate-limit headers is the repo's failure: attempt recorded, one warning, the next repo runs", async () => {
    const { run, logs, penalised } = harness(["a/a", "b/b"]);
    route((repo) =>
      repo === "a/a" ? new Response('{"message":"SAML"}', { status: 403 }) : search([]),
    );
    const out = await run(PREV);
    expect(out).toEqual([
      ["a/a", NOW - 300 * MIN, NOW],
      ["b/b", NOW, NOW],
    ]);
    expect(penalised).toEqual([]);
    const warns = logs.filter((l) => l.level === "warn");
    expect(warns.map((l) => [l.obj["repo"], l.obj["status"]])).toEqual([["a/a", 403]]);
    // One search for a/a, both bots' searches for b/b.
    expect(searches()).toHaveLength(3);
  });

  for (const [name, res] of [
    [
      "403 with retry-after",
      () => new Response("{}", { status: 403, headers: { "retry-after": "60" } }),
    ],
    [
      "403 with x-ratelimit-remaining: 0",
      () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    ],
    ["429", () => new Response("{}", { status: 429 })],
    [
      "403 whose body names a secondary rate limit, with quota left and no retry-after",
      () =>
        new Response('{"message":"You have exceeded a secondary rate limit. Please wait."}', {
          status: 403,
          headers: { "x-ratelimit-remaining": "4999" },
        }),
    ],
    [
      "403 with no headers whose body says API rate limit exceeded",
      () => new Response('{"message":"API Rate Limit Exceeded for user."}', { status: 403 }),
    ],
  ] as const) {
    test(`${name} is a rate limit: the limiter is penalised, neither time changes, the pass ends`, async () => {
      const { run, penalised } = harness(["a/a", "b/b"]);
      route((repo) => (repo === "a/a" ? res() : search([])));
      expect(await run(PREV)).toEqual(PREV);
      expect(penalised).toHaveLength(1);
      expect(searches()).toHaveLength(1);
    });
  }
});

test("a request that never answers times out as the repo's failure: attempt recorded, the pass ends", async () => {
  const { run, logs } = harness(["a/a", "b/b"]);
  // A fetch that ignores its signal: the deadline's race still ends it.
  route((repo) => (repo === "a/a" ? new Promise<Response>(() => {}) : search([])));
  const out = await run(PREV, NOW, 20);
  expect(out).toEqual([
    ["a/a", NOW - 300 * MIN, NOW],
    ["b/b", NOW - 200 * MIN, NOW - 200 * MIN],
  ]);
  expect(logs.some((l) => l.level === "warn" && String(l.obj["err"]).includes("timed out"))).toBe(
    true,
  );
});

test("a PR that moves to a later page mid-run is detail-fetched once", async () => {
  const { run } = harness(["o/r"]);
  const closed = Array.from({ length: 99 }, (_, i) => botHit("o/r", 100 + i, { state: "closed" }));
  route(
    (_r, bot, query, page) => {
      if (bot !== "dependabot" || query.includes("is:closed")) return search([]);
      if (page === 1) return search([botHit("o/r", 4), ...closed], { total_count: 101 });
      return search([botHit("o/r", 4, { updated_at: "2026-12-03T00:00:00Z" })]);
    },
    (url) =>
      url.endsWith("/pulls/4")
        ? new Response(JSON.stringify({ ...botHit("o/r", 4), head: { sha: "s", ref: "x" } }))
        : new Response("{}", { status: 404 }),
  );
  await run(null);
  expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/4"]);
});

test("a detail whose updated_at does not parse stores its head SHA without the previous SHA's time", async () => {
  const { db, run } = harness(["o/r"]);
  let detailUpdated: string | undefined = "2026-12-02T00:00:00Z";
  let hitUpdated = "2026-12-02T00:00:00Z";
  route(
    (_r, bot, query) =>
      bot === "dependabot" && !query.includes("is:closed")
        ? search([botHit("o/r", 4, { updated_at: hitUpdated })])
        : search([]),
    () =>
      new Response(
        JSON.stringify({
          ...botHit("o/r", 4, { updated_at: detailUpdated }),
          head: { sha: `sha-${String(detailUpdated)}`, ref: "x" },
        }),
      ),
  );
  await run(null);
  expect(meta(db, "github:o/r#4")["head_sha_updated_at_ms"]).toBe(
    Date.parse("2026-12-02T00:00:00Z"),
  );
  hitUpdated = "2026-12-16T00:00:00Z";
  detailUpdated = undefined;
  await run([["o/r", NOW, NOW]], NOW + 61 * MIN);
  const m = meta(db, "github:o/r#4");
  expect(m["head_sha"]).toBe("sha-undefined");
  expect("head_sha_updated_at_ms" in m).toBe(false);
});

describe("bot-PR pass: failed detail fetches are retried", () => {
  /** Six stale open PRs, newest first (PR 1 newest), each updated an hour apart before `t`. */
  const sixOpen = (t: number) =>
    Array.from({ length: 6 }, (_, i) =>
      botHit("o/r", i + 1, { updated_at: iso(t - (i + 1) * HOUR) }),
    );

  test("a failed detail keeps lastRunMs at or before that PR's updated_at", async () => {
    const { run } = harness(["o/r"]);
    const open = [botHit("o/r", 1, { updated_at: iso(NOW - 3 * HOUR) })];
    route(
      (_r, bot, query) =>
        bot === "dependabot" && !query.includes("is:closed") ? search(open) : search([]),
      () => new Response("{}", { status: 502 }),
    );
    const out = await run(null);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/1"]);
    expect(out[0]?.[1]).toBeLessThanOrEqual(Date.parse(iso(NOW - 3 * HOUR)));
    // The next run's search window reaches back to it, so it is detail-fetched again.
    gh.seen = [];
    await run(out, NOW + 61 * MIN);
    expect(details()).toEqual(["https://api.github.com/repos/o/r/pulls/1"]);
  });

  test("five newest PRs that always fail cannot keep the sixth from its detail fetch", async () => {
    const { db, run } = harness(["o/r"]);
    let open = sixOpen(NOW);
    route(
      (_r, bot, query) =>
        bot === "dependabot" && !query.includes("is:closed") ? search(open) : search([]),
      (url) =>
        url.endsWith("/pulls/6")
          ? new Response(JSON.stringify({ ...open[5], head: { ref: "x", sha: "s6" } }))
          : new Response("{}", { status: 502 }),
    );
    let state: BotPrRun[] | null = null;
    let fetched = false;
    // Hourly runs over one rotation window (6 needs: 6 hours).
    for (let h = 0; h < 6 && !fetched; h++) {
      const t = NOW + h * (HOUR + MIN);
      open = sixOpen(NOW);
      state = await run(state, t);
      fetched = meta(db, "github:o/r#6")["head_sha"] === "s6";
    }
    expect(fetched).toBe(true);
  });
});

describe("bot-PR pass: what it cannot use", () => {
  test("an unreadable watched list keeps the stored state and sends no request", async () => {
    const { run, ctx, logs } = harness(["a/a"]);
    ctx.githubWatchedRepos = () => {
      throw new Error("database is locked");
    };
    expect(await run(PREV)).toEqual(PREV);
    expect(gh.seen).toEqual([]);
    expect(logs.filter((l) => l.level === "warn")).toHaveLength(1);
  });

  test("a hit that is not a pull request, or names no number, is not stored", async () => {
    const { run, db } = harness(["a/a"]);
    route(() =>
      search([
        botHit("a/a", 1, { pull_request: undefined }),
        botHit("a/a", 2, { number: undefined }),
        botHit("a/a", 3, { repository_url: undefined }),
        botHit("a/a", 4, { state: "closed" }),
      ]),
    );
    await run(null);
    expect(db.query("SELECT id FROM item ORDER BY id").all()).toEqual([{ id: "github:a/a#4" }]);
  });
});
