import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError } from "../sync/types.ts";
import { type AdoCall, DAY, NOW, signInPage } from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

const isCode = (c: AdoCall): boolean => c.path.includes("/git/");
const isSingle = (c: AdoCall): boolean => /\/pullrequests\/\d+$/.test(c.path);
const status = (code: number): Response => Response.json({}, { status: code });
const closed = (at: number) => ({ status: "completed", closedDate: new Date(at).toISOString() });

describe("the pull requests Nimbus knows to be open", () => {
  test("closed, and its repository gone before it was read: it is removed, not left open", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id);
    await w.run();
    w.azure.pull(1, PAY.id, closed(NOW - 1000));
    w.azure.intercept = (c) => (isSingle(c) ? status(404) : undefined);
    await w.run();
    expect(w.ids()).toEqual([]);
  });

  test.each([
    ["deleted", (w: ReturnType<typeof world>) => w.azure.pulls.delete(1), []],
    [
      "closed long ago",
      (w: ReturnType<typeof world>) => w.azure.pull(1, PAY.id, closed(NOW - 90 * DAY)),
      ["pr-1"],
    ],
  ] as const)(
    "a lost cursor: one that was %s since is still looked for",
    async (_name, change, left) => {
      const w = world([PAY, WEB]);
      w.azure.pull(1, PAY.id);
      w.azure.pull(2, WEB.id);
      await w.run();
      change(w);
      w.cursor = null;
      await w.run();
      expect(w.ids()).toEqual([...left, "pr-2"]);
      const open = w.db.query(
        "SELECT count(*) AS n FROM item WHERE json_extract(metadata, '$.state') = 'open'",
      );
      expect(open.get()).toEqual({ n: 1 });
    },
  );
});

describe("a round that does not end at once", () => {
  test("the limit of open ones stays said until a whole round found fewer", async () => {
    const w = world([PAY, WEB]);
    for (let i = 1; i <= 1001; i++) w.azure.pull(i, PAY.id);
    while ((await w.run()).hasMore) expect(w.report()?.prs.openCapped).toBe(false);
    expect(w.report()?.prs.openCapped).toBe(true);
    w.azure.intercept = (c) =>
      isCode(c)
        ? new Response('{"value":[]}', { status: 200, headers: { "retry-after": "90" } })
        : undefined;
    expect(await w.failure()).toBeInstanceOf(RateLimitError);
    expect(w.report()?.prs.openCapped).toBe(true);
    w.azure.pulls.clear();
    w.azure.intercept = undefined;
    while ((await w.run()).hasMore);
    expect(w.report()?.prs.openCapped).toBe(false);
  }, 60_000);

  test("a list that always asks for a pause: every run still stores one", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 3; i++) w.azure.pull(i, PAY.id);
    w.azure.intercept = (c) =>
      isCode(c) && !isSingle(c)
        ? Response.json(
            { value: [3, 2, 1].map((i) => w.azure.pulls.get(i)) },
            { headers: { "x-ratelimit-delay": "5" } },
          )
        : undefined;
    for (const count of [1, 2, 3]) {
      expect(await w.failure()).toBeInstanceOf(RateLimitError);
      expect(w.ids()).toHaveLength(count);
    }
  });

  test("a project that could not be read at first is still read as far back as was asked", async () => {
    const w = world();
    w.azure.pull(1, PAY.id, closed(NOW - 80 * DAY));
    w.azure.intercept = (c) => (isCode(c) && c.path.startsWith(PAY.id) ? status(500) : undefined);
    await w.run({ historyFloorMs: NOW - 100 * DAY });
    w.azure.intercept = undefined;
    await w.run();
    expect(w.ids()).toEqual(["pr-1"]);
  });
});

describe("the question whether the token may read code at all", () => {
  test.each([
    [500, "failed"],
    [403, "notAllowed"],
  ] as const)(
    "answered with %p: the project is named, and the others are read",
    async (code, list) => {
      const w = world();
      w.azure.pull(1, WEB.id);
      w.azure.intercept = (c) => {
        if (c.path === "_apis/projects/p-pay") return status(code);
        return isCode(c) && c.path.startsWith(PAY.id) ? signInPage() : undefined;
      };
      await w.run();
      expect(w.report()?.prs[list]).toEqual(["Payments"]);
      expect(w.ids()).toEqual(["pr-1"]);
    },
  );
});
