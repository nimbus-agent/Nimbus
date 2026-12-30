import { describe, expect, test } from "bun:test";
import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { createStubVault } from "./connector-sync-test-helpers.ts";
import { BASE, type Firing, LABELS, T0, t, World } from "./testing/prometheus-world.ts";

const minutesOf = (u: URL, key: string): number =>
  (Number(u.searchParams.get(key)) * 1000 - T0) / 60_000;

describe("what is asked", () => {
  test("the first run asks about 24 hours, in four windows that share no minute", async () => {
    const w = new World();
    await w.run(0.5);
    const windows = w.prom.ranges().map((u) => [minutesOf(u, "start"), minutesOf(u, "end")]);
    expect(windows).toEqual([
      [-1439, -1080],
      [-1079, -720],
      [-719, -360],
      [-359, 0],
    ]);
    expect(w.prom.ranges()[0]?.searchParams.get("step")).toBe("60");
    expect(w.limited).toEqual(w.prom.asked.map(() => "prometheus"));
    expect(w.prom.ranges()[0]?.searchParams.get("query")).toContain("max_over_time");
  });

  test("later runs go on two minutes before the last one, and never back further than a day", async () => {
    const w = new World();
    await w.run(0.5);
    w.prom.asked.length = 0;
    await w.run(2.5);
    expect(w.prom.ranges().map((u) => [minutesOf(u, "start"), minutesOf(u, "end")])).toEqual([
      [-2, 2],
    ]);
    w.prom.asked.length = 0;
    await w.run(3 * 1440);
    expect(minutesOf(w.prom.ranges()[0] as URL, "start")).toBe(2 * 1440 + 1);
  });

  test("a server clock that was set back still gives a valid range", async () => {
    const w = new World();
    await w.run(0);
    w.prom.asked.length = 0;
    await w.run(-180);
    expect(w.prom.ranges().map((u) => [minutesOf(u, "start"), minutesOf(u, "end")])).toEqual([
      [-182, -180],
    ]);
  });

  test("without a stored address nothing is asked", async () => {
    const w = new World(createStubVault({ "prometheus.token": "tok" }));
    const result = await w.run(0);
    expect(w.prom.asked).toEqual([]);
    expect([result.itemsUpserted, result.cursor]).toEqual([0, null]);
  });

  test("plain http with a secret is refused before any request", async () => {
    for (const secret of ["token", "username", "password"]) {
      const w = new World(
        createStubVault({
          "prometheus.base_url": "http://10.0.0.5:9090",
          [`prometheus.${secret}`]: "x",
        }),
      );
      await expect(w.run(0)).rejects.toThrow("the stored address cannot be used");
      expect(w.prom.asked).toEqual([]);
    }
  });

  test("an unusable Alertmanager address is refused before any request too", async () => {
    const w = new World(
      createStubVault({
        "prometheus.base_url": BASE,
        "prometheus.alertmanager_url": "http://10.0.0.5:9093",
        "prometheus.alertmanager_token": "x",
      }),
    );
    await expect(w.run(0)).rejects.toThrow("the stored address cannot be used");
    expect(w.prom.asked).toEqual([]);
  });

  test("plain http without a secret works, and a secret goes along over https", async () => {
    const plain = new World(createStubVault({ "prometheus.base_url": "http://10.0.0.5:9090/" }));
    await plain.run(0);
    expect(plain.prom.asked[0]?.origin).toBe("http://10.0.0.5:9090");
    expect(new Set(plain.prom.secrets)).toEqual(new Set([null]));
    const secret = new World(
      createStubVault({ "prometheus.base_url": BASE, "prometheus.token": "tok" }),
    );
    await secret.run(0);
    expect(new Set(secret.prom.secrets)).toEqual(new Set(["Bearer tok"]));
  });

  test("an address that changes while the secrets are read is not asked", async () => {
    const values: Record<string, string> = {
      "prometheus.base_url": BASE,
      "prometheus.token": "old",
    };
    const inner = createStubVault(values);
    const vault: NimbusVault = {
      ...inner,
      get: (key) => {
        const value = Promise.resolve(values[key] ?? null);
        if (key === "prometheus.token") values["prometheus.base_url"] = "https://new.example";
        return value;
      },
    };
    const w = new World(vault);
    await expect(w.run(0)).rejects.toThrow("the address was changed");
    expect(w.prom.asked).toEqual([]);
  });
});

describe("what is stored", () => {
  test("one item per alert, with its times and its number of instances", async () => {
    const w = new World();
    w.prom.firing = [{ labels: LABELS, from: -5, to: 60, count: 40, summary: "Too many errors" }];
    const result = await w.run(0);
    const { externalId, meta, ...item } = w.only();
    expect(item).toEqual({
      title: "HighErrorRate on checkout",
      preview: "Too many errors",
      modifiedAt: t(-5),
    });
    expect(externalId).toBe(`${String(meta["key_hash"])}:${t(-5)}`);
    expect(meta).toEqual({
      status: "open",
      severity: "critical",
      alert_name: "HighErrorRate",
      alert_service: "checkout",
      environment: "production",
      opened_at_ms: t(-5),
      opened_exact: true,
      last_seen_ms: t(0),
      instances: 40,
      muted: "unknown",
      key_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
      baseline: false,
      meta_v: 1,
    });
    expect(result.itemsUpserted).toBe(1);
    expect(result.truncated).toBeUndefined();
    expect(JSON.parse(w.cursor ?? "")).toEqual({ v: 1, untilMs: t(0) });
  });

  test("an alert without a service has only its name as title", async () => {
    const w = new World();
    w.prom.firing = [{ labels: { alertname: "DiskFull" }, from: -5, to: 60 }];
    await w.run(0);
    expect(w.only().title).toBe("DiskFull");
  });

  test("looking again moves only when it was last seen", async () => {
    const w = new World();
    w.prom.firing = [{ labels: LABELS, from: -5, to: 60 }];
    await w.run(0);
    await w.run(2);
    expect(w.only().modifiedAt).toBe(t(-5));
    expect(w.only().meta["last_seen_ms"]).toBe(t(2));
  });

  test("ten quiet minutes close it, and what was known of it stays", async () => {
    const w = new World();
    w.prom.firing = [{ labels: LABELS, from: -2000, to: 3, summary: "Too many errors" }];
    await w.run(0);
    expect(w.only().meta).toMatchObject({ baseline: true, opened_exact: false });
    await w.run(4);
    await w.run(12);
    expect(w.only().meta["status"]).toBe("open");
    await w.run(14);
    expect(w.only()).toMatchObject({
      preview: "Too many errors",
      modifiedAt: t(3),
      meta: { status: "closed", closed_at_ms: t(3), baseline: true, opened_exact: false },
    });
  });

  test("firing again soon is the same item, dated by its beginning", async () => {
    const w = new World();
    w.prom.firing = [
      { labels: LABELS, from: -5, to: 0 },
      { labels: LABELS, from: 20, to: 60 },
    ];
    for (const at of [0, 10, 20]) await w.run(at);
    expect(w.only()).toMatchObject({
      modifiedAt: t(-5),
      meta: { status: "open", reopened_at_ms: t(20) },
    });
    expect(w.only().meta).not.toHaveProperty("closed_at_ms");
  });

  test("one that was left out at the first read, stopped and fires again soon is a new alert", async () => {
    const w = new World();
    w.prom.firing = [
      { labels: LABELS, from: -2000, to: 3 },
      { labels: LABELS, from: 20, to: 60 },
    ];
    for (const at of [0, 14, 20, 22]) await w.run(at);
    const facts = w
      .items()
      .map((i) => [i.meta["opened_at_ms"], i.meta["status"], i.meta["baseline"]]);
    expect(facts).toHaveLength(2);
    expect(facts).toContainEqual([t(20), "open", false]);
  });

  test("a lost cursor makes no second item", async () => {
    const w = new World();
    w.prom.firing = [{ labels: LABELS, from: -5, to: 60 }];
    await w.run(0);
    const before = w.only();
    w.cursor = null;
    await w.run(2);
    expect(w.only().externalId).toBe(before.externalId);
    w.cursor = "{broken";
    await w.run(1000);
    expect(w.items().map((i) => i.externalId)).toContain(before.externalId);
  });

  test("only an alert older than the first look, or over at it, is a baseline", async () => {
    const w = new World();
    const named = (alertname: string, from: number, to: number): Firing => ({
      labels: { ...LABELS, alertname },
      from,
      to,
    });
    w.prom.firing = [named("old", -2000, 60), named("over", -300, -200), named("new", -5, 60)];
    await w.run(0);
    w.prom.firing.push(named("later", 1, 1));
    await w.run(30);
    const baseline = Object.fromEntries(
      w.items().map((i) => [i.meta["alert_name"], i.meta["baseline"]]),
    );
    expect(baseline).toEqual({ old: true, over: true, new: false, later: false });
  });
});

describe("the server's clock counts, not this computer's", () => {
  test.each([15, -15])("a server clock %p minutes off closes nothing early", async (off) => {
    const w = new World();
    const now = (Date.now() - T0) / 60_000 + off;
    w.prom.firing = [{ labels: LABELS, from: now - 20, to: now + 60 }];
    await w.run(now);
    await w.run(now + 2);
    expect(w.only().meta["status"]).toBe("open");
  });
});

describe("a run that cannot be read changes nothing", () => {
  const html = (): Response => new Response("<html>Sign in</html>", { status: 200 });
  const cases: [string, () => Response, string | typeof RateLimitError][] = [
    ["HTTP 500", () => new Response("x", { status: 500 }), "HTTP 500"],
    ["HTTP 401", () => new Response("x", { status: 401 }), "HTTP 401"],
    ["HTTP 429", () => new Response("x", { status: 429 }), "rate limited"],
    ["a sign-in page", html, "not JSON"],
    ["an error answer", () => Response.json({ status: "error" }), "unexpected shape"],
    [
      "a huge answer",
      () => new Response("x", { headers: { "content-length": String(17 * 1024 * 1024) } }),
      "too large",
    ],
    [
      "a redirect elsewhere",
      () => new Response(null, { status: 302, headers: { location: "https://other.example/" } }),
      "redirect",
    ],
  ];

  test.each(cases)("%s in the third window", async (_name, reply, message) => {
    const w = new World();
    w.prom.firing = [{ labels: LABELS, from: -1400, to: 60 }];
    w.prom.override = () => (w.prom.ranges().length === 3 ? reply() : undefined);
    await expect(w.run(0)).rejects.toThrow(message as string);
    expect(w.items()).toEqual([]);
    expect(w.cursor).toBeNull();
    expect(w.prom.asked.every((u) => u.origin === BASE)).toBe(true);
  });

  test("a clock that cannot be read ends the run at once", async () => {
    const w = new World();
    w.prom.override = html;
    await expect(w.run(0)).rejects.toThrow("prometheus: time: the answer was not JSON");
    expect(w.prom.asked).toHaveLength(1);
  });

  test("the scheduler can tell a refused sign-in and a limit from other failures", async () => {
    for (const [status, kind] of [
      [401, UnauthenticatedError],
      [429, RateLimitError],
    ] as const) {
      const w = new World();
      w.prom.override = () => new Response("", { status });
      expect(await w.run(0).catch((e: unknown) => e)).toBeInstanceOf(kind);
    }
  });

  test.each([401, 429, 500])(
    "a failed read of the summaries (HTTP %p) keeps the alerts and the old text",
    async (status) => {
      const w = new World();
      w.prom.firing = [{ labels: LABELS, from: -5, to: 60, summary: "Too many errors" }];
      await w.run(0);
      w.prom.override = (u) =>
        u.pathname === "/api/v1/alerts" ? new Response("", { status }) : undefined;
      await w.run(2);
      expect(w.only()).toMatchObject({
        preview: "Too many errors",
        meta: { last_seen_ms: t(2) },
      });
    },
  );
});

describe("at most 500 new alerts in a run", () => {
  const many = (n: number, severity: string, from: number, to: number): Firing[] =>
    Array.from({ length: n }, (_, i) => ({
      labels: { alertname: `${severity}-${String(i)}`, severity },
      from,
      to,
    }));

  test("the most severe are kept and the run says that some were left out", async () => {
    const w = new World();
    w.prom.firing = [
      ...many(499, "warning", -5, 60),
      ...many(1, "critical", -5, 60),
      ...many(1, "Page", -5, 60),
    ];
    const result = await w.run(0);
    expect(result.truncated).toBe("alert cap");
    const names = w.items().map((i) => i.meta["alert_name"]);
    expect(names).toHaveLength(500);
    expect(names).toContain("critical-0");
    expect(names).toContain("Page-0");
  });

  test("what the first run had to leave out is a baseline too, what begins later is not", async () => {
    const w = new World();
    w.prom.firing = many(700, "warning", -3000, 60);
    await w.run(0);
    w.prom.firing.push(...many(1, "critical", 1, 60));
    expect((await w.run(2)).truncated).toBeUndefined();
    w.prom.firing.push(...many(1, "page", 3, 60));
    await w.run(4);
    const others = w.items().filter((i) => i.meta["baseline"] !== true);
    expect(w.items()).toHaveLength(702);
    expect(others.map((i) => i.meta["alert_name"]).sort()).toEqual(["critical-0", "page-0"]);
  });

  test("stored alerts are always followed, whatever is new", async () => {
    const w = new World();
    w.prom.firing = many(500, "warning", -5, 0);
    expect((await w.run(0)).truncated).toBeUndefined();
    w.prom.firing = many(1, "critical", 9, 60);
    expect((await w.run(10)).truncated).toBeUndefined();
    const states = w.items().map((i) => i.meta["status"]);
    expect(states.filter((s) => s === "closed")).toHaveLength(500);
    expect(states.filter((s) => s === "open")).toHaveLength(1);
  });
});
