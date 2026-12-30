import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import {
  type AlertDecision,
  alertsWithOwnRecord,
  decisionOf,
  decisionsSinceMs,
  decisionsWaitingFor,
  forgetRecordItem,
  noteRecordMade,
  recordsStillToMake,
  storeDecision,
} from "./alert-decision-store.ts";
import { eraseIncidentDataForService, pruneIncidentRecordsWithBriefs } from "./incident-erasure.ts";
import { upsertIncidentRecord } from "./incident-store.ts";

const T = 1_800_000_000_000;
const MIN = 60_000;
const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = createMemoryIndexDb();
  dbs.push(d);
  return d;
}

function decide(d: Database, id: string, over: Partial<AlertDecision> = {}, nowMs = T): void {
  const itemId = `prometheus:${id}`;
  storeDecision(
    d,
    {
      itemId,
      state: "own",
      openedAtMs: T,
      recordItemId: over.state === undefined || over.state === "own" ? itemId : null,
      ...over,
    },
    nowMs,
  );
}

function record(d: Database, itemId: string, cited: string[]): void {
  const service = itemId.slice(0, itemId.indexOf(":")) as "pagerduty";
  upsertIncidentRecord(d, {
    record: buildRecord({ itemId, service }),
    markdown: "md",
    recordSha256: "h",
    citedServices: cited,
    nowMs: T,
  });
}

describe("a stored decision", () => {
  test("reads back, and keeps when the alert was first seen", () => {
    const d = db();
    expect(decisionOf(d, "prometheus:a")).toBeNull();
    decide(d, "a", { state: "waiting" }, T);
    decide(d, "a", { state: "joined", recordItemId: "pagerduty:P1" }, T + MIN);
    expect(decisionOf(d, "prometheus:a")).toEqual({
      itemId: "prometheus:a",
      state: "joined",
      openedAtMs: T,
      recordItemId: "pagerduty:P1",
      recordMadeAtMs: null,
      createdAtMs: T,
    });
  });

  test("goes with its item", () => {
    const d = db();
    d.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('prometheus:a', 'prometheus', 'alert', 'a', 't', 1, 1)`,
    );
    decide(d, "a");
    d.run("DELETE FROM item WHERE id = 'prometheus:a'");
    expect(decisionOf(d, "prometheus:a")).toBeNull();
  });
});

test("which alerts have a record of their own", () => {
  const d = db();
  decide(d, "a");
  decide(d, "b", { state: "joined", recordItemId: "prometheus:a" });
  decide(d, "c", { state: "waiting" });
  decide(d, "early", { openedAtMs: T - 1 });
  decide(d, "late", { openedAtMs: T + 2 });
  decide(d, "last", { openedAtMs: T + 1 });
  expect(alertsWithOwnRecord(d, T, T + 1)).toEqual(new Set(["prometheus:a", "prometheus:last"]));
});

describe("records that are still to be made", () => {
  test("each once, the oldest first, until it was made", () => {
    const d = db();
    decide(d, "b", { openedAtMs: T + 2 });
    decide(d, "a", { openedAtMs: T + 1 });
    decide(d, "j1", { state: "joined", recordItemId: "pagerduty:P1", openedAtMs: T + 3 });
    decide(d, "j2", { state: "joined", recordItemId: "pagerduty:P1", openedAtMs: T + 4 });
    decide(d, "w", { state: "waiting" });
    decide(d, "s", { state: "skipped" });
    expect(recordsStillToMake(d)).toEqual(["prometheus:a", "prometheus:b", "pagerduty:P1"]);
    noteRecordMade(d, "pagerduty:P1", decisionsWaitingFor(d, "pagerduty:P1"), T + 9);
    noteRecordMade(d, "prometheus:a", decisionsWaitingFor(d, "prometheus:a"), T + 9);
    expect(recordsStillToMake(d)).toEqual(["prometheus:b"]);
    expect(decisionOf(d, "prometheus:j2")?.recordMadeAtMs).toBe(T + 9);
  });

  test("one that joined while the record was being made is still to be shown there", () => {
    const d = db();
    decide(d, "j1", { state: "joined", recordItemId: "pagerduty:P1" });
    const known = decisionsWaitingFor(d, "pagerduty:P1");
    decide(d, "j2", { state: "joined", recordItemId: "pagerduty:P1" });
    noteRecordMade(d, "pagerduty:P1", known, T + 9);
    expect(recordsStillToMake(d)).toEqual(["pagerduty:P1"]);
    expect(decisionOf(d, "prometheus:j1")?.recordMadeAtMs).toBe(T + 9);
  });

  test("not when the item of the record is gone", () => {
    const d = db();
    decide(d, "j", { state: "joined", recordItemId: "pagerduty:P1" });
    forgetRecordItem(d, "pagerduty:P1");
    expect(recordsStillToMake(d)).toEqual([]);
    expect(decisionOf(d, "prometheus:j")).toMatchObject({ state: "joined", recordItemId: null });
  });

  test("again when it was erased for quoting a removed connector, not when it was too old", () => {
    const d = db();
    for (const id of ["cites", "old"]) {
      decide(d, id);
      noteRecordMade(d, `prometheus:${id}`, [`prometheus:${id}`], T);
    }
    record(d, "prometheus:cites", ["github", "prometheus"]);
    record(d, "prometheus:old", ["prometheus"]);
    eraseIncidentDataForService(d, "github");
    pruneIncidentRecordsWithBriefs(d, Number.MAX_SAFE_INTEGER);
    expect(recordsStillToMake(d)).toEqual(["prometheus:cites"]);
  });

  test("not for the removed service itself, whose ids go from the rows of the others", () => {
    const d = db();
    decide(d, "j", { state: "joined", recordItemId: "pagerduty:P1" });
    noteRecordMade(d, "pagerduty:P1", ["prometheus:j"], T);
    decide(d, "x", { state: "joined", recordItemId: "pagerduty_like:P1" });
    record(d, "pagerduty:P1", ["pagerduty"]);
    eraseIncidentDataForService(d, "pagerduty");
    expect(decisionOf(d, "prometheus:j")).toMatchObject({ state: "joined", recordItemId: null });
    expect(recordsStillToMake(d)).toEqual(["pagerduty_like:P1"]);
  });
});

test("the table notes when it was made, once", () => {
  const d = db();
  const since = decisionsSinceMs(d);
  expect(Math.abs(since - Date.now())).toBeLessThan(5 * MIN);
  d.run("UPDATE _meta SET value = '123' WHERE key = 'incident_alert_decisions_since_ms'");
  d.run("PRAGMA user_version = 126");
  runIndexedSchemaMigrations(d, 127);
  expect(decisionsSinceMs(d)).toBe(123);
  expect(() => decide(d, "a", { state: "other" as "own" })).toThrow("CHECK");
});
