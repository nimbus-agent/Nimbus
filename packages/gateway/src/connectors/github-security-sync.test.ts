import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "../sync/types.ts";
import type { AlertList } from "./github-security/alert-mapping.ts";
import { decodeAlertMemory, type ListMemory } from "./github-security/read-state.ts";
import {
  codeAlert,
  dependabotAlert,
  type RawAlert,
  secretAlert,
} from "./github-security/testing/alerts.ts";
import {
  HOUR,
  iso,
  MIN,
  NOW,
  refusal,
  type World,
  world,
} from "./github-security/testing/fake-github.ts";

const REPO = "Acme/API";
const open: World[] = [];
function start(...args: Parameters<typeof world>): World {
  const w = world(...args);
  open.push(w);
  return w;
}
afterEach(() => {
  for (const w of open.splice(0)) w.db.close();
});

const memoryOf = (w: World, list: AlertList, repo = REPO): ListMemory | undefined =>
  decodeAlertMemory(w.state.cursor, w.state.now)?.repos.find((r) => r.name === repo)?.lists[list];
const code = (number: number, over: RawAlert = {}): RawAlert =>
  codeAlert({
    number,
    created_at: iso(NOW - 48 * HOUR),
    updated_at: iso(NOW - 24 * HOUR),
    ...over,
  });
const many = (from: number, to: number, over: RawAlert = {}): RawAlert[] =>
  Array.from({ length: to - from + 1 }, (_, i) => code(from + i, over));
/** Closed the way GitHub does it: another state, and the time of the change. */
const fixed = (number: number, at: number): RawAlert =>
  code(number, { state: "fixed", fixed_at: iso(at), updated_at: iso(at) });

async function after(w: World, ms: number) {
  w.state.now += ms;
  return w.run();
}

describe("what is read", () => {
  test("the first run reads everything open of all three lists", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "dependabot", [dependabotAlert()]);
    w.github.set(REPO, "code", [code(1), fixed(2, NOW - HOUR)]);
    w.github.set(REPO, "secret", [secretAlert()]);
    const result = await w.run();
    expect(result).toMatchObject({ itemsUpserted: 3, itemsDeleted: 0, hasMore: false });
    expect(w.github.seen).toEqual([
      "acme/api dependabot open 1",
      "acme/api code open 1",
      "acme/api secret open 1",
    ]);
    expect(w.items()).toEqual([
      { id: "acme/api#code-1", state: "open" },
      { id: "acme/api#dependabot-11", state: "open" },
      { id: "acme/api#secret-4", state: "open" },
    ]);
    for (const list of ["dependabot", "code", "secret"] as const) {
      expect(memoryOf(w, list)).toEqual({
        state: "read",
        completeMs: NOW,
        attemptMs: NOW,
        wholeMs: NOW,
      });
    }
  });

  test("a list waits for an hour, unless the owner asks", async () => {
    const w = start([REPO]);
    await w.run();
    await after(w, 59 * MIN);
    expect(w.github.seen).toEqual([]);
    w.state.forced = true;
    await w.run();
    expect(w.github.seen).toHaveLength(3);
    w.state.forced = false;
    await after(w, HOUR);
    expect(w.github.seen).toHaveLength(3);
  });

  test("then only what changed: new ones and known ones, not an old one that was never open here", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", [code(1), code(2)]);
    await w.run();
    w.github.set(REPO, "code", [
      code(1),
      fixed(2, NOW + 30 * MIN),
      code(3, { updated_at: iso(NOW + 40 * MIN) }),
      fixed(4, NOW + 50 * MIN),
    ]);
    const result = await after(w, HOUR);
    expect(w.github.seen).toContain("acme/api code changed 1");
    expect(result.itemsUpserted).toBe(2);
    expect(w.items()).toEqual([
      { id: "acme/api#code-1", state: "open" },
      { id: "acme/api#code-2", state: "fixed" },
      { id: "acme/api#code-3", state: "open" },
    ]);
    expect(memoryOf(w, "code")).toEqual({
      state: "read",
      completeMs: NOW + HOUR,
      attemptMs: NOW + HOUR,
      wholeMs: NOW,
    });
  });

  test("an alert that turned into one of quality leaves the index", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", [code(1)]);
    await w.run();
    w.github.set(REPO, "code", [
      code(1, {
        updated_at: iso(NOW + 30 * MIN),
        rule: { id: "x", security_severity_level: null },
      }),
    ]);
    expect((await after(w, HOUR)).itemsDeleted).toBe(1);
    expect(w.items()).toEqual([]);
  });

  test("an alert without any time does not end the walk", async () => {
    const w = start([REPO]);
    await w.run();
    w.github.answers.set("acme/api code", () =>
      Response.json([
        code(7, { created_at: null, updated_at: null }),
        code(8, { updated_at: iso(NOW + 30 * MIN) }),
      ]),
    );
    await after(w, HOUR);
    expect(w.items().map((i) => i.id)).toEqual(["acme/api#code-7", "acme/api#code-8"]);
  });

  test("something that is no alert is counted, not stored", async () => {
    const w = start([REPO]);
    w.github.answers.set("acme/api code", () => Response.json([null, { number: 1 }, code(2)]));
    await w.run();
    expect(w.items().map((i) => i.id)).toEqual(["acme/api#code-2"]);
    expect(JSON.stringify(w.logs)).toContain('"unreadable":2');
  });
});

describe("once a day everything open is read again", () => {
  test("and a stored one that is missing there is asked for", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", many(1, 4));
    await w.run();
    // Changed long before the last read, as after an hour without a connection: only the whole read can tell.
    w.github.set(REPO, "code", [code(1), fixed(2, NOW - 2 * HOUR), code(4)]);
    w.github.answers.set("acme/api code 4", () => refusal(403, "no"));
    w.github.answers.set("acme/api code", () => Response.json([code(1)]));
    const result = await after(w, 25 * HOUR);
    expect(w.github.seen.filter((s) => s.includes(" code")).toSorted()).toEqual([
      "acme/api code 2",
      "acme/api code 3",
      "acme/api code 4",
      "acme/api code open 1",
    ]);
    expect(result.itemsDeleted).toBe(1);
    expect(w.items()).toEqual([
      { id: "acme/api#code-1", state: "open" },
      { id: "acme/api#code-2", state: "fixed" },
      { id: "acme/api#code-4", state: "open" },
    ]);
  });

  test("the answer for one alert is taken only when it is that alert", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", many(1, 2));
    await w.run();
    w.github.set(REPO, "code", [code(1)]);
    w.github.answers.set("acme/api code 2", () => Response.json(fixed(1, NOW)));
    await after(w, 25 * HOUR);
    expect(w.items().map((i) => i.state)).toEqual(["open", "open"]);
  });

  test("eleven missing take two turns", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", many(1, 11));
    await w.run();
    w.github.set(REPO, "code", []);
    await after(w, 25 * HOUR);
    expect(w.items()).toHaveLength(1);
    expect(memoryOf(w, "code")?.wholeMs).toBeNull();
    await after(w, HOUR);
    expect(w.items()).toEqual([]);
    expect(memoryOf(w, "code")?.wholeMs).toBe(w.state.now);
  });

  test("eleven that GitHub refuses to show wait for the next day", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", many(1, 11));
    await w.run();
    w.github.set(REPO, "code", []);
    for (let n = 1; n <= 11; n += 1) {
      w.github.answers.set(`acme/api code ${n}`, () => refusal(403, "no"));
    }
    await after(w, 25 * HOUR);
    expect(w.github.seen.filter((s) => /code \d+$/.test(s))).toHaveLength(10);
    expect(memoryOf(w, "code")).toMatchObject({ state: "read", wholeMs: w.state.now });
    expect(w.items()).toHaveLength(11);
  });
});

describe("a list with more than five pages", () => {
  test("is cut, says so, and still does after the next changes were read", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", many(1, 501));
    await w.run();
    expect(w.items()).toHaveLength(500);
    const cut = { state: "cut", completeMs: NOW, attemptMs: NOW, wholeMs: NOW } as const;
    expect(memoryOf(w, "code")).toEqual(cut);

    const result = await after(w, HOUR);
    expect(result.itemsUpserted).toBe(0);
    const now = w.state.now;
    expect(memoryOf(w, "code")).toEqual({ ...cut, completeMs: now, attemptMs: now });

    // The one beyond the five pages is not taken for closed.
    await after(w, 25 * HOUR);
    expect(w.github.seen.filter((s) => /code \d+$/.test(s))).toEqual([]);

    w.github.set(REPO, "code", many(1, 500));
    await after(w, 25 * HOUR);
    expect(memoryOf(w, "code")?.state).toBe("read");
  });

  test("so many changes that five pages do not reach back: everything is read again", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", [code(1)]);
    await w.run();
    w.github.set(REPO, "code", many(1, 501, { state: "fixed", updated_at: iso(NOW + 30 * MIN) }));
    await after(w, HOUR);
    expect(memoryOf(w, "code")).toEqual({
      state: "cut",
      completeMs: NOW,
      attemptMs: NOW + HOUR,
      wholeMs: null,
    });
    await after(w, HOUR);
    expect(w.github.seen).toContain("acme/api code open 1");
    expect(memoryOf(w, "code")?.state).toBe("read");
    expect(w.items()).toEqual([{ id: "acme/api#code-1", state: "fixed" }]);
  });
});

describe("what cannot be read", () => {
  test("a refused list says why, beside two that were read", async () => {
    const w = start([REPO]);
    w.github.answers.set("acme/api code", () =>
      refusal(403, "You are not authorized to read code scanning alerts."),
    );
    await w.run();
    expect(memoryOf(w, "code")).toEqual({
      state: "not_allowed",
      completeMs: null,
      attemptMs: NOW,
      wholeMs: null,
    });
    expect(memoryOf(w, "secret")?.state).toBe("read");
  });

  test("a token with none of the three rights is a good run", async () => {
    const w = start([REPO]);
    for (const list of ["dependabot", "code", "secret"]) {
      w.github.answers.set(`acme/api ${list}`, () => refusal(404, "Not Found"));
    }
    expect((await w.run()).itemsUpserted).toBe(0);
    expect(memoryOf(w, "secret")?.state).toBe("off_or_not_allowed");
  });

  test("a list that was read, then failed, is read whole again", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", [code(1)]);
    await w.run();
    w.github.answers.set("acme/api code", () => new Response("", { status: 500 }));
    await after(w, HOUR);
    expect(memoryOf(w, "code")).toEqual({
      state: "failed",
      completeMs: NOW,
      attemptMs: NOW + HOUR,
      wholeMs: null,
    });
    expect(w.items()).toHaveLength(1);
    w.github.answers.clear();
    await after(w, HOUR);
    expect(w.github.seen).toContain("acme/api code open 1");
    expect(memoryOf(w, "code")?.state).toBe("read");
  });

  test("when every list fails the run fails, and the next one asks others first", async () => {
    const repos = Array.from({ length: 25 }, (_, i) => `acme/r${String(i).padStart(2, "0")}`);
    const w = start(repos);
    for (const repo of repos) {
      for (const list of ["dependabot", "code", "secret"]) {
        w.github.answers.set(`${repo} ${list}`, () => new Response("", { status: 500 }));
      }
    }
    const err = await w.run().then(
      () => null,
      (e: unknown) => e,
    );
    if (!(err instanceof SyncRequestFailedError)) throw new Error("the run did not fail");
    expect(err.message).toBe("GitHub Dependabot alerts: HTTP 500");
    const firstRun = new Set(w.github.seen);
    w.state.cursor = err.resumeCursor ?? null;
    expect(memoryOf(w, "code", "acme/r00")?.state).toBe("failed");
    w.state.now += 10 * MIN;
    await w.run().catch(() => {});
    expect(w.github.seen.length).toBeGreaterThan(0);
    expect(w.github.seen.filter((s) => firstRun.has(s))).toEqual([]);
  });

  test("401 is a refused sign-in", async () => {
    const w = start([REPO]);
    w.github.answers.set("acme/api code", () => refusal(401, "Bad credentials"));
    await expect(w.run()).rejects.toBeInstanceOf(UnauthenticatedError);
  });
});

describe("the shared request limit", () => {
  const limited = () => refusal(429, "slow down");

  test("a rate limit keeps what was read, and that list's turn", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "dependabot", [dependabotAlert()]);
    w.github.answers.set("acme/api code", limited);
    const result = await w.run();
    expect(result.itemsUpserted).toBe(1);
    expect(w.github.seen).toHaveLength(2);
    expect(memoryOf(w, "dependabot")?.state).toBe("read");
    expect(memoryOf(w, "code")).toMatchObject({ state: "not_read_yet", attemptMs: null });
  });

  test("a rate limit at the first request is the scheduler's", async () => {
    const w = start([REPO]);
    w.github.answers.set("acme/api dependabot", limited);
    await expect(w.run()).rejects.toBeInstanceOf(RateLimitError);
  });

  test("sixty requests at most, and the next run goes on with the others", async () => {
    const repos = Array.from({ length: 30 }, (_, i) => `acme/r${String(i).padStart(2, "0")}`);
    const w = start(repos);
    expect((await w.run()).hasMore).toBe(false);
    const first = [...w.github.seen];
    expect(first.length).toBeLessThanOrEqual(60);
    expect(first.length).toBeGreaterThan(50);
    await after(w, 10 * MIN);
    expect(new Set([...first, ...w.github.seen]).size).toBe(90);
    expect(w.github.seen).toHaveLength(90 - first.length);
  });

  test("requests for one alert count too", async () => {
    const repos = Array.from({ length: 8 }, (_, i) => `acme/r${i}`);
    const w = start(repos);
    for (const repo of repos) w.github.set(repo, "code", many(1, 10));
    await w.run();
    for (const repo of repos) w.github.set(repo, "code", []);
    await after(w, 25 * HOUR);
    expect(w.github.seen.length).toBeLessThanOrEqual(60);
  });

  test("a run does not wait for ever, and keeps what it read", async () => {
    const w = start([REPO], { waitBudgetMs: 30 });
    w.github.set(REPO, "dependabot", [dependabotAlert()]);
    let turns = 0;
    w.state.acquire = (signal) => {
      turns += 1;
      if (turns === 1) return Promise.resolve();
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason as Error)),
      );
    };
    const result = await w.run();
    expect(result).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(memoryOf(w, "code")).toMatchObject({ state: "not_read_yet", attemptMs: null });
  });
});

describe("no request at all", () => {
  test.each<[string, Record<string, string>]>([
    ["no token", {}],
    ["an empty token", { "github.pat": " " }],
    ["a bad address", { "github.pat": "t", "github.api_base": "http://ghe.example.com" }],
  ])("%s", async (_name, secrets) => {
    const w = start([REPO], { secrets });
    w.state.cursor = "as-it-was";
    expect((await w.run()).cursor).toBe("as-it-was");
    expect(w.github.seen).toEqual([]);
  });

  test("no watched repository", async () => {
    const w = start([]);
    expect((await w.run()).itemsUpserted).toBe(0);
    expect(w.github.seen).toEqual([]);
    expect(decodeAlertMemory(w.state.cursor, NOW)).toEqual({ repos: [], dropped: 0 });
  });
});

describe("a repository that is no longer watched", () => {
  test("leaves the index after a day, also when nothing else is watched", async () => {
    const w = start([REPO, "acme/web"]);
    w.github.set(REPO, "code", [code(1)]);
    w.github.set("acme/web", "code", [code(1)]);
    await w.run();
    w.state.watched = { repos: [], dropped: 0 };
    await after(w, HOUR);
    await after(w, 23 * HOUR);
    expect(w.items()).toHaveLength(2);
    expect(w.github.seen).toEqual([]);
    expect((await after(w, 2 * HOUR)).itemsDeleted).toBe(2);
    expect(w.items()).toEqual([]);
  });

  test("another repository whose name begins the same stays", async () => {
    const w = start(["acme/api", "acme/api-2"]);
    w.github.set("acme/api", "code", [code(1)]);
    w.github.set("acme/api-2", "code", [code(1)]);
    await w.run();
    w.state.watched = { repos: ["acme/api-2"], dropped: 0 };
    await after(w, HOUR);
    await after(w, 25 * HOUR);
    expect(w.items().map((i) => i.id)).toEqual(["acme/api-2#code-1"]);
  });

  test("is not forgotten with the cursor, which a new token clears", async () => {
    const w = start([REPO]);
    w.github.set(REPO, "code", [code(1)]);
    await w.run();
    w.state.cursor = null;
    w.state.watched = { repos: ["acme/web"], dropped: 0 };
    await after(w, HOUR);
    expect(w.items()).toHaveLength(1);
    await after(w, 25 * HOUR);
    expect(w.items()).toEqual([]);
  });
});

describe("a leaked secret", () => {
  const PLANTED = "sk-planted-0123456789";
  /** In every place GitHub could put it, except the ones that are copied on purpose. */
  const leaking = (): RawAlert =>
    secretAlert({
      secret: PLANTED,
      resolution_comment: PLANTED,
      push_protection_bypass_request_comment: PLANTED,
      closure_request_comment: PLANTED,
      message: PLANTED,
      new_field: { nested: [PLANTED] },
    });

  test.each<[string, () => Response]>([
    ["a good answer", () => Response.json([leaking()])],
    ["an alert with a broken state", () => Response.json([{ ...leaking(), state: PLANTED }])],
    ["broken JSON", () => new Response(JSON.stringify([leaking()]).slice(0, -3))],
    ["an error", () => Response.json(leaking(), { status: 500 })],
    ["a refusal", () => Response.json(leaking(), { status: 404 })],
  ])("%s: it is nowhere afterwards", async (_name, answer) => {
    const w = start([REPO]);
    w.github.answers.set("acme/api secret", answer);
    const result = await w.run();
    const tables = w.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    for (const { name } of tables) {
      if (name.startsWith("vec_")) continue;
      const rows = JSON.stringify(w.db.query(`SELECT * FROM "${name}"`).all());
      expect(rows.includes(PLANTED) ? name : null).toBeNull();
    }
    expect(JSON.stringify(w.logs)).not.toContain(PLANTED);
    expect(Buffer.from(result.cursor?.split(":")[1] ?? "", "base64url").toString()).not.toContain(
      PLANTED,
    );
  });
});
