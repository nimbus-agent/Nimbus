import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "../sync/types.ts";
import { type AdoCall, DAY, NOW, signInPage } from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

describe("the change stream", () => {
  test("a first run reads 30 days of every project, the next only what changed", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    w.azure.put(3, PAY.id, {}, { at: NOW - 40 * DAY });
    w.azure.put(4, PAY.id, { "System.WorkItemType": "Test Case" });
    const first = await w.run();
    expect(first).toMatchObject({ itemsUpserted: 2, itemsDeleted: 0, hasMore: false });
    expect(w.ids()).toEqual(["1", "2"]);
    const [stream] = w.azure.asked("workitemrevisions");
    expect(stream?.query).toMatchObject({
      startDateTime: new Date(NOW - 30 * DAY).toISOString(),
      includeLatestOnly: "true",
      includeDeleted: "true",
      includeIdentityRef: "true",
      $expand: "fields",
    });

    w.azure.calls.length = 0;
    w.azure.put(1, PAY.id, { "System.State": "Closed" });
    expect(await w.run()).toMatchObject({ itemsUpserted: 1 });
    const tickets = w.azure.calls.filter((c) => c.path.includes("/wit/"));
    expect(tickets.map((c) => c.path)).toEqual([
      "p-pay/_apis/wit/reporting/workitemrevisions",
      "p-pay/_apis/wit/workitemsbatch",
      "p-web/_apis/wit/reporting/workitemrevisions",
    ]);
    for (const call of w.azure.asked("workitemrevisions")) {
      expect(call.query).toHaveProperty("continuationToken");
      expect(call.query).not.toHaveProperty("startDateTime");
      expect(call.redirect).toBe("manual");
    }
  });

  test("a wider history that the owner asked for", async () => {
    const w = world([PAY]);
    w.azure.put(3, PAY.id, {}, { at: NOW - 200 * DAY });
    await w.run({ historyFloorMs: NOW - 365 * DAY });
    expect(w.ids()).toEqual(["3"]);
  });

  test("25 pages a run; the next run goes on at the same place, and reaches the last project", async () => {
    const w = world();
    w.azure.pageSize = 1;
    for (let i = 1; i <= 30; i++) w.azure.put(i, PAY.id);
    w.azure.put(99, WEB.id);
    expect(await w.run()).toMatchObject({ itemsUpserted: 25, hasMore: true });
    expect(await w.run()).toMatchObject({ itemsUpserted: 6, hasMore: false });
    expect(w.ids()).toHaveLength(31);
    expect(await w.run()).toMatchObject({ itemsUpserted: 0, hasMore: false });
  });

  test("a wider history holds for the whole first round, also over several runs", async () => {
    const w = world();
    w.azure.pageSize = 1;
    for (let i = 1; i <= 26; i++) w.azure.put(i, PAY.id);
    w.azure.put(99, WEB.id, {}, { at: NOW - 200 * DAY });
    await w.run({ historyFloorMs: NOW - 365 * DAY });
    await w.run();
    expect(w.ids()).toContain("99");
  });

  test.each(["field", "row"] as const)("a ticket deleted there goes here (%s)", async (deleted) => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id);
    w.azure.put(2, PAY.id);
    await w.run();
    w.azure.put(1, PAY.id, {}, { deleted });
    expect(await w.run()).toMatchObject({ itemsDeleted: 1 });
    expect(w.ids()).toEqual(["2"]);
    // Deleted before it was ever read: nothing to delete, nothing written.
    w.azure.put(7, PAY.id, {}, { deleted });
    expect(await w.run()).toMatchObject({ itemsUpserted: 0, itemsDeleted: 0 });
  });

  test("a ticket that moved to another project stays with that one", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.put(1, WEB.id);
    w.azure.intercept = (call) =>
      call.path.startsWith("p-pay/_apis/wit/reporting")
        ? Response.json({
            values: [{ id: 1, fields: { "System.TeamProject": "Web", "System.Title": "x" } }],
            continuationToken: "z",
            isLastBatch: true,
          })
        : undefined;
    await w.run();
    const row = w.db.query("SELECT url FROM item WHERE external_id = '1'").get();
    expect(row).toEqual({ url: "https://dev.azure.com/acme/Web/_workitems/edit/1" });
  });

  test("a project renamed since the list was read: its tickets are not taken for someone else's", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.projects = [{ id: PAY.id, name: "Money" }];
    w.azure.put(1, PAY.id, { "System.Title": "Renamed" });
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, itemsDeleted: 0 });
    expect(w.db.query("SELECT url FROM item WHERE external_id = '1'").get()).toEqual({
      url: "https://dev.azure.com/acme/Money/_workitems/edit/1",
    });
  });

  test.each([
    ["no list", { continuationToken: "x", isLastBatch: true }],
    ["no mark for the next run", { values: [], isLastBatch: true }],
    ["not whether it is the last", { values: [], continuationToken: "x" }],
  ])("an answer with %s is a failure, not 'nothing changed'", async (_name, body) => {
    const w = world([PAY]);
    w.azure.codeStatus = 403;
    w.azure.ci.status = 403;
    w.azure.intercept = (c) => (c.path.includes("reporting") ? Response.json(body) : undefined);
    expect(await w.failure()).toBeInstanceOf(SyncRequestFailedError);
  });

  test("a stream that never moves on ends as a failure", async () => {
    const w = world([PAY]);
    w.azure.codeStatus = 403;
    w.azure.ci.status = 403;
    w.azure.intercept = (c) =>
      c.path.includes("reporting")
        ? Response.json({ values: [], continuationToken: "same", isLastBatch: false })
        : undefined;
    expect(await w.failure()).toBeInstanceOf(SyncRequestFailedError);
    expect(w.azure.asked("workitemrevisions")).toHaveLength(2);
  });
});

describe("which projects", () => {
  test("only the listed ones, whatever the case; the name that does not exist is reported", async () => {
    const w = world([PAY, WEB], ["payments", "Gone"]);
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    await w.run();
    expect(w.ids()).toEqual(["1"]);
    expect(w.report()).toMatchObject({ projects: ["Payments"], missing: ["Gone"] });
  });

  test("a project taken off the list goes at the next run, not after a day", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    await w.run();
    w.config = { kind: "ok", config: { projects: ["Web"] } };
    expect(await w.run()).toMatchObject({ itemsDeleted: 1 });
    expect(w.ids()).toEqual(["2"]);
  });

  test("the list is read again after a day and on a sync by hand; a project that is gone goes", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    await w.run();
    w.azure.projects = [WEB];
    await w.run();
    expect(w.ids()).toEqual(["1", "2"]);
    await w.run({ forced: true });
    expect(w.ids()).toEqual(["2"]);
    w.azure.projects = [WEB, PAY];
    w.now += DAY + 1;
    await w.run();
    expect(w.report()?.projects).toHaveLength(2);
  });

  test("a list over several pages is whole before anything is removed", async () => {
    const w = world();
    w.azure.put(2, WEB.id);
    await w.run();
    w.azure.projectsPerPage = 1;
    w.azure.intercept = (c) =>
      c.query["continuationToken"] === "1" && c.path === "_apis/projects"
        ? Response.json({}, { status: 500 })
        : undefined;
    expect(await w.failure({ forced: true })).toBeInstanceOf(SyncRequestFailedError);
    expect(w.ids()).toEqual(["2"]);
    w.azure.intercept = undefined;
    await w.run({ forced: true });
    expect(w.report()?.projects).toHaveLength(2);
  });

  test.each([
    ["an empty list", () => Response.json({ value: [] })],
    ["another shape", () => Response.json({ count: 0 })],
    ["a project without an id", () => Response.json({ value: [{ name: "Web" }] })],
  ])("%s removes nothing and is a failure", async (_name, answer) => {
    const w = world();
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.intercept = (c) => (c.path === "_apis/projects" ? answer() : undefined);
    expect(await w.failure({ forced: true })).toBeInstanceOf(SyncRequestFailedError);
    expect(w.ids()).toEqual(["1"]);
  });

  test("a mistyped name that was corrected is not reported any longer", async () => {
    const w = world();
    w.config = { kind: "ok", config: { projects: ["Payments"] } };
    await w.run();
    w.config = { kind: "ok", config: { projects: ["Paymnets"] } };
    await w.failure();
    w.config = { kind: "ok", config: { projects: ["Payments"] } };
    await w.run();
    expect(w.report()?.missing).toEqual([]);
  });

  test("the run that finds a new project reads the others too", async () => {
    const w = world([PAY]);
    await w.run();
    w.azure.projects.push(WEB);
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    await w.run({ forced: true });
    expect(w.ids()).toEqual(["1", "2"]);
  });

  test("none of the listed names exists: a failure that says so, and nothing goes", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    await w.run();
    w.config = { kind: "ok", config: { projects: ["Paymnets"] } };
    const err = await w.failure();
    expect(err.message).toContain("none of the projects listed in [azure_devops] was found");
    expect(w.ids()).toEqual(["1"]);
    expect(w.report()?.missing).toEqual(["Paymnets"]);
  });

  test("a broken setting reads nothing and removes nothing", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.calls.length = 0;
    w.config = { kind: "error", message: "[azure_devops].projects must be a list of strings" };
    expect((await w.failure()).message).toContain("must be a list of strings");
    expect(w.azure.calls).toEqual([]);
    expect(w.ids()).toEqual(["1"]);
  });
});

describe("what goes wrong", () => {
  const stream = (project: string) => (c: AdoCall) => c.path.startsWith(`${project}/_apis/wit/rep`);

  test("the token expires in the middle: sign in again, with the place kept", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    w.azure.intercept = (c) => (stream(WEB.id)(c) ? signInPage() : undefined);
    expect(await w.failure()).toBeInstanceOf(UnauthenticatedError);
    expect(w.ids()).toEqual(["1"]);
    w.azure.intercept = undefined;
    w.azure.calls.length = 0;
    await w.run();
    expect(w.ids()).toEqual(["1", "2"]);
    expect(w.azure.asked("workitemrevisions").map((c) => c.path)).toEqual([
      "p-web/_apis/wit/reporting/workitemrevisions",
    ]);
  });

  test("one project without the right: the others are read, and it is named", async () => {
    const w = world();
    w.azure.put(2, WEB.id);
    w.azure.intercept = (c) =>
      c.path.startsWith(PAY.id) ? Response.json({}, { status: 403 }) : undefined;
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()).toMatchObject({ notAllowed: ["Payments"], failed: [] });
  });

  test("no project with the right: a failure, and the report is kept", async () => {
    const w = world();
    w.azure.codeStatus = 403;
    w.azure.ci.status = 403;
    w.azure.intercept = (c) =>
      c.path.includes("/wit/") ? Response.json({}, { status: 403 }) : undefined;
    expect((await w.failure()).message).toContain("the token may not read tickets");
    expect(w.report()?.notAllowed).toEqual(["Payments", "Web"]);
  });

  test("one project that fails: the others are read, it is named, and asked again at the next run", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    w.azure.intercept = (c) => (stream(PAY.id)(c) ? Response.json({}, { status: 500 }) : undefined);
    await w.run();
    expect(w.ids()).toEqual(["2"]);
    expect(w.report()?.failed).toEqual(["Payments"]);
    w.azure.intercept = undefined;
    await w.run();
    expect(w.ids()).toEqual(["1", "2"]);
    expect(w.report()?.failed).toEqual([]);
  });

  test("an outage does not try a hundred projects", async () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      id: `p-${String(i)}`,
      name: `P${String(i)}`,
    }));
    const w = world(many);
    await w.run();
    w.azure.calls.length = 0;
    w.azure.intercept = () => Response.json({}, { status: 500 });
    expect((await w.failure()).message).toContain("HTTP 500");
    // Three for the tickets, three for the pull requests, three for the builds.
    expect(w.azure.calls).toHaveLength(9);
  });

  test("a place that Azure DevOps no longer knows is read afresh", async () => {
    const w = world([PAY]);
    w.azure.codeStatus = 403;
    w.azure.ci.status = 403;
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.intercept = (c) =>
      c.query["continuationToken"] === undefined ? undefined : Response.json({}, { status: 400 });
    await w.failure();
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.asked("workitemrevisions")[0]?.query).toHaveProperty("startDateTime");
  });

  test("asked to wait after a page: the page is stored, and the next run goes on behind it", async () => {
    const w = world([PAY]);
    w.azure.pageSize = 1;
    w.azure.put(1, PAY.id);
    w.azure.put(2, PAY.id);
    await w.run();
    w.azure.put(3, PAY.id);
    w.azure.put(4, PAY.id);
    let page: Response | undefined;
    w.azure.intercept = (c) => {
      if (!stream(PAY.id)(c) || page !== undefined) return undefined;
      w.azure.intercept = undefined;
      page = Response.json(
        {
          values: [{ id: 3, fields: { "System.TeamProject": "Payments", "System.Title": "x" } }],
          continuationToken: "p-pay;3",
          isLastBatch: false,
        },
        { headers: { "retry-after": "90" } },
      );
      return page;
    };
    const err = await w.failure();
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfter.getTime()).toBe(NOW + 90_000);
    expect(w.ids()).toEqual(["1", "2", "3"]);
    await w.run();
    expect(w.ids()).toEqual(["1", "2", "3", "4"]);
  });
});
