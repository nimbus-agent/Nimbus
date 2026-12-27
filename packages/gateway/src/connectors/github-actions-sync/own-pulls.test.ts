import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SyncContext } from "../../sync/types.ts";
import { GITHUB_DOTCOM_BASE } from "../github-api-base.ts";
import type { GhaRun } from "./api.ts";
import { allOwnPulls, newestOwnPulls } from "./own-pulls.ts";

const REPO = "acme/tools";
const ME = "ada";

const realFetch = globalThis.fetch;
let asked: Array<Record<string, unknown>>;
let answers: unknown[];

beforeEach(() => {
  asked = [];
  answers = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    asked.push(
      (JSON.parse(String(init?.body)) as { variables: Record<string, unknown> }).variables,
    );
    return new Response(JSON.stringify(answers.shift() ?? null));
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function run(): GhaRun {
  return {
    ctx: {
      rateLimiter: { acquire: () => Promise.resolve(), penalise: () => undefined },
    } as unknown as SyncContext,
    base: GITHUB_DOTCOM_BASE,
    headers: {},
    now: 0,
    bytes: 0,
    limited: false,
    otherAccount: false,
    accountConfirmed: false,
  };
}

const pull = (n: number, over: Record<string, unknown> = {}) => ({
  headRefName: `b${n}`,
  headRefOid: `sha${n}`,
  headRepositoryOwner: { login: "Ada" },
  state: "OPEN",
  updatedAt: "2026-12-01T00:00:00Z",
  authorAssociation: "CONTRIBUTOR",
  ...over,
});

function page(
  nodes: unknown,
  over: { total?: unknown; next?: string; viewer?: unknown; pageInfo?: unknown } = {},
) {
  return {
    data: {
      viewer: over.viewer ?? { login: "Ada" },
      search: {
        issueCount: "total" in over ? over.total : Array.isArray(nodes) ? nodes.length : 0,
        pageInfo:
          "pageInfo" in over
            ? over.pageInfo
            : { hasNextPage: over.next !== undefined, endCursor: over.next ?? null },
        nodes,
      },
    },
  };
}

describe("one pull request, as GitHub gives it", () => {
  test("the fork's owner in lower case, open or not, and its time", async () => {
    answers = [page([pull(1), pull(2, { state: "MERGED" })])];
    expect((await newestOwnPulls(run(), REPO, ME))?.pulls).toEqual([
      {
        branch: "b1",
        headSha: "sha1",
        headOwner: "ada",
        open: true,
        updatedMs: Date.parse("2026-12-01T00:00:00Z"),
        association: "CONTRIBUTOR",
      },
      expect.objectContaining({ branch: "b2", open: false }),
    ]);
  });

  test("a deleted fork has no owner, and missing details are not made up", async () => {
    answers = [
      page([
        pull(1, { headRepositoryOwner: null, updatedAt: undefined, authorAssociation: undefined }),
        pull(2, { headRepositoryOwner: {} }),
      ]),
    ];
    const pulls = (await newestOwnPulls(run(), REPO, ME))?.pulls;
    expect(pulls?.map((p) => p.headOwner)).toEqual([null, null]);
    expect(pulls?.[0]?.updatedMs).toBeNaN();
    expect(pulls?.[0]?.association).toBe("");
  });
});

describe("an answer that is not whole counts as none", () => {
  test.each([
    ["not an object", "sorry"],
    ["errors beside the data", { ...page([pull(1)]), errors: [{ message: "timeout" }] }],
    ["no data", {}],
    ["no viewer", { data: { ...page([pull(1)]).data, viewer: null } }],
    ["no search", { data: { viewer: { login: ME } } }],
    ["no count", page([pull(1)], { total: undefined })],
    ["no list", page("none", { total: 1 })],
    ["a pull request that is null", page([pull(1), null])],
    ["one without a branch", page([pull(1, { headRefName: undefined })])],
    ["one with an empty branch", page([pull(1, { headRefName: "" })])],
    ["one without a commit", page([pull(1, { headRefOid: undefined })])],
    ["one with an empty commit", page([pull(1, { headRefOid: "" })])],
  ])("%s", async (_name, answer) => {
    answers = [answer, answer];
    const r = run();
    expect(await newestOwnPulls(r, REPO, ME)).toBeNull();
    expect(await allOwnPulls(r, REPO, ME)).toBeNull();
    expect(asked).toHaveLength(2);
    expect(r.otherAccount).toBe(false);
  });

  test("another account's answer is refused and remembered", async () => {
    answers = [page([pull(1)], { viewer: { login: "Bob" } })];
    const r = run();
    expect(await newestOwnPulls(r, REPO, ME)).toBeNull();
    expect(r.otherAccount).toBe(true);
  });

  test("a name that is more than a name never reaches the search", async () => {
    expect(await newestOwnPulls(run(), "acme/tools author:bob", ME)).toBeNull();
    expect(await newestOwnPulls(run(), REPO, "ada author:bob")).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe("every pull request, or none", () => {
  test("follows the pages with the cursor", async () => {
    answers = [page([pull(1)], { total: 2, next: "c1" }), page([pull(2)], { total: 2 })];
    expect((await allOwnPulls(run(), REPO, ME))?.map((p) => p.branch)).toEqual(["b1", "b2"]);
    expect(asked.map((v) => v["after"])).toEqual([null, "c1"]);
  });

  test("fewer than GitHub counted is not the whole list", async () => {
    answers = [page([pull(1)], { total: 2 })];
    expect(await allOwnPulls(run(), REPO, ME)).toBeNull();
  });

  test("a next page without a cursor, or no page details, cannot be followed", async () => {
    for (const pageInfo of [{ hasNextPage: true }, undefined]) {
      answers = [page([pull(1)], { total: 2, pageInfo })];
      expect(await allOwnPulls(run(), REPO, ME)).toBeNull();
    }
  });

  test("none at all, or more than the search can give", async () => {
    for (const total of [0, 1001]) {
      answers = [page([], { total })];
      expect(await allOwnPulls(run(), REPO, ME)).toBeNull();
    }
  });

  test("a list that never ends stops at the search's own limit", async () => {
    answers = Array.from({ length: 12 }, (_, i) => page([pull(i)], { total: 1000, next: `c${i}` }));
    expect(await allOwnPulls(run(), REPO, ME)).toBeNull();
    expect(asked).toHaveLength(10);
  });
});
