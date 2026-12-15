/**
 * Phase 12 slice 6, review C1: a repo whose run cannot complete backs off by its attempt time and never
 * holds the front of the queue; the cursor's per-repo `[repo, lastRunMs, lastAttemptMs]` state, older
 * `[repo, lastRunMs]` pairs included. Review M1: a re-parse that finds no bumps drops the stored ones.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { BotPrRun } from "./github-bot-prs.ts";
import { decodeCursor, encodeCursor } from "./github-sync-cursor.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  botHit,
  HOUR,
  harness,
  installFakeGithub,
  MIN,
  meta,
  NOW,
  repoOf,
  restoreFetch,
  rotationZero,
  route,
  search,
  searches,
} from "./testing/github-bot-prs-harness.ts";

beforeEach(installFakeGithub);
afterEach(restoreFetch);

describe("bot-PR pass: a failing repo backs off", () => {
  test("three 422 repos ahead of a good never-run repo: the good one completes within two ticks", async () => {
    const { run, logs } = harness(["aaa/one", "aaa/three", "aaa/two", "zzz/good"]);
    route((repo) =>
      repo.startsWith("aaa/")
        ? new Response('{"message":"Validation Failed"}', { status: 422 })
        : search([]),
    );
    // The worst rotation for zzz/good: it sorts after all three failing repos.
    const t0 = rotationZero(4);
    let state: BotPrRun[] | null = null;
    let tick = 0;
    while (tick < 2 && !(state ?? []).some(([r, last]) => r === "zzz/good" && last !== null)) {
      state = await run(state, t0 + tick * 2 * HOUR);
      tick += 1;
    }
    expect(state?.find(([r]) => r === "zzz/good")?.[1]).not.toBeNull();
    // Each failing repo cost one request and recorded its attempt; none completed.
    expect(
      state?.filter(([r, last, at]) => r.startsWith("aaa/") && last === null && at === t0),
    ).toHaveLength(3);
    const warns = logs.filter((l) => l.level === "warn");
    expect(warns.map((l) => [l.obj["repo"], l.obj["status"]])).toEqual([
      ["aaa/one", 422],
      ["aaa/three", 422],
      ["aaa/two", 422],
    ]);
    expect(JSON.stringify(warns)).not.toContain("pat");
  });

  test("seven failing repos fill a tick; on the next tick they back off and the good repo completes", async () => {
    const bad = ["a1/r", "a2/r", "a3/r", "a4/r", "a5/r", "a6/r", "a7/r"];
    const { run } = harness([...bad, "zzz/good"]);
    route((repo) => (repo === "zzz/good" ? search([]) : new Response("{}", { status: 404 })));
    const t0 = rotationZero(8); // zzz/good sorts last among the never-tried
    const first = await run(null, t0);
    expect(searches()).toHaveLength(6);
    expect(first.find(([r]) => r === "zzz/good")).toBeUndefined();
    installFakeGithub();
    route((repo) => (repo === "zzz/good" ? search([]) : new Response("{}", { status: 404 })));
    const second = await run(first, t0 + 30 * MIN);
    expect([...new Set(searches().map(repoOf))]).toEqual(["a7/r", "zzz/good"]);
    expect(second.find(([r]) => r === "zzz/good")).toEqual([
      "zzz/good",
      t0 + 30 * MIN,
      t0 + 30 * MIN,
    ]);
  });

  test("a failed repo is not due for 60 minutes after its attempt and then sorts by that attempt", async () => {
    const { run } = harness(["a/failed", "b/old"]);
    const prev: BotPrRun[] = [
      ["a/failed", null, NOW - 59 * MIN],
      ["b/old", NOW - 61 * MIN, NOW - 61 * MIN],
    ];
    await run(prev);
    expect([...new Set(searches().map(repoOf))]).toEqual(["b/old"]);
    installFakeGithub();
    const later = await run(
      [
        ["a/failed", null, NOW - 90 * MIN],
        ["b/old", NOW - 61 * MIN, NOW - 61 * MIN],
      ],
      NOW,
    );
    // a/failed's attempt (90 min ago) is older than b/old's run (61 min ago): it goes first, as a first run.
    expect(searches().map(repoOf).slice(0, 4)).toEqual(Array(4).fill("a/failed"));
    expect(later[0]).toEqual(["a/failed", NOW, NOW]);
  });
});

describe("bot-PR pass: the cursor state", () => {
  const base = { etag: "e", login: "octo", snapAt: null, reviewsAt: null, openPrs: null };

  test("the state is pruned to the watched set and round-trips, null lastRun included", async () => {
    const { run } = harness(["o/r"]);
    const out = await run([
      ["o/r", NOW - 5 * MIN, NOW - 5 * MIN],
      ["gone/repo", NOW - 5 * MIN, NOW - 5 * MIN],
    ]);
    expect(out).toEqual([["o/r", NOW - 5 * MIN, NOW - 5 * MIN]]);
    const states: BotPrRun[] = [...(out ?? []), ["n/r", null, NOW]];
    expect(decodeCursor(encodeCursor({ ...base, botPrs: states }), NOW)?.botPrs).toEqual(states);
    // An older cursor without the field decodes, and an empty state is not written.
    expect(decodeCursor(encodeCursor({ ...base, botPrs: null }))?.botPrs).toBeNull();
    expect(encodeCursor({ ...base, botPrs: [] })).toBe(encodeCursor({ ...base, botPrs: null }));
  });

  test("an older cursor's [repo, lastRunMs] pairs decode with the attempt at the run; bad entries drop", () => {
    const raw = encodeNimbusJsonCursor("nimbus-ghub1:", {
      etag: null,
      login: "octo",
      botPrs: [["o/r", 1000], ["x/y", "nope"], ["", 5], ["n/r", null, 7], ["p/q", null], 4],
    });
    expect(decodeCursor(raw, NOW)?.botPrs).toEqual([
      ["o/r", 1000, 1000],
      ["n/r", null, 7],
    ]);
  });

  test("each decoded time is clamped to [0, now]: a far-future time cannot keep a repo from being due", () => {
    const raw = encodeNimbusJsonCursor("nimbus-ghub1:", {
      etag: null,
      login: "octo",
      botPrs: [
        ["o/r", 1e300, 1e300],
        ["p/q", -5, 1e300],
        ["n/r", null, -1],
      ],
    });
    expect(decodeCursor(raw, NOW)?.botPrs).toEqual([
      ["o/r", NOW, NOW],
      ["p/q", 0, NOW],
      ["n/r", null, 0],
    ]);
  });
});

describe("bot-PR pass: stale bot keys", () => {
  test("a body edited so it no longer parses drops the stored bumps (written null, never carried)", async () => {
    const { db, run } = harness(["o/r"]);
    let title = "Bump lodash from 4.17.20 to 4.17.21";
    let body = "Bumps [lodash](https://github.com/lodash/lodash) from 4.17.20 to 4.17.21.";
    route((_r, bot, query) =>
      bot === "dependabot" && query.includes("is:closed")
        ? search([botHit("o/r", 1, { state: "closed", title, body })])
        : search([]),
    );
    await run(null);
    expect(meta(db, "github:o/r#1")["dependency_bumps"]).toHaveLength(1);
    title = "Some unrelated title";
    body = "nothing to see";
    await run(null);
    expect("dependency_bumps" in meta(db, "github:o/r#1")).toBe(false);
    expect(meta(db, "github:o/r#1")["bot_pr"]).toBe("dependabot");
  });
});
