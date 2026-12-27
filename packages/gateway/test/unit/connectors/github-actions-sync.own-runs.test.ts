import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Bench, DAY, FOREIGN, MINUTE, T0 } from "./github-actions-sync.fake-github.ts";
import { seedGithubRepo } from "./github-actions-sync.test-helpers.ts";

let b: Bench;
beforeEach(async () => {
  b = await Bench.open();
  b.github.pulls[FOREIGN] = [{ branch: "mine" }];
  b.github.runs = [
    { id: 1, branch: "mine" },
    { id: 2, branch: "theirs", headOwner: "stranger" },
    { id: 3, branch: "mine", headOwner: "stranger" },
    { id: 4, branch: "mine", event: "push" },
  ];
});
afterEach(() => b.close());

const READ_ALL = [1, 2, 3, 4];

describe("a repository the owner cannot write to", () => {
  test("only the runs of the owner's pull requests are stored, whoever started them", async () => {
    await b.sync();
    expect(b.stored()).toEqual([1]);
  });

  test("it is visited every ten minutes, and at once when the owner asks", async () => {
    await b.sync();
    b.github.runs.push({ id: 5, branch: "mine" });
    await b.sync(T0 + 9 * MINUTE);
    expect(b.stored()).toEqual([1]);
    await b.sync(T0 + 9 * MINUTE, b.context(true));
    expect(b.stored()).toEqual([1, 5]);
    b.github.runs.push({ id: 6, branch: "mine" });
    await b.sync(T0 + 19 * MINUTE);
    expect(b.stored()).toEqual([1, 5, 6]);
  });

  test("an hour costs at most 39 requests", async () => {
    b.github.pulls[FOREIGN] = Array.from({ length: 9 }, (_, i) => ({
      branch: `mine-${String(i)}`,
    }));
    await b.sync();
    b.github.calls.length = 0;
    for (let m = 1; m <= 60; m++) await b.sync(T0 + m * MINUTE);
    expect(b.github.calls.length).toBeLessThanOrEqual(39);
    expect(b.github.count("branch=")).toBe(30);
  });

  test("every open pull request gets its turn, also one that is never among the newest", async () => {
    const branches = Array.from({ length: 25 }, (_, i) => `mine-${String(i)}`);
    b.github.pulls[FOREIGN] = branches.map((branch) => ({ branch }));
    b.github.runs = branches.map((branch, i) => ({ id: i + 1, branch }));
    // Two of the five in a visit are the newest, so the other 23 need eight visits.
    for (let visit = 0; visit < 8; visit++) await b.sync(T0 + visit * 10 * MINUTE);
    expect(b.stored()).toHaveLength(25);
  });

  test("a branch that cannot be read does not keep the others from their turn", async () => {
    const branches = Array.from({ length: 7 }, (_, i) => `mine-${String(i)}`);
    b.github.pulls[FOREIGN] = branches.map((branch) => ({ branch }));
    b.github.runs = branches.map((branch, i) => ({ id: i + 1, branch }));
    b.github.overrides = [{ match: "branch=mine-2&", status: 500 }];
    for (let visit = 0; visit < 4; visit++) await b.sync(T0 + visit * 10 * MINUTE);
    expect(b.stored()).toEqual([1, 2, 4, 5, 6, 7]);
  });

  test("a run older than the watermark of the whole-list reading is still found", async () => {
    b.github.permissions[FOREIGN] = null;
    b.github.runs = [{ id: 900, branch: "theirs", headOwner: "stranger" }];
    await b.sync();
    expect(b.stored()).toEqual([900]);
    b.github.permissions[FOREIGN] = { push: false };
    b.github.runs.push({ id: 10, branch: "mine" });
    await b.sync(T0 + 11 * MINUTE);
    expect(b.stored()).toContain(10);
  });

  test("with the fork gone, the pull request's head commit decides", async () => {
    b.github.pulls[FOREIGN] = [{ branch: "mine", sha: "abc", headOwner: null }];
    b.github.runs = [
      { id: 1, branch: "mine", sha: "abc", headOwner: null },
      { id: 2, branch: "mine", sha: "def", headOwner: null },
    ];
    await b.sync();
    expect(b.stored()).toEqual([1]);
  });

  test("a finished run is written once, a running one until it ends", async () => {
    b.github.runs = [{ id: 1, branch: "mine", status: "in_progress", conclusion: null }];
    expect((await b.sync()).itemsUpserted).toBe(1);
    b.github.runs = [{ id: 1, branch: "mine" }];
    expect((await b.sync(T0 + 10 * MINUTE)).itemsUpserted).toBe(1);
    expect(b.conclusionOf(1)).toBe("success");
    expect((await b.sync(T0 + 20 * MINUTE)).itemsUpserted).toBe(0);
  });

  test("a closed pull request without news for a day, and a run over 14 days old, are left out", async () => {
    b.github.pulls[FOREIGN] = [
      { branch: "mine", state: "CLOSED", updatedAt: new Date(T0 - 2 * DAY).toISOString() },
      { branch: "open" },
    ];
    b.github.runs.push({ id: 7, branch: "open", createdMs: T0 - 15 * DAY });
    await b.sync();
    expect(b.stored()).toEqual([]);
    expect(b.github.count("branch=mine")).toBe(0);
  });

  test("a visit that fails is not tried again every minute", async () => {
    b.github.permissions["me/app"] = { push: true };
    seedGithubRepo(b.context(), "me/app");
    await b.sync();
    b.github.calls.length = 0;
    b.github.overrides = [{ match: "/graphql", status: 502 }];
    for (let m = 10; m <= 19; m++) await b.sync(T0 + m * MINUTE);
    expect(b.github.calls.filter((c) => c.body.includes("updated-desc"))).toHaveLength(1);
  });

  test("a visit in which nothing could be read fails the run", async () => {
    await b.sync();
    b.github.overrides = [{ match: "/graphql", status: 502 }];
    await expect(b.sync(T0 + 11 * MINUTE)).rejects.toThrow("could not be reached");
    b.github.overrides = [{ match: "branch=", status: 500 }];
    await expect(b.sync(T0 + 12 * MINUTE)).rejects.toThrow("HTTP 500");
  });
});

describe("every run is read as before", () => {
  test.each([
    ["push is allowed", { push: true }],
    ["maintain is allowed", { push: false, maintain: true }],
    ["admin is allowed", { push: false, admin: true }],
    ["the answer has no permissions", null],
    ["push is not mentioned", { pull: true }],
  ])("when %s", async (_what, permissions) => {
    b.github.permissions[FOREIGN] = permissions;
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });

  test.each([403, 404, 500, 0])("when the repository answers %d", async (status) => {
    b.github.overrides = [{ match: "/repos/big/project?", status }];
    const real = b.github.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) =>
      String(input).endsWith("/repos/big/project")
        ? status === 0
          ? Promise.reject(new Error("down"))
          : new Response("{}", { status, headers: { "x-ratelimit-remaining": "9" } })
        : real(input, init)) as typeof globalThis.fetch;
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });

  test("when the login is not known", async () => {
    b.github.overrides = [{ match: "/user", status: 403 }];
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });

  test("when the repository answers under a new name", async () => {
    b.github.fullNames[FOREIGN] = "big/renamed";
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });

  test("when the owner's login owns it, in any case", async () => {
    seedGithubRepo(b.context(), "ME/fork");
    b.github.runs = [{ id: 8, full: "ME/fork", branch: "x", event: "push" }];
    await b.sync();
    expect(b.stored("ME/fork")).toEqual([8]);
    expect(b.github.calls.some((c) => c.url.endsWith("/repos/ME/fork"))).toBe(false);
  });

  test.each([
    [
      "a service",
      '[ci.service.web]\nrepos = ["github:Big/Project"]\ndeploy_workflow_pattern = "^d"\n',
    ],
    ["watch_repos", '[github]\nwatch_repos = ["big/project"]\n'],
    ["a broken value", '[github]\nwatch_repos = ["big/project"\n'],
  ])("when the config names it: %s", async (_what, config) => {
    b.config(config);
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });

  test("but a longer name in the config is another repository", async () => {
    b.config('[github]\nwatch_repos = ["big/project-two"]\n');
    await b.sync();
    expect(b.stored()).toEqual([1]);
  });

  test("when there is no config folder, and then nothing more is asked", async () => {
    const ctx = b.context();
    await b.sync(T0, { ...ctx, githubNamedRepos: () => null });
    expect(b.stored()).toEqual(READ_ALL);
    expect(b.github.count("/user")).toBe(0);
  });
});

describe("GitHub says the owner may not push", () => {
  test("that is believed when the owner is an outsider on every own pull request", async () => {
    await b.sync();
    expect(b.stored()).toEqual([1]);
  });

  test.each([
    ["a member", [{ branch: "mine" }, { branch: "b", association: "MEMBER" }]],
    ["a collaborator", [{ branch: "mine" }, { branch: "b", association: "COLLABORATOR" }]],
    // The token can be what is limited: by its scopes, or by an organization with single sign-on.
    ["without pull requests", []],
  ])("not when the owner is %s", async (_what, pulls) => {
    b.github.pulls[FOREIGN] = pulls;
    await b.sync();
    expect(b.stored()).toEqual(READ_ALL);
  });
});

describe("the answer over time", () => {
  test("a failed question keeps the last answer; a new one changes it", async () => {
    await b.sync();
    b.github.runs.push({ id: 20, branch: "theirs", headOwner: "stranger" });
    b.github.permissions = {};
    await b.sync(T0 + 61 * MINUTE);
    expect(b.stored()).toEqual([1]);
    b.github.permissions[FOREIGN] = { push: true };
    await b.sync(T0 + 72 * MINUTE);
    expect(b.stored()).toContain(20);
  });

  test("a new token is asked about again when its first run failed", async () => {
    await b.sync();
    b.github.login = "other";
    await b.fixture.vault.set("github.pat", "another-stub-pat");
    b.github.overrides = [{ match: "/repos/", status: 500 }];
    await expect(b.sync(T0 + MINUTE)).rejects.toThrow();
    b.github.overrides = [];
    b.github.permissions[FOREIGN] = { push: true };
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual(READ_ALL);
  });

  test("another account's token starts over", async () => {
    await b.sync();
    b.github.login = "other";
    // Nothing could be read, but that is no failure: the run's answer is to start over.
    await b.sync(T0 + 11 * MINUTE);
    b.github.permissions[FOREIGN] = { push: true };
    await b.sync(T0 + 12 * MINUTE);
    expect(b.stored()).toEqual(READ_ALL);
  });
});
