import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createCloudwatchSyncable } from "../../connectors/cloudwatch-sync.ts";
import { defaultSyncIntervalMsForService } from "../../connectors/connector-catalog.ts";
import { runIndexedSchemaMigrations } from "./runner.ts";

const MIN = 60_000;

/** The stored intervals after the upgrade from V127, in minutes. */
function upgraded(stored: Record<string, number>, times = 1): Record<string, number> {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 127);
  for (const [service, minutes] of Object.entries(stored)) {
    db.run("INSERT INTO scheduler_state (service_id, interval_ms) VALUES (?, ?)", [
      service,
      minutes * MIN,
    ]);
  }
  for (let i = 0; i < times; i++) {
    db.run("PRAGMA user_version = 127");
    runIndexedSchemaMigrations(db, 128);
  }
  const rows = db.query("SELECT service_id, interval_ms FROM scheduler_state").all() as {
    service_id: string;
    interval_ms: number;
  }[];
  db.close();
  return Object.fromEntries(rows.map((r) => [r.service_id, r.interval_ms / MIN]));
}

test("the old interval of CloudWatch becomes the new one; every other stays", () => {
  expect(upgraded({ cloudwatch: 10, athena: 10 })).toEqual({ cloudwatch: 2, athena: 10 });
  for (const chosen of [1, 15, 60]) {
    expect(upgraded({ cloudwatch: chosen })).toEqual({ cloudwatch: chosen });
  }
  expect(upgraded({})).toEqual({});
});

test("a second run changes nothing more", () => {
  expect(upgraded({ cloudwatch: 10 }, 2)).toEqual({ cloudwatch: 2 });
});

test("the catalog and the sync say the same as the migration", () => {
  const sync = createCloudwatchSyncable({ ensureCloudwatchMcpRunning: async () => {} });
  expect(sync.defaultIntervalMs).toBe(2 * MIN);
  expect(defaultSyncIntervalMsForService("cloudwatch")).toBe(2 * MIN);
});
