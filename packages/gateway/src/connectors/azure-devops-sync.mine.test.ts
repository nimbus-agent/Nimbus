import { afterEach, describe, expect, test } from "bun:test";
import { RateLimitError } from "../sync/types.ts";
import {
  type AdoCall,
  adoContext,
  DAY,
  FakeAzureDevops,
  NOW,
  VAULT,
} from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, MINE, PAY, WEB, world } from "./azure-devops/testing/world.ts";
import { createAzureDevopsSyncable } from "./azure-devops-sync.ts";

afterEach(closeWorlds);

describe("what is assigned to me", () => {
  test("an old open ticket of mine comes too, a closed one does not", async () => {
    const w = world();
    w.azure.put(1, PAY.id, MINE, { at: NOW - 400 * DAY });
    w.azure.put(2, WEB.id, { ...MINE, "System.State": "Closed" }, { at: NOW - 400 * DAY });
    w.azure.put(3, WEB.id, { ...MINE, "System.State": "Won't fix" }, { at: NOW - 400 * DAY });
    w.azure.put(4, WEB.id, {}, { at: NOW - 400 * DAY });
    await w.run();
    expect(w.ids()).toEqual(["1"]);
    expect(w.myWork()).toEqual(["1"]);
    const [query] = w.azure.asked("wiql");
    expect(query).toMatchObject({ method: "POST", query: { $top: "200" } });
    expect(query?.body?.["query"]).toContain("NOT IN ('Won''t fix', 'Closed')");
  });

  test("asked once a day and on a sync by hand; between them the index says it", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id, MINE);
    await w.run();
    w.azure.put(2, PAY.id, MINE);
    w.azure.put(1, PAY.id, { ...MINE, "System.State": "Closed" });
    w.now += 60_000;
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(1);
    expect(w.myWork()).toEqual(["2"]);
    await w.run({ forced: true });
    expect(w.azure.asked("wiql")).toHaveLength(2);
    w.now += DAY + 1;
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(3);
  });

  test("a query that fails keeps the old answer and fails no run", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id, MINE, { at: NOW - 400 * DAY });
    await w.run();
    w.azure.intercept = (c) =>
      c.path.endsWith("wiql") ? Response.json({}, { status: 400 }) : undefined;
    expect(await w.run({ forced: true })).toMatchObject({ hasMore: false });
    expect(w.myWork()).toEqual(["1"]);
  });

  const fails =
    (...endings: string[]) =>
    (c: AdoCall): Response | undefined =>
      endings.some((e) => c.path.endsWith(e)) ? Response.json({}, { status: 500 }) : undefined;

  test("a project whose changes could not be read is asked all the same", async () => {
    const w = world();
    w.azure.put(1, PAY.id, MINE, { at: NOW - 400 * DAY });
    w.azure.put(2, WEB.id, MINE, { at: NOW - 400 * DAY });
    await w.run();
    w.now += DAY + 1;
    w.azure.intercept = fails("p-web/_apis/wit/reporting/workitemrevisions");
    await w.run();
    expect(w.report()?.failed).toEqual(["Web"]);
    expect(w.myWork()).toEqual(["1", "2"]);
  });

  test("a project that cannot be asked keeps its old tickets, and does not hold up the others", async () => {
    const w = world();
    w.azure.put(1, PAY.id, MINE, { at: NOW - 400 * DAY });
    await w.run();
    w.azure.put(2, WEB.id, MINE, { at: NOW - 400 * DAY });
    w.now += DAY + 1;
    w.azure.intercept = fails("p-pay/_apis/wit/wiql");
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(2);
    expect(w.myWork()).toEqual(["1", "2"]);
    w.azure.intercept = undefined;
    w.azure.calls.length = 0;
    w.now += 59 * 60_000;
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(0);
    w.now += 60_000;
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(2);
  });

  test("three projects in a row that cannot be asked end the question", async () => {
    const w = world(["a", "b", "c", "d", "e"].map((id) => ({ id: `p-${id}`, name: id })));
    w.azure.intercept = fails("/wiql");
    await w.run();
    expect(w.azure.asked("wiql")).toHaveLength(3);
  });

  test("a project the token may not read is not asked", async () => {
    const w = world();
    w.azure.intercept = (c) =>
      c.path === "p-web/_apis/wit/reporting/workitemrevisions"
        ? Response.json({}, { status: 403 })
        : undefined;
    await w.run();
    expect(w.azure.asked("wiql").map((c) => c.path)).toEqual(["p-pay/_apis/wit/wiql"]);
  });

  test("asked to wait between two projects: the first one is not asked again", async () => {
    const w = world();
    w.azure.put(1, PAY.id, MINE, { at: NOW - 400 * DAY });
    w.azure.put(2, WEB.id, MINE, { at: NOW - 400 * DAY });
    w.azure.intercept = (c) =>
      c.path === "p-pay/_apis/wit/workitemsbatch"
        ? Response.json(
            { value: [{ id: 1, fields: { "System.TeamProject": "Payments", ...MINE } }] },
            { headers: { "x-ratelimit-delay": "2.5" } },
          )
        : undefined;
    expect(await w.failure()).toBeInstanceOf(RateLimitError);
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.asked("wiql").map((c) => c.path)).toEqual(["p-web/_apis/wit/wiql"]);
    expect(w.myWork()).toEqual(["1", "2"]);
  });

  test("two hundred of them: the report and the result say that there may be more", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 201; i++) w.azure.put(i, PAY.id, MINE, { at: NOW - 400 * DAY });
    const result = await w.run();
    expect(result.truncated).toBe("more than 200 tickets are assigned to you in one project");
    expect(w.report()?.mineCapped).toBe(true);
    expect(w.ids()).toHaveLength(200);
  });
});

describe("the sign-in", () => {
  test.each(["azure_devops.org", "azure_devops.token", "azure_devops.user_id"])(
    "without %s nothing is asked",
    async (missing) => {
      const azure = new FakeAzureDevops([PAY]);
      const { ctx, db } = adoContext(
        Object.fromEntries(Object.entries(VAULT).filter(([key]) => key !== missing)),
      );
      const sync = createAzureDevopsSyncable({
        config: () => ({ kind: "ok", config: { projects: null } }),
        fetch: azure.fetch,
        now: () => NOW,
      });
      expect(await sync.sync(ctx, null)).toMatchObject({ itemsUpserted: 0, cursor: null });
      expect(azure.calls).toEqual([]);
      db.close();
    },
  );

  test("another person's or organization's place is not used, nor one that cannot be read", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id);
    await w.run();
    const other = adoContext({ ...VAULT, "azure_devops.user_id": "someone-else" }, w.db);
    w.azure.calls.length = 0;
    await w.sync.sync(other.ctx, w.cursor);
    expect(w.azure.asked("workitemrevisions")[0]?.query).toHaveProperty("startDateTime");
    w.azure.calls.length = 0;
    await w.sync.sync(w.ctx, "damaged");
    expect(w.azure.asked("workitemrevisions")[0]?.query).toHaveProperty("startDateTime");
  });

  test("removed while it runs: nothing more is written", async () => {
    const w = world();
    w.azure.put(1, PAY.id);
    w.azure.put(2, WEB.id);
    let removal: Promise<void> | undefined;
    w.azure.intercept = (c) => {
      if (c.path.startsWith(`${WEB.id}/_apis/wit/rep`)) removal = w.sync.abortForRemoval?.();
      return undefined;
    };
    await w.run();
    await removal;
    expect(w.ids()).toEqual(["1"]);
  });
});
