import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  HOUR,
  resolverFor,
  SHA,
  serviceConfig,
  T0,
  writeDeployment,
} from "./__fixtures__/index-writers.ts";
import { buildRecord } from "./__fixtures__/record-builder.ts";
import type { CandidateList, IncidentRecordV1 } from "./incident-record-types.ts";
import { candidatesOf } from "./lanes/candidates.ts";
import { recordCandidates } from "./record-candidates.ts";

const OPEN = T0 + HOUR;
const cfg = serviceConfig();
const configs = configMap(cfg);
const old = buildRecord({ boundService: cfg.serviceId, openedAtMs: OPEN });
const EMPTY: CandidateList = { items: [], ownTotal: 0, dependencyTotal: 0 };

let db: Database;
let id: string;
beforeEach(() => {
  db = createMemoryIndexDb();
  const resolver = resolverFor(cfg);
  const at = (minute: number, sha: string): string =>
    writeDeployment(db, resolver, {
      startedAtMs: T0 + minute * 60_000,
      sha,
      runId: String(minute),
    });
  at(-300, "b".repeat(40));
  id = at(10, SHA);
  at(90, "b".repeat(40));
});
afterEach(() => db.close());

const withList = (record: IncidentRecordV1, candidates: CandidateList): IncidentRecordV1 => ({
  ...record,
  change: { ...record.change, candidates },
});

test("the stored list, with what happened since", () => {
  const { list } = candidatesOf(db, {
    cfg,
    configs,
    triggerItemId: old.trigger.itemId,
    openedAtMs: OPEN,
  });
  const read = recordCandidates(db, withList(old, list), null);
  expect(read).toMatchObject({ status: "stored", openedAtMs: OPEN, list, gaps: [] });
  if (read?.status !== "stored") throw new Error("not stored");
  expect(read.undone.get(id)).toMatchObject([{ by: "redeployment" }]);
});

test("a stored empty list stays empty, although the index now holds a deployment", () => {
  expect(recordCandidates(db, withList(old, EMPTY), configs)).toMatchObject({
    status: "stored",
    list: EMPTY,
  });
});

test("a record from before the list: worked out now", () => {
  const read = recordCandidates(db, old, configMap(serviceConfig({ dependsOn: ["nobody"] })));
  expect(read).toMatchObject({
    status: "worked_out_now",
    list: { items: [{ deployment: { id } }], ownTotal: 1 },
  });
  if (read?.status !== "worked_out_now") throw new Error("not worked out");
  expect(read.undone.get(id)).toHaveLength(1);
  expect(read.gaps[0]?.detail).toContain("`nobody`");
});

test.each([
  ["the settings cannot be read", null],
  ["its service is no longer configured", configMap()],
])("such a record says so when %s", (_name, settings) => {
  expect(recordCandidates(db, old, settings)).toEqual({ status: "unavailable" });
});

test.each<[string, IncidentRecordV1]>([
  ["a threat", buildRecord({ service: "guardduty", itemId: "guardduty:x", openedAtMs: OPEN })],
  ["no service", buildRecord({ openedAtMs: OPEN })],
  ["no open time", buildRecord({ boundService: cfg.serviceId, openedAtMs: null })],
])("%s has no candidates", (_name, record) => {
  expect(recordCandidates(db, record, configs)).toBeNull();
});
