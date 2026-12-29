import { describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError } from "../sync/types.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  API_KEY,
  APP_KEY,
  DATADOG,
  type DatadogMonitorFixture,
  DatadogWorld,
  MONITORS_PATH,
} from "./testing/datadog-world.ts";
import { t } from "./testing/prometheus-world.ts";

const PREFIX = "nimbus-dd1:";
const G = "service:checkout,env:prod";
const cursorOf = (w: DatadogWorld) => decodeNimbusJsonCursorObject(w.cursor, PREFIX);
const down = (
  from: number | null,
  over: Partial<DatadogMonitorFixture> = {},
): DatadogMonitorFixture => ({
  id: 7,
  name: "Checkout errors",
  priority: 1,
  alerting: { [G]: from },
  ...over,
});
const quiet = (count: number, firstId = 1000): DatadogMonitorFixture[] =>
  Array.from({ length: count }, (_, i) => ({ id: firstId + i, name: `m${String(i)}` }));
/** A world whose first read lies behind it. */
async function looking(): Promise<DatadogWorld> {
  const w = new DatadogWorld();
  await w.run(-2);
  return w;
}
async function failure(run: Promise<unknown>): Promise<Error> {
  return await run.then(
    () => new Error("it did not fail"),
    (e: unknown) => e as Error,
  );
}
const pageOf = (u: URL) => (u.pathname === MONITORS_PATH ? u.searchParams.get("page") : null);

describe("a monitor that alerts", () => {
  test("is stored beside its monitor item, with its beginning", async () => {
    const w = await looking();
    w.monitors = [down(-1), ...quiet(2)];
    const result = await w.run(0);
    expect(result.itemsUpserted).toBe(4);
    expect(w.monitorItems()).toBe(3);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({
      status: "open",
      severity: "P1",
      alert_name: "Checkout errors",
      alert_service: "checkout",
      environment: "prod",
      opened_at_ms: t(-1),
      opened_exact: true,
      muted: "no",
      baseline: false,
    });
  });

  test("stays one item while it alerts and closes ten quiet minutes after its last sight", async () => {
    const w = await looking();
    w.monitors = [down(-1)];
    for (const minute of [0, 2, 4]) await w.run(minute);
    w.monitors = [down(null, { alerting: undefined })];
    await w.run(6);
    expect(w.alerts()[0]?.meta["status"]).toBe("open");
    await w.run(14);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", closed_at_ms: t(4) });
  });

  test("is muted while a downtime names its group, also after it ended", async () => {
    const w = await looking();
    w.monitors = [down(-1, { muted: [G] })];
    await w.run(0);
    expect(w.alerts()[0]?.meta["muted"]).toBe("yes");
    w.monitors = [down(-1)];
    await w.run(2);
    expect(w.alerts()[0]?.meta["muted"]).toBe("no");
  });
});

test("asks about the downtimes of 20 monitors in one run", async () => {
  const w = await looking();
  w.monitors = Array.from({ length: 25 }, (_, i) => down(-1, { id: i + 1, name: `A${String(i)}` }));
  await w.run(0);
  expect(w.asked.filter((u) => pageOf(u) === null)).toHaveLength(20);
});

test("a muted alert stays muted while the downtimes cannot be read", async () => {
  const w = await looking();
  w.monitors = [down(-1, { muted: [G] })];
  await w.run(0);
  w.override = (u) => (pageOf(u) === null ? new Response("", { status: 500 }) : undefined);
  await w.run(2);
  expect(w.alerts()[0]?.meta).toMatchObject({ muted: "yes", last_seen_ms: t(2) });
});

describe("the first read", () => {
  const all = [
    down(-10),
    down(-3000, { id: 8, name: "Old" }),
    down(null, { id: 9, name: "Unknown" }),
  ];
  const baselines = (w: DatadogWorld) =>
    Object.fromEntries(w.alerts().map((a) => [String(a.meta["alert_name"]), a.meta["baseline"]]));

  test("leaves out what is older than a day or has no beginning; the cursor of before is no read", async () => {
    const w = new DatadogWorld();
    w.cursor = encodeNimbusJsonCursor(PREFIX, { pass: 1 });
    w.monitors = all;
    await w.run(0);
    expect(baselines(w)).toEqual({ "Checkout errors": false, Old: true, Unknown: true });
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1 });
  });

  test("later reads leave out nothing", async () => {
    const w = await looking();
    w.monitors = all;
    await w.run(0);
    expect(baselines(w)).toEqual({ "Checkout errors": false, Old: false, Unknown: false });
  });

  test("more than 500 are taken in over several runs", async () => {
    const w = new DatadogWorld();
    w.monitors = Array.from({ length: 501 }, (_, i) =>
      down(-3000, { id: i + 1, name: `A${String(i)}` }),
    );
    expect((await w.run(0)).truncated).toBe("alert cap");
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1, leftSome: true });
    expect((await w.run(2)).truncated).toBeUndefined();
    expect(w.alerts()).toHaveLength(501);
    expect(w.alerts().every((a) => a.meta["baseline"] === true)).toBe(true);
  });
});

describe("pages", () => {
  test("goes on after a full page, also when one entry cannot be read, and keeps a monitor once", async () => {
    const w = await looking();
    w.monitors = [...quiet(999), down(-1)];
    const last = [down(-1), ...quiet(3, 5000)];
    w.override = (u) => {
      if (pageOf(u) === "0") return undefined;
      return pageOf(u) === "1"
        ? Response.json([
            ...last.map((m) => ({ id: m.id, name: m.name, overall_state: "OK" })),
            { name: "no id" },
          ])
        : undefined;
    };
    await w.run(0);
    expect(w.asked.map(pageOf).filter((p) => p !== null)).toEqual(["0", "0", "1"]);
    expect(w.monitorItems()).toBe(1003);
    expect(w.alerts()[0]?.meta["instances"]).toBe(1);

    const unreadable = await looking();
    unreadable.override = (u) =>
      pageOf(u) === "0" ? Response.json([5, ...quiet(999)]) : Response.json(quiet(1, 5000));
    await unreadable.run(0);
    expect(unreadable.monitorItems()).toBe(1000);
  });

  test("a page that fails writes nothing and closes nothing", async () => {
    const w = await looking();
    w.monitors = [...quiet(1000), down(-1)];
    await w.run(0);
    const before = w.alerts();
    w.db.run("DELETE FROM item WHERE type = 'monitor'");
    w.override = (u) => (pageOf(u) === "1" ? new Response("", { status: 500 }) : undefined);
    expect((await failure(w.run(30))).message).toBe("datadog monitors: HTTP 500");
    expect(w.monitorItems()).toBe(0);
    expect(w.alerts()).toEqual(before);
  });

  test("does not go on for ever", async () => {
    const w = await looking();
    const full = JSON.stringify(quiet(1000));
    w.override = (u) => (pageOf(u) === null ? undefined : new Response(full));
    expect((await failure(w.run(0))).message).toBe("datadog monitors: the answer was too large");
    expect(w.asked).toHaveLength(51);
    expect(w.monitorItems()).toBe(0);
  });
});

describe("a read that fails", () => {
  test.each([
    ["HTTP 401", () => new Response(API_KEY, { status: 401 }), "HTTP 401, sign in again"],
    ["HTTP 403", () => new Response(API_KEY, { status: 403 }), "HTTP 403"],
    ["a page", () => new Response("<html>"), "the answer was not JSON"],
    ["another shape", () => Response.json({}), "the answer had an unexpected shape"],
  ])("%s: no alert changes, and the next run asks again", async (_what, answer, text) => {
    const w = await looking();
    w.monitors = [down(-1)];
    await w.run(0);
    const before = w.alerts();
    w.override = answer;
    const err = await failure(w.run(30));
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    expect(err.message).toBe(`datadog monitors: ${text}`);
    expect(w.alerts()).toEqual(before);
  });

  test("asked too often", async () => {
    const w = await looking();
    w.override = () => new Response("", { status: 429 });
    expect(await failure(w.run(0))).toBeInstanceOf(RateLimitError);
  });

  test.each([403, 429])(
    "the downtimes answer HTTP %d: the alert is stored, with one line in the log",
    async (status) => {
      const w = await looking();
      w.monitors = [down(-1), down(-1, { id: 8, name: "Other" })];
      w.override = (u) => (pageOf(u) === null ? new Response(APP_KEY, { status }) : undefined);
      await w.run(0);
      expect(w.alerts().map((a) => a.meta["muted"])).toEqual(["unknown", "unknown"]);
      expect(w.warned).toHaveLength(1);
      expect(JSON.stringify(w.warned)).not.toContain(APP_KEY);
    },
  );

  test("the keys go to Datadog only, never after a redirect", async () => {
    const w = new DatadogWorld();
    w.override = () =>
      new Response("", { status: 302, headers: { location: "https://other.example/" } });
    expect((await failure(w.run(0))).message).toContain("redirect");
    expect(w.asked.map((u) => u.origin)).toEqual([DATADOG]);
  });
});

test("each request waits for its turn and carries both keys", async () => {
  const w = new DatadogWorld();
  w.monitors = [down(-1)];
  await w.run(0);
  expect(w.asked.map((u) => u.pathname + u.search)).toEqual([
    "/api/v1/monitor?group_states=alert&page=0&page_size=1000",
    "/api/v2/monitor/7/downtime_matches?page%5Blimit%5D=100",
  ]);
  expect(w.limited).toEqual(["datadog", "datadog"]);
  expect(w.secrets).toEqual([`${API_KEY} ${APP_KEY}`, `${API_KEY} ${APP_KEY}`]);
});
