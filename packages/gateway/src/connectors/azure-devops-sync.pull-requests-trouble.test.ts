import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import { type AdoCall, DAY, NOW, signInPage } from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

const isTickets = (c: AdoCall): boolean => c.path.includes("/wit/");
const isCode = (c: AdoCall): boolean => c.path.includes("/git/");
const status = (code: number) => (): Response => Response.json({}, { status: code });
const closed = { status: "completed", closedDate: new Date(NOW - DAY).toISOString() };

/** Answers these requests so; every other one goes to the organization. */
const answer = (which: (c: AdoCall) => boolean, how: () => Response) => (c: AdoCall) =>
  which(c) ? how() : undefined;

describe("tickets and pull requests are read apart", () => {
  test("every ticket request fails: the pull requests are read, and the failure is reported", async () => {
    const w = world();
    w.azure.pull(1, PAY.id);
    w.azure.intercept = answer(isTickets, status(500));
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()?.failed).toEqual(["Payments", "Web"]);
    expect(w.ids()).toEqual(["pr-1"]);
  });

  test("all parts fail: the run fails with the tickets' error and keeps its place", async () => {
    const w = world();
    w.azure.ci.status = 500;
    w.azure.intercept = answer((c) => isTickets(c) || isCode(c), status(500));
    expect((await w.failure()).message).toContain("Azure DevOps ticket");
    expect(w.report()?.prs.failed).toEqual(["Payments", "Web"]);
  });

  test("the pull requests fail: the tickets stand, and no further run is asked for", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.intercept = answer(isCode, status(500));
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()?.prs.failed).toEqual(["Payments", "Web"]);
  });

  test("tickets that take another run do not hold up the pull requests", async () => {
    const w = world([PAY]);
    w.azure.pageSize = 1;
    for (let i = 1; i <= 30; i++) w.azure.put(i, PAY.id);
    w.azure.pull(1, PAY.id);
    expect(await w.run()).toMatchObject({ itemsUpserted: 26, hasMore: true });
    w.azure.calls.length = 0;
    expect(await w.run()).toMatchObject({ itemsUpserted: 5, hasMore: false });
    expect(w.azure.calls.filter(isCode)).toEqual([]);
  });

  test("tickets that fail while the token may read neither code nor builds: nothing was read, so the run fails", async () => {
    const w = world();
    w.azure.ci.status = 401;
    w.azure.intercept = (c) => (isCode(c) ? signInPage() : answer(isTickets, status(500))(c));
    expect((await w.failure()).message).toContain("Azure DevOps ticket");
  });
});

describe("a token without the right to read code", () => {
  test.each([
    ["a redirect", signInPage],
    ["a 401", status(401)],
  ])("%s: the tickets stand, the run is good, and it is reported", async (_name, refused) => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.pull(1, PAY.id);
    w.azure.intercept = answer(isCode, refused);
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()?.prs.refused).toBe(true);
    expect(w.azure.calls.filter(isCode)).toHaveLength(1);
    expect(w.azure.asked("_apis/projects/p-pay")).toHaveLength(1);

    w.azure.intercept = undefined;
    expect(await w.run()).toMatchObject({ itemsUpserted: 1 });
    expect(w.report()?.prs.refused).toBe(false);
    expect(w.ids()).toEqual(["1", "pr-1"]);
  });

  test("403 for every project is the same", async () => {
    const w = world();
    w.azure.intercept = answer(isCode, status(403));
    expect(await w.run()).toMatchObject({ hasMore: false });
    expect(w.report()?.prs.refused).toBe(true);
  });

  test("403 for one project: the others are read, and it is named", async () => {
    const w = world();
    w.azure.pull(1, WEB.id);
    w.azure.intercept = answer((c) => isCode(c) && c.path.startsWith(PAY.id), status(403));
    await w.run();
    expect(w.ids()).toEqual(["pr-1"]);
    expect(w.report()?.prs).toMatchObject({ refused: false, notAllowed: ["Payments"], failed: [] });
  });

  test("a token that is dead everywhere: sign in again", async () => {
    const w = world();
    w.azure.intercept = answer((c) => isCode(c) || c.path === "_apis/projects/p-pay", signInPage);
    expect(await w.failure()).toBeInstanceOf(UnauthenticatedError);
    expect(w.report()?.prs.refused).toBe(false);
  });

  test("one that dies after pull requests were read: sign in again, without a second question", async () => {
    const w = world();
    w.azure.intercept = answer((c) => isCode(c) && c.path.startsWith(WEB.id), signInPage);
    expect(await w.failure()).toBeInstanceOf(UnauthenticatedError);
    expect(w.azure.asked("_apis/projects/p-web")).toEqual([]);
  });

  test("the question behind it asks to wait or fails: passed on as it is", async () => {
    const check = (c: AdoCall): boolean => c.path === "_apis/projects/p-pay";
    const busy = world();
    busy.azure.intercept = (c) => (isCode(c) ? signInPage() : answer(check, status(429))(c));
    expect(await busy.failure()).toBeInstanceOf(RateLimitError);
    expect(busy.report()?.prs.refused).toBe(false);
    const w = world([PAY]);
    w.azure.intercept = (c) => (isCode(c) ? signInPage() : answer(check, status(500))(c));
    expect(await w.run()).toMatchObject({ hasMore: false });
    expect(w.report()?.prs).toMatchObject({ refused: false, failed: ["Payments"] });
  });
});

describe("a reading that stops", () => {
  test("asked to wait in the middle: what was read is stored, and the next run goes on there", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 3; i++) w.azure.pull(i, PAY.id);
    let answered = 0;
    w.azure.intercept = (c) => {
      if (!/\/pullrequests\/\d+$/.test(c.path) || ++answered !== 2) return undefined;
      return Response.json(w.azure.pulls.get(2), { headers: { "retry-after": "90" } });
    };
    expect(await w.failure()).toBeInstanceOf(RateLimitError);
    expect(w.ids()).toEqual(["pr-2", "pr-3"]);
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.azure.askedSingly()).toEqual([3, 2, 1]);
  });

  test("a project that fails half way begins anew at its open ones, and forgets none of them", async () => {
    const w = world([PAY]);
    w.azure.pull(1, PAY.id);
    for (let i = 10; i < 260; i++) w.azure.pull(i, PAY.id, closed);
    expect(await w.run()).toMatchObject({ hasMore: true });
    w.azure.intercept = answer(isCode, status(500));
    await w.failure();
    w.azure.pulls.delete(1);
    w.azure.intercept = undefined;
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.calls.find(isCode)?.query["searchCriteria.status"]).toBe("active");
    expect(w.ids()).toHaveLength(250);
    expect(w.ids()).not.toContain("pr-1");
  });

  test("a sync by hand begins a new round", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 250; i++) w.azure.pull(i, PAY.id);
    expect(await w.run()).toMatchObject({ hasMore: true });
    w.azure.calls.length = 0;
    expect(await w.run({ forced: true })).toMatchObject({ hasMore: false });
    expect(w.azure.calls.find(isCode)?.query["$skip"]).toBe("0");
    expect(w.ids()).toHaveLength(250);
  });

  test("an outage does not try a hundred projects", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      id: `p-${String(i)}`,
      name: `P${String(i)}`,
    }));
    const w = world(many);
    w.azure.intercept = answer(isCode, status(500));
    await w.run();
    expect(w.azure.calls.filter(isCode)).toHaveLength(3);
  });
});
