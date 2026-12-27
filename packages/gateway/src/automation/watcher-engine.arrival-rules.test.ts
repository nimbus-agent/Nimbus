import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { makeDb } from "./testing/watcher-engine.test-helpers.ts";
import { evaluateWatchersAfterSync, WATCHER_MAX_EVENT_AGE_MS } from "./watcher-engine.ts";
import { deleteWatcher, insertWatcher, setWatcherEnabled } from "./watcher-store.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

let db: Database;
let fired: string[];

beforeEach(() => {
  db = makeDb();
  fired = [];
});

function watch(filter: Record<string, string> = {}, type = "incident_opened"): string {
  return insertWatcher(db, {
    name: "w",
    enabled: 1,
    condition_type: type,
    condition_json: JSON.stringify({ filter }),
    action_type: "notify",
    action_json: "{}",
    created_at: T0,
  });
}

function incident(id: string, at: number, metadata: Record<string, unknown> = {}): void {
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: id,
    title: id,
    modifiedAt: at,
    syncedAt: at,
    metadata: { status: "triggered", ...metadata },
  });
}

function synced(service: string, at: number): void {
  evaluateWatchersAfterSync(db, service, at, (_title, body) => void fired.push(body));
}

describe("what a watcher looks at", () => {
  test("another connector's sync does not move a watcher that names its service", () => {
    watch({ service: "pagerduty" });
    incident("P1", T0 + MIN);
    synced("github", T0 + 2 * MIN);
    expect(fired).toEqual([]);
    synced("pagerduty", T0 + 3 * MIN);
    expect(fired).toEqual(["w: pagerduty: P1"]);
  });

  test("the same open incident fires again only with a new time of its own", () => {
    watch();
    incident("P1", T0 + MIN);
    synced("pagerduty", T0 + 2 * MIN);
    incident("P1", T0 + MIN, { note: "edited" });
    synced("pagerduty", T0 + 3 * MIN);
    expect(fired).toHaveLength(1);
    incident("P1", T0 + 4 * MIN);
    synced("pagerduty", T0 + 5 * MIN);
    expect(fired).toHaveLength(2);
  });

  test("an item that goes back to a time it fired for does not fire again", () => {
    watch();
    for (const [i, at] of [T0 + MIN, T0 + 2 * MIN, T0 + MIN].entries()) {
      incident("P1", at);
      synced("pagerduty", T0 + (3 + i) * MIN);
    }
    expect(fired).toHaveLength(2);
  });

  test("a fire forgets the times that are too old to fire again, and no newer one", () => {
    watch();
    const times = () =>
      db.query("SELECT modified_at AS t FROM watcher_fired_item ORDER BY t").all();
    const second = T0 + 5 * MIN;
    const third = T0 + 2 * MIN + WATCHER_MAX_EVENT_AGE_MS;
    for (const at of [T0 + MIN, second, third]) {
      incident("P1", at);
      synced("pagerduty", at);
    }
    expect(fired).toHaveLength(3);
    expect(times()).toEqual([{ t: second }, { t: third }]);
  });

  test("an item that matches only later, at an unchanged time, fires once", () => {
    watch();
    incident("P1", T0 + MIN, { status: "resolved" });
    synced("pagerduty", T0 + 2 * MIN);
    expect(fired).toEqual([]);
    incident("P1", T0 + MIN);
    synced("pagerduty", T0 + 3 * MIN);
    synced("pagerduty", T0 + 4 * MIN);
    expect(fired).toHaveLength(1);
  });

  test("a new connector's history is silent: older than the watcher, or than the longest age", () => {
    watch();
    const now = T0 + 2 * WATCHER_MAX_EVENT_AGE_MS;
    incident("before", T0 - 1);
    incident("too-old", now - WATCHER_MAX_EVENT_AGE_MS - 1);
    synced("pagerduty", now);
    expect(fired).toEqual([]);
    incident("just-in", now - WATCHER_MAX_EVENT_AGE_MS);
    synced("pagerduty", now);
    expect(fired).toEqual(["w: pagerduty: just-in"]);
  });
});

describe("pausing and resuming", () => {
  test("a resumed watcher starts from now; enabling one that is on skips nothing", () => {
    const id = watch();
    setWatcherEnabled(db, id, false);
    incident("while-off", T0 + MIN);
    setWatcherEnabled(db, id, true);
    synced("pagerduty", T0 + 2 * MIN);
    expect(fired).toEqual([]);

    incident("while-on", T0 + 3 * MIN);
    setWatcherEnabled(db, id, true);
    synced("pagerduty", T0 + 4 * MIN);
    expect(fired).toEqual(["w: pagerduty: while-on"]);
  });

  test("a deleted watcher leaves nothing behind", () => {
    const id = watch();
    incident("P1", T0 + MIN);
    synced("pagerduty", T0 + 2 * MIN);
    const left = () => db.query("SELECT COUNT(*) AS n FROM watcher_fired_item").get();
    expect(left()).toEqual({ n: 1 });
    deleteWatcher(db, id);
    expect(left()).toEqual({ n: 0 });
  });
});

test("a throw while a watcher is announced leaves it recorded, and the next one is checked", () => {
  watch();
  watch();
  incident("P1", T0 + MIN);
  let calls = 0;
  const throwing = {
    onFired: () => {
      calls += 1;
      throw new Error("observer");
    },
  };
  const run = (at: number) => evaluateWatchersAfterSync(db, "pagerduty", at, () => {}, throwing);
  run(T0 + 2 * MIN);
  run(T0 + 3 * MIN);
  expect(calls).toBe(2);
});
