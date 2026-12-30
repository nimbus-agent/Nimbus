import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError, UnauthenticatedError } from "../sync/types.ts";
import { type AdoCall, DAY, NOW, signInPage } from "./azure-devops/testing/fake-azure-devops.ts";
import { RUNNING } from "./azure-devops/testing/fake-builds.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

type World = ReturnType<typeof world>;
const count = (w: World): number =>
  (w.db.query("SELECT count(*) AS n FROM item WHERE type = 'ci_run'").get() as { n: number }).n;
const isBuilds = (c: AdoCall): boolean => c.path.endsWith("build/builds");
const answers = (project: string, status: number) => (c: AdoCall) =>
  isBuilds(c) && c.path.startsWith(project) ? Response.json({}, { status }) : undefined;

describe("when builds cannot be read", () => {
  test("one project without the right: the others are read, and it is named", async () => {
    const w = world();
    w.azure.ci.put(2, WEB.id);
    w.azure.intercept = answers(PAY.id, 403);
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()?.builds).toMatchObject({
      refused: false,
      notAllowed: [PAY.name],
      failed: [],
      unread: [],
    });
  });

  test("one project fails: it is named, and read whole at the next run", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id);
    w.azure.intercept = answers(PAY.id, 500);
    await w.run();
    expect(w.report()?.builds.failed).toEqual([PAY.name]);
    w.azure.intercept = undefined;
    await w.run();
    expect(w.report()?.builds.failed).toEqual([]);
    expect(count(w)).toBe(1);
  });

  test("all of them fail: tickets stay, and the run has not failed", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.ci.status = 500;
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
    expect(w.report()?.builds.failed).toEqual([PAY.name, WEB.name]);
  });

  test.each([401, 403])(
    "a token without the right to builds (%d): only they are refused",
    async (status) => {
      const w = world();
      w.azure.put(1, PAY.id);
      w.azure.pull(5, PAY.id);
      w.azure.ci.status = status;
      expect(await w.run()).toMatchObject({ itemsUpserted: 2, hasMore: false });
      expect(w.report()?.builds.refused).toBe(true);
      expect(w.report()?.prs.refused).toBe(false);
      w.azure.ci.status = undefined;
      w.azure.ci.put(1, PAY.id);
      await w.run();
      expect(w.report()?.builds.refused).toBe(false);
      expect(count(w)).toBe(1);
    },
  );

  test("a dead token: sign in again", async () => {
    const w = world();
    await w.run();
    w.azure.intercept = signInPage;
    expect(await w.failure()).toBeInstanceOf(UnauthenticatedError);
  });

  test("tickets fail, code and builds are refused: nothing was read, so the run has failed", async () => {
    const w = world([PAY]);
    w.azure.codeStatus = 401;
    w.azure.ci.status = 401;
    w.azure.intercept = (c) =>
      c.path.endsWith("workitemrevisions") ? Response.json({}, { status: 500 }) : undefined;
    expect(await w.failure()).toBeInstanceOf(SyncRequestFailedError);
  });

  test("three projects in a row that fail end the question", async () => {
    const w = world(
      Array.from({ length: 6 }, (_, i) => ({ id: `p-${String(i)}`, name: `P${String(i)}` })),
    );
    w.azure.ci.status = 500;
    await w.run();
    expect(w.azure.calls.filter(isBuilds)).toHaveLength(3);
  });

  test("a mark that Azure DevOps does not follow ends as a failure, not in a circle", async () => {
    const w = world([PAY]);
    const page = { value: [{ id: 1, status: "completed", definition: { name: "x" } }] };
    w.azure.intercept = (c) =>
      isBuilds(c) ? Response.json(page, { headers: { "x-ms-continuationtoken": "t" } }) : undefined;
    await w.run();
    expect(w.report()?.builds.failed).toEqual([PAY.name]);
    expect(w.azure.calls.filter(isBuilds)).toHaveLength(2);
  });

  test("an answer without a list is no answer", async () => {
    const w = world([PAY]);
    w.azure.intercept = (c) => (isBuilds(c) ? Response.json({}) : undefined);
    await w.run();
    expect(w.report()?.builds.failed).toEqual([PAY.name]);
  });

  test("asked to wait after each answer: every run gets further, and no build is lost", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 450; i++) {
      w.azure.ci.put(i, PAY.id, { finishTime: new Date(NOW - DAY + i * 1000).toISOString() });
    }
    w.azure.ci.put(900, PAY.id, RUNNING);
    const real = w.azure.ci.answer.bind(w.azure.ci);
    w.azure.intercept = (c) => {
      if (!isBuilds(c)) return undefined;
      const res = real(PAY.id, c);
      res.headers.set("retry-after", "30");
      return res;
    };
    const stored: number[] = [];
    for (let i = 0; i < 4; i++) {
      await w.run().catch((err: unknown) => expect(err).toBeInstanceOf(RateLimitError));
      stored.push(count(w));
    }
    expect(stored).toEqual([200, 400, 450, 451]);
  });

  test("a sync by hand reads again from the last finish on", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id);
    await w.run();
    w.azure.calls.length = 0;
    await w.run({ forced: true });
    expect(w.azure.calls.filter(isBuilds)).toHaveLength(2);
  });
});
