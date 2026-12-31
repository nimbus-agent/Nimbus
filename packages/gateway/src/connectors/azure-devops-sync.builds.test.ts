import { afterEach, describe, expect, test } from "bun:test";
import { DAY, NOW } from "./azure-devops/testing/fake-azure-devops.ts";
import { RUNNING } from "./azure-devops/testing/fake-builds.ts";
import { closeWorlds, PAY, WEB, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

type World = ReturnType<typeof world>;
const HOUR = 60 * 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** What the index says of each build. */
function builds(w: World): Record<string, unknown> {
  const rows = w.db
    .query("SELECT external_id AS id, metadata FROM item WHERE type = 'ci_run' ORDER BY rowid")
    .all() as { id: string; metadata: string }[];
  return Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.metadata)["conclusion"]]));
}
const count = (w: World): number => Object.keys(builds(w)).length;
const asked = (w: World, key: string) =>
  w.azure.asked("build/builds").flatMap(({ query }) => query[key] ?? []);

describe("the builds of each project", () => {
  test("a first run reads seven days, the next from the last finish on, and writes nothing twice", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id);
    w.azure.ci.put(2, WEB.id, { result: "failed" });
    w.azure.ci.put(3, PAY.id, { finishTime: iso(NOW - 8 * DAY) });
    expect(await w.run()).toMatchObject({ itemsUpserted: 2, hasMore: false });
    expect(builds(w)).toEqual({ "p-pay/build-1": "success", "p-web/build-2": "failure" });
    expect(asked(w, "minTime")).toEqual([iso(NOW - 7 * DAY), iso(NOW - 7 * DAY)]);

    w.azure.calls.length = 0;
    w.now += 15 * 60_000;
    expect(await w.run()).toMatchObject({ itemsUpserted: 0 });
    expect(asked(w, "minTime")).toEqual([
      iso(NOW - HOUR - 10 * 60_000),
      iso(NOW - HOUR - 10 * 60_000),
    ]);
  });

  test("the run that finds a new project reads the others' too", async () => {
    const w = world([PAY, WEB], ["Payments"]);
    await w.run();
    w.config = { kind: "ok", config: { projects: null } };
    w.azure.ci.put(1, PAY.id);
    w.azure.ci.put(2, WEB.id);
    await w.run();
    expect(Object.keys(builds(w)).sort()).toEqual(["p-pay/build-1", "p-web/build-2"]);
  });

  test("a wider history that the owner asked for", async () => {
    const w = world([PAY]);
    w.azure.ci.put(3, PAY.id, { finishTime: iso(NOW - 40 * DAY) });
    await w.run({ historyFloorMs: NOW - 90 * DAY });
    expect(count(w)).toBe(1);
  });

  test("a thousand a run; the next run goes on at the same place", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 1100; i++) {
      w.azure.ci.put(i, PAY.id, { finishTime: iso(NOW - DAY + i * 1000) });
    }
    expect(await w.run()).toMatchObject({ itemsUpserted: 1000, hasMore: true });
    const tickets = w.azure.asked("workitemrevisions").length;
    expect(await w.run()).toMatchObject({ itemsUpserted: 100, hasMore: false });
    expect(w.azure.asked("workitemrevisions")).toHaveLength(tickets);
    expect(count(w)).toBe(1100);
  });

  test("many projects without a new build are one run", async () => {
    const w = world(Array.from({ length: 8 }, (_, i) => ({ id: `p-${i}`, name: `P${i}` })));
    w.azure.ci.put(1, "p-7");
    expect(await w.run()).toMatchObject({ itemsUpserted: 1, hasMore: false });
  });

  test("two that finished in the same moment, on both sides of a page's end", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 250; i++) {
      const second = i === 201 ? 200 : i;
      w.azure.ci.put(i, PAY.id, { finishTime: iso(NOW - DAY + second * 1000) });
    }
    await w.run();
    expect(count(w)).toBe(250);
  });

  test("this computer's clock an hour ahead: no build is skipped", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id);
    w.now = NOW + HOUR;
    await w.run();
    w.azure.ci.put(2, PAY.id, { finishTime: iso(NOW + 60_000) });
    w.now += 15 * 60_000;
    await w.run();
    expect(count(w)).toBe(2);
  });

  test("a project without builds is asked from the same moment again", async () => {
    const w = world([PAY]);
    await w.run();
    w.now += DAY;
    await w.run();
    w.now += DAY;
    await w.run();
    expect(asked(w, "minTime").slice(1)).toEqual(
      Array.from({ length: 2 }, () => iso(NOW - 7 * DAY - 10 * 60_000)),
    );
  });

  test("a cursor from before builds were read keeps its tickets and pull requests, and begins", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id);
    await w.run();
    const prefix = "nimbus-ado1:";
    const old = JSON.parse(
      Buffer.from((w.cursor ?? "").slice(prefix.length), "base64url").toString(),
    ) as { builds?: unknown; projects: { builds?: unknown }[] };
    delete old.builds;
    for (const project of old.projects) delete project.builds;
    w.cursor = prefix + Buffer.from(JSON.stringify(old)).toString("base64url");
    w.azure.ci.put(1, PAY.id);
    w.azure.calls.length = 0;
    expect(await w.run()).toMatchObject({ itemsUpserted: 1 });
    expect(w.azure.asked("workitemrevisions")[0]?.query).toHaveProperty("continuationToken");
    expect(asked(w, "minTime")).toEqual([iso(NOW - 7 * DAY)]);
  });

  test("a project that left the setting takes its builds with it", async () => {
    const w = world();
    w.azure.ci.put(1, PAY.id);
    w.azure.ci.put(2, WEB.id);
    await w.run();
    w.config = { kind: "ok", config: { projects: [PAY.name] } };
    expect(await w.run()).toMatchObject({ itemsDeleted: 1 });
    expect(builds(w)).toEqual({ "p-pay/build-1": "success" });
  });
});

describe("a build that has not finished", () => {
  test("is stored as running, and becomes what it ended as", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id, RUNNING);
    await w.run();
    expect(builds(w)).toEqual({ "p-pay/build-1": "running" });
    w.azure.ci.put(1, PAY.id, { status: "completed", result: "failed", finishTime: iso(NOW) });
    await w.run();
    expect(builds(w)).toEqual({ "p-pay/build-1": "failure" });
  });

  test("ended before the ten minutes that are read twice: it is asked for by its number", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id, RUNNING);
    w.azure.ci.put(2, PAY.id);
    await w.run();
    w.azure.ci.put(1, PAY.id, {
      status: "completed",
      result: "canceled",
      finishTime: iso(NOW - 3 * HOUR),
    });
    await w.run();
    expect(asked(w, "buildIds")).toEqual(["1"]);
    expect(builds(w)).toMatchObject({ "p-pay/build-1": "cancelled" });
    await w.run();
    expect(asked(w, "buildIds")).toEqual(["1"]);
  });

  test("that is gone is removed, also one that is only marked as deleted", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id, RUNNING);
    w.azure.ci.put(2, PAY.id, RUNNING);
    await w.run();
    w.azure.ci.remove(1);
    w.azure.ci.put(2, PAY.id, {
      status: "completed",
      finishTime: iso(NOW - 9 * DAY),
      deleted: true,
    });
    expect(await w.run()).toMatchObject({ itemsDeleted: 2 });
    expect(count(w)).toBe(0);
  });

  test("a lost cursor forgets none of them", async () => {
    const w = world([PAY]);
    w.azure.ci.put(1, PAY.id, RUNNING);
    await w.run();
    w.azure.ci.remove(1);
    w.cursor = null;
    await w.run();
    expect(count(w)).toBe(0);
  });

  test("more than a hundred: the result and the report say so, until there are fewer", async () => {
    const w = world([PAY]);
    for (let i = 1; i <= 101; i++) w.azure.ci.put(i, PAY.id, RUNNING);
    expect((await w.run()).truncated).toContain("only 100 running builds of a project are read");
    expect(w.report()?.builds.runningCapped).toBe(true);
    w.azure.ci.remove(101);
    expect((await w.run()).truncated).toBeUndefined();
    expect(w.report()?.builds.runningCapped).toBe(false);
  });

  test("three questions a round, a hundred numbers each; the rest is asked for in the next", async () => {
    const w = world([PAY]);
    for (let from = 1; from <= 351; from += 50) {
      for (let i = from; i < from + 50; i++)
        w.azure.ci.put(i, PAY.id, { ...RUNNING, queueTime: iso(NOW + i) });
      await w.run();
      for (let i = from; i < from + 50; i++) w.azure.ci.put(i, PAY.id, { status: "postponed" });
    }
    expect(count(w)).toBe(400);
    for (let i = 1; i <= 400; i++) w.azure.ci.remove(i);
    w.azure.calls.length = 0;
    expect(await w.run()).toMatchObject({ itemsDeleted: 300, hasMore: false });
    expect(asked(w, "buildIds").map((ids) => ids.split(",").length)).toEqual([100, 100, 100]);
    expect(await w.run()).toMatchObject({ itemsDeleted: 100 });
  });
});
