import { describe, expect, test } from "bun:test";
import { createStubVault } from "../connectors/connector-sync-test-helpers.ts";
import { CloudwatchWorld } from "../connectors/testing/cloudwatch-world.ts";
import { DatadogWorld } from "../connectors/testing/datadog-world.ts";
import { GrafanaWorld } from "../connectors/testing/grafana-world.ts";
import { BASE, LABELS, t, World } from "../connectors/testing/prometheus-world.ts";
import { insertAlertFiredWatcher } from "./testing/watcher-engine.test-helpers.ts";
import { evaluateWatchersAfterSync } from "./watcher-engine.ts";

const ALERTS = "/api/v2/alerts";
const SILENCES = "/api/v2/silences";
const listed = (state: string): unknown[] => [{ labels: LABELS, status: { state } }];

/** A synced Prometheus with one watcher for every tool; `run` answers how often it fired. */
function watched() {
  const w = new World(
    createStubVault({
      "prometheus.base_url": BASE,
      "prometheus.alertmanager_url": "https://am.example",
    }),
  );
  insertAlertFiredWatcher(w.db, "any alert", JSON.stringify({ filter: {} }), t(-1));
  const run = async (minute: number): Promise<number> => {
    await w.run(minute);
    let fired = 0;
    evaluateWatchersAfterSync(w.db, "prometheus", t(minute), () => {
      fired += 1;
    });
    return fired;
  };
  return { w, run };
}

describe("alert_fired on monitoring alerts", () => {
  test("once while it stays open, and not again when it closes or comes back", async () => {
    const { w, run } = watched();
    w.prom.firing = [
      { labels: LABELS, from: 0, to: 9 },
      { labels: LABELS, from: 25, to: 27 },
    ];
    const fired: number[] = [];
    for (const minute of [1, 3, 5, 7, 9]) fired.push(await run(minute));
    expect(fired).toEqual([1, 0, 0, 0, 0]);
    expect([await run(20), w.only().meta["status"]]).toEqual([0, "closed"]);
    expect([await run(26), w.only().meta["status"]]).toEqual([0, "open"]);
  });

  test("not while it is muted nor when it stops, but as soon as it is no longer muted", async () => {
    const { w, run } = watched();
    w.prom.firing = [{ labels: LABELS, from: 0, to: 5 }];
    w.prom.mutes = { [ALERTS]: listed("suppressed"), [SILENCES]: [] };
    expect([await run(1), await run(3)]).toEqual([0, 0]);
    w.prom.mutes = { [ALERTS]: [], [SILENCES]: [] };
    expect([await run(9), await run(17)]).toEqual([0, 0]);

    const lifted = watched();
    lifted.w.prom.firing = [{ labels: LABELS, from: 0, to: 5 }];
    lifted.w.prom.mutes = { [ALERTS]: listed("suppressed"), [SILENCES]: [] };
    expect(await lifted.run(1)).toBe(0);
    lifted.w.prom.mutes = { [ALERTS]: listed("active"), [SILENCES]: [] };
    expect(await lifted.run(3)).toBe(1);
  });

  test("Grafana's alerts too: once, and not for a muted one", async () => {
    const w = new GrafanaWorld();
    insertAlertFiredWatcher(w.db, "any alert", JSON.stringify({ filter: {} }), t(-1));
    const muted = { ...LABELS, alertname: "Muted" };
    w.firing = [
      { labels: LABELS, from: 0, to: 9 },
      { labels: muted, from: 0, to: 9, silenced: true },
    ];
    const fired: string[] = [];
    for (const minute of [1, 3, 5]) {
      await w.run(minute);
      evaluateWatchersAfterSync(w.db, "grafana", t(minute), () => {
        fired.push(String(minute));
      });
    }
    expect(fired).toEqual(["1"]);
  });

  test("Datadog's too: once, and not for a muted one", async () => {
    const w = new DatadogWorld();
    insertAlertFiredWatcher(w.db, "any alert", JSON.stringify({ filter: {} }), t(-1));
    w.monitors = [
      { id: 1, name: "Down", alerting: { "service:checkout": 0 } },
      { id: 2, name: "Muted", alerting: { "service:cart": 0 }, muted: ["service:cart"] },
    ];
    const fired: string[] = [];
    for (const minute of [1, 3, 5]) {
      await w.run(minute);
      evaluateWatchersAfterSync(w.db, "datadog", t(minute), () => {
        fired.push(String(minute));
      });
    }
    expect(fired).toEqual(["1"]);
  });

  test("CloudWatch's too: once, linked or not, and not for a muted one", async () => {
    const w = new CloudwatchWorld();
    insertAlertFiredWatcher(w.db, "any alert", JSON.stringify({ filter: {} }), t(-1));
    w.alarms = [
      { name: "down", changes: [[0, true]] },
      { name: "muted", changes: [[0, true]], actions: false },
    ];
    const fired: string[] = [];
    for (const minute of [1, 3, 5]) {
      await w.run(minute);
      evaluateWatchersAfterSync(w.db, "cloudwatch", t(minute), () => {
        fired.push(String(minute));
      });
    }
    expect(fired).toEqual(["1"]);
  });

  test("not for one that was over before it was first seen", async () => {
    const { w, run } = watched();
    w.prom.firing = [{ labels: LABELS, from: 0, to: 1 }];
    expect(await run(20)).toBe(0);
    expect(w.only().meta["status"]).toBe("closed");
  });
});

test("the history of an alert has the times it closed and came back", async () => {
  const { w, run } = watched();
  w.prom.firing = [
    { labels: LABELS, from: 0, to: 1 },
    { labels: LABELS, from: 15, to: 16 },
  ];
  for (const minute of [1, 13, 16]) await run(minute);
  const rows = w.db
    .query("SELECT old_value, new_value, source_at_ms FROM item_history WHERE key = 'status'")
    .all();
  expect(rows).toEqual([
    { old_value: "open", new_value: "closed", source_at_ms: t(1) },
    { old_value: "closed", new_value: "open", source_at_ms: t(15) },
  ] as never);
});
