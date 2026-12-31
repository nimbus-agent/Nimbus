import { afterEach, describe, expect, test } from "bun:test";
import type { SyncContext } from "../sync/types.ts";
import { DAY, NOW } from "./azure-devops/testing/fake-azure-devops.ts";
import { ADA } from "./azure-devops/testing/pull-request.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

const HOUR = DAY / 24;
const iso = (at: number): string => new Date(at).toISOString();
const closed = (at: number, status = "completed") => ({ status, closedDate: iso(at) });

type World = ReturnType<typeof world>;

/** The stored pull requests as `<number> <state>`, by number. */
function stored({ db }: World): string[] {
  return (
    db
      .query(
        `SELECT json_extract(metadata, '$.number') AS n, json_extract(metadata, '$.state') AS s
           FROM item WHERE service = 'azure_devops' AND type = 'pr' ORDER BY n`,
      )
      .all() as { n: number; s: string }[]
  ).map(({ n, s }) => `${String(n)} ${s}`);
}

/** Runs until nothing is left to do, and says how many runs that took. */
async function untilDone(w: World, more: Partial<SyncContext> = {}): Promise<number> {
  for (let runs = 1; runs < 20; runs++) {
    if ((await w.run(more)).hasMore !== true) return runs;
  }
  throw new Error("never done");
}

function listsAsked(w: World) {
  return w.azure.asked("/git/pullrequests").map(({ path, query }) => ({
    project: path.split("/")[0],
    status: query["searchCriteria.status"],
    from: query["searchCriteria.minTime"],
    to: query["searchCriteria.maxTime"],
    skip: query["$skip"],
  }));
}

describe("reading pull requests", () => {
  test("the run that finds a new project reads the others' too", async () => {
    const w = world([PAY, WEB], ["Payments"]);
    await w.run();
    w.config = { kind: "ok", config: { projects: null } };
    w.azure.pull(1, PAY.id);
    w.azure.pull(2, WEB.id);
    await w.run();
    expect(stored(w)).toEqual(["1 open", "2 open"]);
  });

  test("the first run reads the open ones and 30 days of closed ones, the next what changed since", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id, { creationDate: iso(NOW - 90 * DAY), workItemRefs: [{ id: "7" }] });
    w.azure.pull(2, PAY.id, closed(NOW - DAY));
    w.azure.pull(3, PAY.id, closed(NOW - DAY, "abandoned"));
    w.azure.pull(4, PAY.id, closed(NOW - 40 * DAY));
    expect(await w.run()).toMatchObject({ itemsUpserted: 3, hasMore: false });
    expect(stored(w)).toEqual(["1 open", "2 merged", "3 closed"]);
    const [open, ...rest] = listsAsked(w);
    expect(open).toMatchObject({ status: "active", skip: "0" });
    const span = { from: iso(NOW - 30 * DAY), to: iso(NOW) };
    expect(rest).toMatchObject([
      { status: "completed", ...span },
      { status: "abandoned", ...span },
    ]);
    const meta = w.ctx.itemMetadata("azure_devops:pr-1") ?? "";
    expect(JSON.parse(meta)).toMatchObject({ work_items: [7], repo: "acme/payments/api" });

    w.azure.calls.length = 0;
    w.now = NOW + HOUR;
    w.azure.pull(1, PAY.id, closed(NOW + HOUR / 2));
    expect(await w.run()).toMatchObject({ itemsUpserted: 1 });
    expect(stored(w)).toEqual(["1 merged", "2 merged", "3 closed"]);
    expect(listsAsked(w)[1]).toMatchObject({ from: iso(NOW - HOUR), to: iso(NOW + HOUR) });
    expect(w.azure.askedSingly()).toEqual([1]);
  });

  test("a wider history that the owner asked for", async () => {
    const w = world([PAY]);
    w.azure.pull(4, PAY.id, closed(NOW - 200 * DAY));
    await w.run({ historyFloorMs: NOW - 365 * DAY });
    expect(stored(w)).toEqual(["4 merged"]);
  });

  test("an unchanged one is neither asked for nor written, but a new vote on it is stored", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id, { description: "x".repeat(900) });
    await w.run();
    w.azure.calls.length = 0;
    w.azure.pull(1, PAY.id, { reviewers: [{ ...ADA, vote: 10 }] });
    expect(await w.run()).toMatchObject({ itemsUpserted: 0 });
    expect(w.azure.askedSingly()).toEqual([]);
    expect(w.ids()).toEqual(["pr-1", "pr-1#reviewer-guid-ada"]);
  });

  test("250 closed ones take two runs and none is lost; none of them is asked for as a missing one", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 250; i++) w.azure.pull(i, PAY.id, closed(NOW - DAY));
    expect(await w.run()).toMatchObject({ itemsUpserted: 200, hasMore: true });
    expect(await w.run()).toMatchObject({ itemsUpserted: 50, hasMore: false });
    expect(stored(w)).toHaveLength(250);
    expect(new Set(w.azure.askedSingly()).size).toBe(250);
    expect(w.azure.askedSingly()).toHaveLength(250);
    expect(new Set(listsAsked(w).map((l) => l.skip))).toEqual(new Set(["0", "100", "200"]));
    // The tickets were read to their end in the first run, so the second asked nothing about them.
    expect(w.azure.asked("workitemrevisions")).toHaveLength(1);
  });

  test("25 pages a run, over all projects", async () => {
    const w = world(
      Array.from({ length: 10 }, (_, i) => ({ id: `p-${String(i)}`, name: `P${String(i)}` })),
    );
    expect(await w.run()).toMatchObject({ hasMore: true });
    expect(listsAsked(w)).toHaveLength(25);
    expect(await w.run()).toMatchObject({ hasMore: false });
    expect(listsAsked(w)).toHaveLength(30);
  });
});

describe("a pull request that is closed or goes away", () => {
  test("closed between the open ones and the closed ones: it ends as merged", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id);
    w.azure.intercept = ({ query }) => {
      if (query["searchCriteria.status"] === "completed") w.azure.pull(1, PAY.id, closed(NOW));
      return undefined;
    };
    await w.run();
    expect(stored(w)).toEqual(["1 merged"]);
  });

  test("closed after the closed ones were read: it stays open until the next run", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id);
    w.azure.intercept = ({ query }) => {
      if (query["searchCriteria.status"] === "abandoned") w.azure.pull(1, PAY.id, closed(NOW + 5));
      return undefined;
    };
    await w.run();
    expect(stored(w)).toEqual(["1 open"]);
    w.azure.intercept = undefined;
    w.now = NOW + HOUR;
    await w.run();
    expect(stored(w)).toEqual(["1 merged"]);
  });

  test("50 open ones of a repository that was deleted go in three runs, with their votes", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 50; i++) w.azure.pull(i, PAY.id, { reviewers: [{ ...ADA, vote: 10 }] });
    await w.run();
    w.azure.pulls.clear();
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      expect(await w.run()).toMatchObject({ hasMore: false });
      left.push(stored(w).length);
    }
    expect(left).toEqual([30, 10, 0]);
    expect(w.ids()).toEqual([]);
  });

  test("one no list names, that is still there, is kept as it is now", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id);
    await w.run();
    w.azure.pull(1, PAY.id, closed(NOW - 60 * DAY));
    await w.run();
    expect(stored(w)).toEqual(["1 merged"]);
  });

  test("a project that leaves the list takes its pull requests and votes along", async () => {
    const w = world();
    w.azure.pull(1, PAY.id, { reviewers: [{ ...ADA, vote: 10 }] });
    w.azure.pull(2, WEB.id);
    await w.run();
    w.config = { kind: "ok", config: { projects: ["Web"] } };
    expect(await w.run()).toMatchObject({ itemsDeleted: 2 });
    expect(w.ids()).toEqual(["pr-2"]);
  });
});

describe("a thousand open ones", () => {
  const THREE = [PAY, WEB, { id: "p-ops", name: "Ops" }];

  test("the rest is not read, nothing is removed, and the next round counts from zero", async () => {
    const w = world(THREE);
    for (let i = 1; i <= 600; i++) w.azure.pull(i, PAY.id);
    w.azure.pull(2001, "p-ops");
    await untilDone(w);
    expect(stored(w)).toHaveLength(601);

    for (let i = 601; i <= 1101; i++) w.azure.pull(i, WEB.id);
    await untilDone(w);
    expect(w.report()?.prs.openCapped).toBe(true);
    expect((await w.run()).truncated).toContain("1,000");
    expect(stored(w)).toHaveLength(1001);
    expect(stored(w)).toContain("2001 open");
    expect(w.azure.askedSingly()).not.toContain(601);

    for (let i = 601; i <= 1101; i++) w.azure.pull(i, WEB.id, closed(NOW - DAY));
    await untilDone(w);
    expect(w.report()?.prs.openCapped).toBe(false);
    expect((await w.run()).truncated).toBeUndefined();
  }, 60_000);

  test("exactly a thousand are all of them, also when a page was read twice", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 1000; i++) w.azure.pull(i, PAY.id);
    expect(await untilDone(w)).toBe(5);
    expect(w.report()?.prs.openCapped).toBe(false);
    expect(stored(w)).toHaveLength(1000);
  }, 60_000);
});
