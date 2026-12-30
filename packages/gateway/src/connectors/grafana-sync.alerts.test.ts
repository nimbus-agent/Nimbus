import { describe, expect, test } from "bun:test";
import { RateLimitError, SyncRequestFailedError } from "../sync/types.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import {
  ALERTS_PATH,
  GRAFANA,
  GRAFANA_TOKEN,
  type GrafanaFiring,
  GrafanaWorld,
} from "./testing/grafana-world.ts";
import { LABELS, t } from "./testing/prometheus-world.ts";

const PREFIX = "nimbus-grafana1:";
const cursorOf = (w: GrafanaWorld) => decodeNimbusJsonCursorObject(w.cursor, PREFIX);
const firing = (from: number, to = 100_000, over: Partial<GrafanaFiring> = {}): GrafanaFiring => ({
  labels: LABELS,
  from,
  to,
  ...over,
});
/** A world whose first read lies behind it. */
async function looking(): Promise<GrafanaWorld> {
  const w = new GrafanaWorld();
  await w.run(-2);
  return w;
}
async function failure(run: Promise<unknown>): Promise<Error> {
  return await run.then(
    () => new Error("it did not fail"),
    (e: unknown) => e as Error,
  );
}

describe("an alert that Grafana lists", () => {
  test("is stored with its exact beginning, beside the dashboards", async () => {
    const w = await looking();
    w.firing = [firing(-1, 100, { summary: "Too many errors" })];
    const result = await w.run(0);
    expect(result.itemsUpserted).toBe(2);
    expect(w.dashboards()).toBe(1);
    const [item, ...more] = w.alerts();
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      title: "HighErrorRate on checkout",
      preview: "Too many errors",
      modifiedAt: t(-1),
      meta: {
        status: "open",
        severity: "critical",
        alert_service: "checkout",
        environment: "production",
        opened_at_ms: t(-1),
        opened_exact: true,
        muted: "no",
        baseline: false,
        instances: 1,
      },
    });
  });

  test("stays one item while it fires and closes ten quiet minutes after its last sight", async () => {
    const w = await looking();
    w.firing = [firing(-1, 4)];
    for (const min of [0, 2, 4, 6, 12]) await w.run(min);
    expect(w.alerts().map((i) => i.meta["status"])).toEqual(["open"]);
    await w.run(14);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", closed_at_ms: t(4) });
  });

  test("goes on after a night without a look, and what ended meanwhile is closed", async () => {
    const w = await looking();
    const other = { ...LABELS, alertname: "SlowAnswers" };
    w.firing = [
      firing(-2),
      firing(-1, 60, { labels: other }),
      firing(300, 9000, { labels: other }),
    ];
    await w.run(0);
    await w.run(600);
    expect(w.alerts().map((i) => [i.title, i.meta["status"], i.meta["opened_at_ms"]])).toEqual([
      ["HighErrorRate on checkout", "open", t(-2)],
      ["SlowAnswers on checkout", "closed", t(-1)],
      ["SlowAnswers on checkout", "open", t(300)],
    ]);
  });

  test("keeps its first beginning when the instance that began first ends", async () => {
    const w = await looking();
    const pod = (name: string) => ({ labels: { ...LABELS, pod: name } });
    w.firing = [firing(-1, 3, pod("a")), firing(1, 100, pod("b"))];
    for (const min of [2, 4, 20]) await w.run(min);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({
      status: "open",
      opened_at_ms: t(-1),
      instances: 1,
    });
  });

  test("is muted while Grafana holds it back", async () => {
    const w = await looking();
    w.firing = [firing(-1, 100, { silenced: true })];
    await w.run(0);
    expect(w.alerts()[0]?.meta["muted"]).toBe("yes");
    w.firing = [firing(-1, 1)];
    await w.run(1);
    expect(w.alerts()[0]?.meta["muted"]).toBe("no");
    await w.run(20);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", muted: "no" });
  });

  test("stays marked as muted when it ends", async () => {
    const w = await looking();
    w.firing = [firing(-1, 0, { silenced: true })];
    await w.run(0);
    await w.run(12);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", muted: "yes" });
  });
});

describe("the first read", () => {
  const two = (): GrafanaFiring[] => [
    firing(-25 * 60, 100, { labels: { ...LABELS, alertname: "Old" } }),
    firing(-23 * 60, 100, { labels: { ...LABELS, alertname: "Young" } }),
  ];

  test.each([null, encodeNimbusJsonCursor(PREFIX, { pass: 1 })])(
    "leaves out what is older than a day (cursor %p)",
    async (cursor) => {
      const w = new GrafanaWorld();
      w.cursor = cursor;
      w.firing = two();
      await w.run(0);
      expect(w.alerts().map((i) => [i.meta["alert_name"], i.meta["baseline"]])).toEqual([
        ["Old", true],
        ["Young", false],
      ]);
      expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1 });
    },
  );

  test("later reads leave out nothing", async () => {
    const w = await looking();
    w.firing = two();
    await w.run(0);
    expect(w.alerts().map((i) => i.meta["baseline"])).toEqual([false, false]);
  });

  test("one it left out, back after 45 quiet minutes with the same beginning, is the same", async () => {
    const w = new GrafanaWorld();
    const old = firing(-3000, 0, { summary: "Too many errors" });
    w.firing = [old];
    await w.run(0);
    await w.run(15);
    expect(w.alerts()[0]?.meta["status"]).toBe("closed");
    w.firing = [{ ...old, to: 100 }];
    await w.run(45);
    expect(w.alerts()).toHaveLength(1);
    expect(w.alerts()[0]?.meta).toMatchObject({
      status: "open",
      baseline: true,
      opened_at_ms: t(-3000),
      reopened_at_ms: t(45),
    });
  });

  test("a flood after the first read does not bring its rule back", async () => {
    const w = await looking();
    w.firing = Array.from({ length: 501 }, (_, i) =>
      firing(-1, 0, { labels: { ...LABELS, alertname: `A${String(i)}` } }),
    );
    expect((await w.run(0)).truncated).toBe("alert cap");
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1 });
  });

  test("more than 500 are taken in over several runs, still by the rule of the first", async () => {
    const w = new GrafanaWorld();
    w.firing = Array.from({ length: 501 }, (_, i) =>
      firing(-3000, 100, { labels: { ...LABELS, alertname: `A${String(i)}` } }),
    );
    expect((await w.run(0)).truncated).toBe("alert cap");
    expect(w.alerts()).toHaveLength(500);
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1, leftSome: true });
    expect((await w.run(2)).truncated).toBeUndefined();
    expect(w.alerts()).toHaveLength(501);
    expect(w.alerts().every((i) => i.meta["baseline"] === true)).toBe(true);
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1 });
  });
});

test("a server that does not say what time it is: this computer's clock counts", async () => {
  const w = await looking();
  const startedAt = Date.now();
  const since = startedAt - 60_000;
  w.override = (u) =>
    u.pathname === ALERTS_PATH
      ? Response.json([
          { labels: LABELS, startsAt: new Date(since).toISOString(), status: { state: "active" } },
        ])
      : undefined;
  await w.run(0);
  const meta = w.alerts()[0]?.meta;
  expect(meta).toMatchObject({ status: "open", opened_at_ms: since });
  expect(Number(meta?.["last_seen_ms"])).toBeGreaterThanOrEqual(startedAt);
});

describe("a read that fails", () => {
  const only = (path: string, response: () => Response) => (u: URL) =>
    u.pathname === path ? response() : undefined;
  const status = (code: number) => () => new Response(GRAFANA_TOKEN, { status: code });

  test.each([
    ["HTTP 403", status(403), "grafana alerts: HTTP 403, the token may not read alerts"],
    ["HTTP 500", status(500), "grafana alerts: HTTP 500"],
    ["a page", () => new Response("<html>"), "grafana alerts: the answer was not JSON"],
    [
      "another shape",
      () => Response.json({}),
      "grafana alerts: the answer had an unexpected shape",
    ],
  ])("%s for the alerts: the dashboards stay, no alert changes", async (_what, answer, text) => {
    const w = await looking();
    w.firing = [firing(-1, 0)];
    await w.run(0);
    const before = w.alerts();
    w.db.run("DELETE FROM item WHERE type = 'dashboard'");
    w.override = only(ALERTS_PATH, answer);
    const err = await failure(w.run(30));
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    expect(err.message).toBe(text);
    expect(w.dashboards()).toBe(1);
    expect(w.alerts()).toEqual(before);
  });

  test("alerting switched off closes what was open, but not after one wrong answer", async () => {
    const w = await looking();
    w.firing = [firing(-1)];
    await w.run(0);
    w.override = only(ALERTS_PATH, () => {
      const headers = { date: new Date(w.now).toUTCString() };
      return new Response("", { status: 404, headers });
    });
    await w.run(2);
    expect(w.alerts()[0]?.meta["status"]).toBe("open");
    await w.run(12);
    expect(w.alerts()[0]?.meta).toMatchObject({ status: "closed", closed_at_ms: t(0) });
    w.override = () => undefined;
    await w.run(14);
    expect(w.alerts().map((a) => a.meta["status"])).toEqual(["open"]);
  });

  test("a Grafana without alerting is read as before, with a line in the log", async () => {
    const w = await looking();
    w.override = only(ALERTS_PATH, status(404));
    expect((await w.run(0)).itemsUpserted).toBe(1);
    expect(w.warned).toHaveLength(1);
    expect(JSON.stringify(w.warned)).not.toContain(GRAFANA_TOKEN);
    expect(cursorOf(w)).toEqual({ pass: 1, alerts: 1 });
    const fresh = new GrafanaWorld();
    fresh.override = w.override;
    await fresh.run(0);
    expect(cursorOf(fresh)).toEqual({ pass: 1 });
  });

  test("the dashboards fail: the alerts are stored, and the run says so", async () => {
    const w = await looking();
    w.firing = [firing(-1)];
    w.override = only("/api/search", status(500));
    expect((await failure(w.run(0))).message).toBe("grafana dashboards: HTTP 500");
    expect(w.alerts()).toHaveLength(1);
  });

  test("the first read of the alerts is over even when the dashboards failed", async () => {
    const w = new GrafanaWorld();
    w.override = only("/api/search", status(500));
    const err = (await failure(w.run(0))) as SyncRequestFailedError;
    expect(decodeNimbusJsonCursorObject(err.resumeCursor ?? null, PREFIX)).toEqual({
      pass: 1,
      alerts: 1,
    });
  });

  test.each([
    ["everything", () => true, "grafana dashboards: HTTP 401, sign in again"],
    [
      "the alerts",
      (u: URL) => u.pathname === ALERTS_PATH,
      "grafana alerts: HTTP 401, sign in again",
    ],
  ])("a 401 for %s fails this run only: the next one asks again", async (_what, refused, text) => {
    const w = new GrafanaWorld();
    w.override = (u) => (refused(u) ? status(401)() : undefined);
    const err = await failure(w.run(0));
    expect(err).toBeInstanceOf(SyncRequestFailedError);
    expect(err.message).toBe(text);
  });

  test("asked too often counts more than a failed read of the dashboards", async () => {
    const w = new GrafanaWorld();
    w.override = (u) => status(u.pathname === ALERTS_PATH ? 429 : 500)();
    expect(await failure(w.run(0))).toBeInstanceOf(RateLimitError);
  });

  test("the token goes to Grafana only, never after a redirect", async () => {
    const w = new GrafanaWorld();
    w.override = () =>
      new Response("", { status: 302, headers: { location: "https://other.example/" } });
    expect((await failure(w.run(0))).message).toContain("redirect");
    expect(w.asked.map((u) => u.origin)).toEqual([GRAFANA, GRAFANA]);
  });
});

test("each request waits for its turn and carries the token", async () => {
  const w = await looking();
  expect(w.limited).toEqual(["grafana", "grafana"]);
  expect(w.secrets).toEqual([`Bearer ${GRAFANA_TOKEN}`, `Bearer ${GRAFANA_TOKEN}`]);
});
