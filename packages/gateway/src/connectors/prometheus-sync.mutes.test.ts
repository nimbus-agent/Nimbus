import { describe, expect, test } from "bun:test";
import { createStubVault } from "./connector-sync-test-helpers.ts";
import { BASE, LABELS, t, World } from "./testing/prometheus-world.ts";

const ALERTS = "/api/v2/alerts";
const SILENCES = "/api/v2/silences";
const AM = "https://am.example/base";

function world(extra: Record<string, string> = {}): World {
  const w = new World(
    createStubVault({
      "prometheus.base_url": BASE,
      "prometheus.token": "prom-token",
      "prometheus.alertmanager_url": `${AM}/`,
      ...extra,
    }),
  );
  w.prom.firing = [{ labels: LABELS, from: -5, to: 3 }];
  return w;
}

const listed = (state: string): unknown[] => [{ labels: LABELS, status: { state } }];
const silence = (from: number, to: number): unknown[] => [
  {
    startsAt: new Date(t(from)).toISOString(),
    endsAt: new Date(t(to)).toISOString(),
    matchers: [{ name: "service", value: "checkout", isRegex: false, isEqual: true }],
  },
];
const muted = (w: World): unknown => w.only().meta["muted"];

describe("muted alerts", () => {
  test("an inhibited alert stays muted when it stops and when it closes", async () => {
    const w = world();
    w.prom.mutes = { [ALERTS]: listed("suppressed"), [SILENCES]: [] };
    await w.run(0);
    expect(muted(w)).toBe("yes");
    w.prom.mutes = { [ALERTS]: [], [SILENCES]: [] };
    await w.run(6);
    expect([w.only().meta["status"], muted(w)]).toEqual(["open", "yes"]);
    await w.run(14);
    expect([w.only().meta["status"], muted(w)]).toEqual(["closed", "yes"]);
  });

  test("one silenced after it began is muted, without moving its time", async () => {
    const w = world();
    w.prom.mutes = { [ALERTS]: listed("active"), [SILENCES]: [] };
    await w.run(0);
    expect(muted(w)).toBe("no");
    w.prom.mutes = { [ALERTS]: listed("suppressed"), [SILENCES]: silence(1, 100) };
    await w.run(2);
    expect([muted(w), w.only().modifiedAt]).toEqual(["yes", t(-5)]);
    w.prom.mutes = { [ALERTS]: [], [SILENCES]: silence(1, 100) };
    await w.run(14);
    expect(muted(w)).toBe("yes");
  });

  test("a short alert that was over before it was first seen is judged by the silences", async () => {
    const w = world();
    w.prom.mutes = { [ALERTS]: [], [SILENCES]: silence(-10, 5) };
    await w.run(20);
    expect([w.only().meta["status"], muted(w)]).toEqual(["closed", "yes"]);
  });

  test.each([500, 401, 429])("one failed read (HTTP %p) changes nothing", async (status) => {
    const w = world();
    w.prom.mutes = { [ALERTS]: listed("suppressed"), [SILENCES]: [] };
    await w.run(0);
    w.prom.override = (u) =>
      u.pathname.includes("/api/v2/") ? new Response("", { status }) : undefined;
    await w.run(2);
    expect([w.only().meta["last_seen_ms"], muted(w)]).toEqual([t(2), "yes"]);
  });

  test("an Alertmanager that was never readable leaves it unknown and the alert stored", async () => {
    for (const reply of [
      () => new Response("<html>", { status: 200 }),
      () => {
        throw new Error("no connection");
      },
    ]) {
      const w = world();
      w.prom.override = (u) => (u.pathname.includes("/api/v2/") ? reply() : undefined);
      await w.run(0);
      expect(muted(w)).toBe("unknown");
    }
  });
});

describe("what Alertmanager is asked", () => {
  const amCalls = (w: World): { url: string; secret: string | null }[] =>
    w.prom.asked
      .map((u, i) => ({ url: u.href, secret: w.prom.secrets[i] ?? null }))
      .filter((c) => !c.url.startsWith(BASE));

  test("two questions under its own address, never with Prometheus' secret", async () => {
    const w = world();
    await w.run(0);
    expect(amCalls(w)).toEqual([
      { url: "https://am.example/base/api/v2/alerts", secret: null },
      { url: "https://am.example/base/api/v2/silences", secret: null },
    ]);
  });

  test("its own secret when it has one, and nothing after a redirect elsewhere", async () => {
    const w = world({
      "prometheus.alertmanager_username": "me",
      "prometheus.alertmanager_password": "pw",
    });
    w.prom.override = (u) =>
      u.pathname.includes("/api/v2/")
        ? new Response(null, { status: 302, headers: { location: `${BASE}/elsewhere` } })
        : undefined;
    await w.run(0);
    const basic = `Basic ${Buffer.from("me:pw").toString("base64")}`;
    expect(amCalls(w).map((c) => c.secret)).toEqual([basic]);
    expect(w.prom.asked.some((u) => u.pathname === "/elsewhere")).toBe(false);
  });

  test("nothing when there is no alert to judge, and nothing without its address", async () => {
    const quiet = world();
    quiet.prom.firing = [];
    await quiet.run(0);
    expect(amCalls(quiet)).toEqual([]);
    const without = new World();
    without.prom.firing = [{ labels: LABELS, from: -5, to: 3 }];
    await without.run(0);
    expect(without.prom.asked.every((u) => u.origin === BASE)).toBe(true);
    expect(muted(without)).toBe("unknown");
  });
});
