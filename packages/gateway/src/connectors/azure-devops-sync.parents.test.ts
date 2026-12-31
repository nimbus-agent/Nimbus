import { afterEach, describe, expect, test } from "bun:test";
import { DAY, NOW } from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, MINE, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

type World = ReturnType<typeof world>;

/** The parent each stored ticket has. */
function parents(w: World): Record<string, unknown> {
  const rows = w.db.query("SELECT external_id AS id, metadata FROM item").all() as {
    id: string;
    metadata: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.metadata)["parent_key"]]));
}

/** A run in which this project's tickets could not be read, whether or not something else was. */
async function stopped(w: World): Promise<void> {
  await w.run().catch(() => undefined);
  expect(w.report()?.failed).toEqual([PAY.name]);
}

describe("a ticket's parent, which the change stream does not name", () => {
  test("is asked for once a page, for the tickets that are stored from it", async () => {
    const w = world([PAY, WEB]);
    w.azure.put(1, PAY.id, { "System.WorkItemType": "Epic" });
    w.azure.put(2, PAY.id, { "System.Parent": 1 });
    w.azure.put(3, PAY.id, {}, { deleted: "field" });
    await w.run();
    expect(parents(w)).toEqual({ "1": undefined, "2": "1" });
    expect(w.azure.asked("workitemsbatch").map((c) => [c.path, c.body])).toEqual([
      [
        "p-pay/_apis/wit/workitemsbatch",
        { ids: [1, 2], fields: ["System.Parent"], errorPolicy: "omit" },
      ],
    ]);
  });

  test("follows a change, and goes when the ticket has none any more", async () => {
    const w = world([PAY]);
    w.azure.put(2, PAY.id, { "System.Parent": 1 });
    await w.run();
    w.azure.put(2, PAY.id, { "System.Parent": 5 });
    await w.run();
    expect(parents(w)).toEqual({ "2": "5" });
    w.azure.put(2, PAY.id);
    await w.run();
    expect(parents(w)).toEqual({ "2": undefined });
  });

  test("cannot be read: the page is read again, not stored without it", async () => {
    const w = world([PAY]);
    w.azure.put(2, PAY.id, { "System.Parent": 1 });
    w.azure.intercept = (c) =>
      c.body?.["fields"] === undefined ? undefined : Response.json({}, { status: 500 });
    await stopped(w);
    expect(w.ids()).toEqual([]);
    w.azure.intercept = undefined;
    await w.run();
    expect(parents(w)).toEqual({ "2": "1" });
  });

  test("refused with a 400: the place in the stream is kept all the same", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id);
    await w.run();
    w.azure.put(2, PAY.id, { "System.Parent": 1 });
    w.azure.intercept = (c) =>
      c.body?.["fields"] === undefined ? undefined : Response.json({}, { status: 400 });
    await stopped(w);
    w.azure.intercept = undefined;
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.asked("workitemrevisions")[0]?.query).toHaveProperty("continuationToken");
    expect(parents(w)["2"]).toBe("1");
  });

  test("an answer without a list is no answer", async () => {
    const w = world([PAY]);
    w.azure.put(2, PAY.id);
    w.azure.intercept = (c) => (c.body?.["fields"] === undefined ? undefined : Response.json({}));
    await stopped(w);
    expect(w.ids()).toEqual([]);
  });

  test("comes with an old ticket that is assigned to me", async () => {
    const w = world([PAY]);
    w.azure.put(2, PAY.id, { ...MINE, "System.Parent": 1 }, { at: NOW - 400 * DAY });
    await w.run();
    expect(parents(w)).toEqual({ "2": "1" });
  });

  test("comes with a ticket opened by its address", async () => {
    const w = world([PAY]);
    w.azure.put(2, PAY.id, { "System.Parent": 1 });
    await w.sync.fetchOne?.(w.ctx, "https://dev.azure.com/acme/Payments/_workitems/edit/2");
    expect(parents(w)).toEqual({ "2": "1" });
  });
});
