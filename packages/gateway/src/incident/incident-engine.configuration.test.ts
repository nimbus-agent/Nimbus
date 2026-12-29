import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { HOUR } from "./__fixtures__/index-writers.ts";
import { writeBigeyeIssue, writePagerdutyIncident } from "./__fixtures__/trigger-writers.ts";
import { getByTriggerItem, versionsOf } from "./incident-store.ts";
import { harness, ids, recent, resolver } from "./testing/incident-engine.test-helpers.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

describe("configuration, demo and single flight", () => {
  test("[incident] enabled = false stops the automatic pass; assembleNow still works", async () => {
    const d = db();
    const a = writePagerdutyIncident(
      d,
      { id: "A", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    const h = harness(d);
    h.incident = { ...DEFAULT_INCIDENT_CONFIG, enabled: false };
    await h.engine.trigger("pagerduty");
    expect(ids(d)).toEqual([]);
    expect((await h.engine.assembleNow(a)).outcome).toBe("created");
    expect(h.emitted).toHaveLength(1);
  });

  test("a demo engine's trigger is a no-op", async () => {
    const d = db();
    writePagerdutyIncident(d, { id: "A", openedAtMs: recent(30), priority: "P1" }, resolver);
    const h = harness(d, { demo: true });
    await h.engine.trigger("pagerduty");
    expect(ids(d)).toEqual([]);
  });

  test("the loop yields between records (N - 1 times)", async () => {
    const d = db();
    for (let i = 0; i < 4; i += 1) {
      writePagerdutyIncident(
        d,
        { id: `Y${String(i)}`, openedAtMs: recent(i + 1), priority: "P1" },
        resolver,
      );
    }
    let yields = 0;
    const h = harness(d, {
      yieldToEventLoop: async () => {
        yields += 1;
      },
    });
    await h.engine.trigger("pagerduty");
    // 4 records in the first sweep (3 yields) and a second sweep of the 4 that changed (3 more)
    expect(yields).toBe(6);
  });

  test("two concurrent assembleNow calls on one item run once and write one version", async () => {
    const d = db();
    const a = writePagerdutyIncident(
      d,
      { id: "A", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    const h = harness(d);
    const [x, y] = await Promise.all([h.engine.assembleNow(a), h.engine.assembleNow(a)]);
    expect(x).toBe(y);
    expect(h.configLoads.n).toBe(1);
    expect(h.emitted).toHaveLength(1);
  });

  test("assembleNow JOINS a pass that is assembling the same item, and the reverse", async () => {
    const d = db();
    const a = writePagerdutyIncident(
      d,
      { id: "A", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    const h = harness(d);
    const pass = h.engine.trigger("pagerduty"); // the first assembly starts synchronously
    const joined = h.engine.assembleNow(a);
    await Promise.all([pass, joined]);
    expect(h.configLoads.n).toBe(1);
    expect(versionsOf(d, getByTriggerItem(d, a)?.id ?? "")).toHaveLength(1);
    expect(h.emitted).toHaveLength(1);
    // reverse: assembleNow first, the pass reaches the same item while it is in flight
    const d2 = db();
    const b = writePagerdutyIncident(
      d2,
      { id: "B", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    const h2 = harness(d2);
    const now = h2.engine.assembleNow(b);
    const pass2 = h2.engine.trigger("pagerduty");
    await Promise.all([now, pass2]);
    expect(h2.configLoads.n).toBe(1);
    expect(h2.emitted).toHaveLength(1);
  });

  test("the in-flight entry is removed even when assembly throws: a second call assembles again", async () => {
    const d = db();
    const a = writePagerdutyIncident(
      d,
      { id: "A", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    d.run(
      "CREATE TRIGGER boom BEFORE INSERT ON incident_record BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    const h = harness(d);
    await expect(h.engine.assembleNow(a)).rejects.toThrow("boom");
    d.run("DROP TRIGGER boom");
    expect((await h.engine.assembleNow(a)).outcome).toBe("created");
  });

  test("a trigger that lands during a pass sets one rerun and does not start a second pass", async () => {
    const d = db();
    for (let i = 0; i < 3; i += 1) {
      writePagerdutyIncident(
        d,
        // An hour apart: pages close together read the settings once more to put each other in order.
        { id: `R${String(i)}`, openedAtMs: recent((i + 1) * 60), priority: "P1" },
        resolver,
      );
    }
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let gates = 0;
    const h = harness(d, {
      yieldToEventLoop: () => {
        gates += 1;
        return gates === 1 ? gate : Promise.resolve();
      },
    });
    const first = h.engine.trigger("pagerduty");
    const second = h.engine.trigger("pagerduty");
    const third = h.engine.trigger("pagerduty");
    release();
    await Promise.all([first, second, third]);
    expect(ids(d)).toHaveLength(3);
    // three triggers during one pass: the pass plus exactly one rerun
    expect(h.passes.n).toBe(2);
    // a Bigeye item without sla statuses is never auto-triggered
    writeBigeyeIssue(d, { id: "B", slaStatus: "breached", syncedAtMs: recent(5) }, resolver);
    await h.engine.trigger("bigeye");
    expect(ids(d)).toHaveLength(3);
    h.incident = { ...DEFAULT_INCIDENT_CONFIG, bigeyeSlaStatuses: ["breached"] };
    await h.engine.trigger("bigeye");
    expect(ids(d)).toContain("bigeye:B");
    expect(HOUR).toBeGreaterThan(0);
  });

  test("a throwing emit never breaks assembly", async () => {
    const d = db();
    const a = writePagerdutyIncident(
      d,
      { id: "A", openedAtMs: recent(30), priority: "P1" },
      resolver,
    );
    const warned: string[] = [];
    const h = harness(d, {
      emit: () => {
        throw new Error("listener blew up");
      },
      logger: { warn: (_o, m) => warned.push(m) },
    });
    expect((await h.engine.assembleNow(a)).outcome).toBe("created");
    expect(warned).toContain("incident engine: emit failed");
  });
});
