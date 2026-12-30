import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { DEFAULT_INCIDENT_CONFIG, type NimbusIncidentToml } from "../config/incident-toml.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { findingArn, findingId } from "../connectors/guardduty/testing/findings.ts";
import { dbExec, dbRun } from "../db/write.ts";
import { configMap, serviceConfig } from "./__fixtures__/index-writers.ts";
import { pruneIncidentRecords } from "./incident-store.ts";
import {
  putThreat,
  setState,
  type ThreatOptions,
  threatItemId,
} from "./testing/threats.test-helpers.ts";
import { createThreatEngine, type ThreatEngine, type ThreatEngineDeps } from "./threat-engine.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-30T09:00:00Z");

let db: Database;
let now: number;
let config: NimbusIncidentToml;
let syncing: boolean;
let notices: string[];
let warnings: string[];
let engine: ThreatEngine;

const engineWith = (over: Partial<ThreatEngineDeps> = {}): ThreatEngine =>
  createThreatEngine({
    db,
    now: () => now,
    readConfig: () => config,
    loadServiceConfigs: () => configMap(serviceConfig({ serviceId: "payments" })),
    isSyncing: () => syncing,
    notify: (title, body) => {
      notices.push(`${title} | ${body}`);
    },
    demo: false,
    logger: { warn: (_o, msg) => warnings.push(msg) },
    ...over,
  });

beforeEach(() => {
  db = createMemoryIndexDb();
  now = START;
  config = DEFAULT_INCIDENT_CONFIG;
  syncing = false;
  notices = [];
  warnings = [];
  engine = engineWith();
});
afterEach(() => db.close());

const put = (n: number, o: ThreatOptions = {}) => putThreat(db, n, now, o);
const state = (n: number, s: string) => setState(db, n, s, now);
async function step(cause: "sync" | "timer" = "timer"): Promise<void> {
  now += 2 * MINUTE;
  await engine.step(cause);
}
type Rec = { id: string; status: string; version: number };
const rec = (n: number) =>
  db
    .query("SELECT id, status, version FROM incident_record WHERE trigger_item_id = ?")
    .get(threatItemId(n)) as Rec | null;
const count = () =>
  (db.query("SELECT COUNT(*) AS n FROM incident_record").get() as { n: number }).n;
const opened = (...ns: number[]) => ns.filter((n) => rec(n) !== null);

test("one threat, one record, however often it is seen", async () => {
  put(1);
  await step("sync");
  expect(rec(1)).toMatchObject({ status: "open", version: 1 });
  for (let i = 0; i < 5; i += 1) {
    put(1, { firstSeen: START - HOUR, service: { Count: 100 + i } });
    await step();
  }
  expect(count()).toBe(1);
  expect(rec(1)).toMatchObject({ status: "open", version: 1 });
});

test("closed and open again as the threat is, each time once", async () => {
  put(1);
  await step();
  let version = 1;
  for (const s of ["archived", "open", "gone", "open", "not_watched"]) {
    state(1, s);
    await step();
    await step();
    version += 1;
    expect(rec(1)).toMatchObject({ status: s === "open" ? "open" : "closed", version });
  }
});

test("a close is seen although the sync wrote it before the last look, by its own clock", async () => {
  put(1);
  await step();
  dbRun(
    db,
    "UPDATE item SET synced_at = ?, metadata = json_set(metadata, '$.state', 'gone') WHERE id = ?",
    [START - DAY, threatItemId(1)],
  );
  await step();
  expect(rec(1)?.status).toBe("closed");
});

test("a change of severity is a new version", async () => {
  put(1);
  await step();
  put(1, { severity: 9.5, firstSeen: START - HOUR });
  await step();
  expect(rec(1)).toMatchObject({ status: "open", version: 2 });
});

describe("which open one gets a record", () => {
  test("critical and high, or what the setting says", async () => {
    for (const [n, severity] of [9.1, 7, 5, 2].entries()) put(n + 1, { severity });
    await step();
    expect(opened(1, 2, 3, 4)).toEqual([1, 2]);
    config = { ...config, guarddutySeverities: ["medium"], severities: ["critical", "low"] };
    await step();
    expect(opened(1, 2, 3, 4)).toEqual([1, 2, 3]);
  });

  test("none with an empty list, and what has a record is still kept up", async () => {
    put(1);
    await step();
    config = { ...config, guarddutySeverities: [] };
    put(2);
    state(1, "archived");
    await step();
    expect(opened(1, 2)).toEqual([1]);
    expect(rec(1)?.status).toBe("closed");
  });

  test("not one that is closed, old in activity, or too long ago in its beginning", async () => {
    put(1, { archived: true });
    put(2, { lastSeenMs: START - 8 * DAY });
    put(3, { lastSeenMs: START - 6 * DAY });
    put(4, { firstSeen: START - 366 * DAY });
    put(5, { firstSeen: START - 300 * DAY });
    put(6, { firstSeen: null });
    await step();
    expect(opened(1, 2, 3, 4, 5, 6)).toEqual([3, 5, 6]);
  });

  test("not one that was old when Nimbus first looked; without a mark, a day decides", async () => {
    put(1, { metadata: { baseline: true } });
    put(2, { metadata: { baseline: undefined }, lastSeenMs: START - 2 * DAY });
    put(3, { metadata: { baseline: undefined }, lastSeenMs: START - HOUR });
    put(4, { metadata: { baseline: undefined, last_seen_ms: null } });
    await step();
    expect(opened(1, 2, 3, 4)).toEqual([3]);
    put(1); // seen again: the sync took the mark away
    await step();
    expect(opened(1)).toEqual([1]);
  });

  test("a damaged one is passed over", async () => {
    put(1);
    dbRun(db, "UPDATE item SET metadata = '{' WHERE id = ?", [threatItemId(1)]);
    put(2);
    await step();
    expect(opened(1, 2)).toEqual([2]);
  });
});

test("a record that retention deleted does not come back while the threat goes on", async () => {
  config = { ...config, retentionDays: 7, lookbackDays: 30 };
  put(1, { firstSeen: START - 6 * DAY });
  await step();
  expect(count()).toBe(1);
  now += 2 * DAY;
  put(1, { firstSeen: START - 6 * DAY });
  pruneIncidentRecords(db, now - 7 * DAY);
  await step();
  await step();
  expect(count()).toBe(0);
  expect(notices).toHaveLength(1);
});

describe("a flood", () => {
  test("20 at a time, the worst first, then the newest activity; changes do not wait", async () => {
    put(100);
    await step();
    state(100, "gone");
    for (let n = 1; n <= 25; n += 1) put(n, { severity: 7, lastSeenMs: now - n * MINUTE });
    put(26, { severity: 9.5, lastSeenMs: now - DAY });
    await step();
    expect(rec(100)?.status).toBe("closed");
    expect(count()).toBe(21);
    expect(opened(26, 1, 19, 20)).toEqual([26, 1, 19]);
    await step();
    expect(count()).toBe(27);
  });

  test("20 that fail do not hide a healthy one, and are tried again after an hour", async () => {
    dbExec(
      db,
      `CREATE TRIGGER broken BEFORE INSERT ON incident_record WHEN NEW.severity = 'critical'
         BEGIN SELECT RAISE(ABORT, 'broken'); END`,
    );
    for (let n = 1; n <= 20; n += 1) put(n, { severity: 9.5 });
    put(21);
    await step();
    expect(count()).toBe(0);
    await step();
    expect(opened(21)).toEqual([21]);
    expect(count()).toBe(1);
    const failures = warnings.length;
    expect(failures).toBe(20);
    dbExec(db, "DROP TRIGGER broken");
    await step();
    expect(count()).toBe(1);
    now += HOUR;
    await step();
    expect(count()).toBe(21);
  });
});

describe("a finding of an attack sequence", () => {
  const SEQUENCE = 50;
  const member = { top: { AssociatedAttackSequenceArn: findingArn(findingId(SEQUENCE)) } };

  test("opens none while the sequence has an open record or is to get one", async () => {
    put(SEQUENCE, { severity: 9.5 });
    put(1, member);
    await step();
    expect(opened(1, SEQUENCE)).toEqual([SEQUENCE]);
    put(2, member);
    await step();
    expect(opened(2)).toEqual([]);
  });

  test("opens none when the sequence waits for a later step", async () => {
    for (let n = 1; n <= 20; n += 1) put(n, { severity: 9.8 });
    put(SEQUENCE, { severity: 9 });
    put(30, member);
    await step();
    expect(opened(SEQUENCE, 30)).toEqual([]);
    await step();
    expect(opened(SEQUENCE, 30)).toEqual([SEQUENCE]);
  });

  test.each<[string, ThreatOptions | null]>([
    ["is not stored", null],
    ["is not severe enough", { severity: 5 }],
    ["is archived", { archived: true }],
    ["was old when Nimbus first looked", { severity: 9, metadata: { baseline: true } }],
  ])("opens its own when the sequence %s", async (_why, sequence) => {
    if (sequence !== null) put(SEQUENCE, sequence);
    put(1, member);
    await step();
    expect(opened(1, SEQUENCE)).toEqual([1]);
  });

  test("opens its own once the sequence is closed", async () => {
    put(SEQUENCE, { severity: 9.5 });
    put(1, member);
    await step();
    state(SEQUENCE, "archived");
    await step();
    expect(rec(SEQUENCE)?.status).toBe("closed");
    expect(opened(1)).toEqual([1]);
  });

  test("one that names itself opens a record", async () => {
    put(SEQUENCE, member);
    await step();
    expect(opened(SEQUENCE)).toEqual([SEQUENCE]);
  });
});

describe("when it runs", () => {
  test("the timer leaves its turn out while a sync runs, the step after the sync does not ask", async () => {
    put(1);
    syncing = true;
    await step("timer");
    expect(count()).toBe(0);
    await step("sync");
    expect(count()).toBe(1);
  });

  test("a sync that ends during a step gives one more step", async () => {
    put(1);
    const first = engine.step("timer");
    put(2);
    await Promise.all([engine.step("sync"), first]);
    expect(count()).toBe(2);
    await engine.idle();
  });

  test("switched off, it opens none and still closes what is there", async () => {
    put(1);
    await step();
    config = { ...config, enabled: false };
    put(2);
    state(1, "archived");
    await step();
    expect(rec(1)).toMatchObject({ status: "closed", version: 2 });
    expect(count()).toBe(1);
  });

  test("not when switched off, and not on a demo gateway", async () => {
    put(1);
    config = { ...config, enabled: false };
    await step();
    config = { ...config, enabled: true };
    engine = engineWith({ demo: true });
    await step("sync");
    expect(count()).toBe(0);
  });

  test("after the clock was set back nothing is made twice, and a close is still seen", async () => {
    put(1);
    await step();
    now -= 3 * HOUR;
    await step();
    state(1, "archived");
    await step();
    expect(rec(1)).toMatchObject({ status: "closed", version: 2 });
    expect(count()).toBe(1);
  });

  test("a step that cannot read the settings says so and does not throw", async () => {
    engine = engineWith({
      readConfig: () => {
        throw new Error("no file");
      },
    });
    await step();
    expect(warnings).toEqual(["threat records: a step failed"]);
  });

  test("services that cannot be read: a record without one, said once", async () => {
    engine = engineWith({
      loadServiceConfigs: () => {
        throw new Error("line 3");
      },
    });
    put(1);
    put(2);
    await step();
    expect(count()).toBe(2);
    expect(warnings).toHaveLength(1);
  });
});

describe("the notice on this computer", () => {
  test("one per step that made records: how many, how severe, and where to look", async () => {
    put(1, { title: "secret title" });
    await step();
    expect(notices).toEqual([
      'Nimbus | 1 new security threat, severity high. Run "nimbus incident list --source guardduty" to see it.',
    ]);
    put(2);
    put(3, { severity: 9.5 });
    await step();
    expect(notices.slice(1)).toEqual([
      'Nimbus | 2 new security threats, the most severe critical. Run "nimbus incident list --source guardduty" to see them.',
    ]);
    state(1, "archived");
    await step();
    await step();
    expect(notices).toHaveLength(2);
  });

  test("a flood is told at its beginning and at its end, not at every step", async () => {
    for (let n = 1; n <= 70; n += 1) put(n, { severity: n === 30 ? 9.5 : 8 });
    for (let i = 0; i < 6; i += 1) await step();
    expect(count()).toBe(70);
    const told = notices.map((n) => /(\d+) new .* severe (\w+)\./.exec(n)?.slice(1));
    expect(told).toEqual([
      ["20", "critical"],
      ["50", "high"],
    ]);
  });

  test("one that goes on is told once an hour, with a full last step too", async () => {
    for (let n = 1; n <= 40; n += 1) put(n);
    await step();
    for (let n = 41; n <= 60; n += 1) put(n);
    now += HOUR;
    await step();
    await step();
    await step();
    expect(count()).toBe(60);
    expect(notices.map((n) => /\d+/.exec(n)?.[0])).toEqual(["20", "20", "20"]);
  });

  test("none for a record somebody asked for, whatever its severity, age or state", () => {
    put(1, { severity: 2, archived: true, lastSeenMs: START - 60 * DAY });
    expect(engine.assembleNow(threatItemId(1))).toMatchObject({
      outcome: "created",
      status: "closed",
    });
    expect(notices).toEqual([]);
    expect(engine.assembleNow("guardduty:none")).toEqual({ outcome: "missing" });
  });
});
