import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DETECTOR, finding, findingId } from "../connectors/guardduty/testing/findings.ts";
import { mapThreat } from "../connectors/guardduty/threat-mapping.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  buildThreatSyncCapabilities,
  refusingThreatSyncCapabilities,
  type ThreatSyncCapabilities,
} from "./threat-capabilities.ts";

const NOW = Date.parse("2026-12-30T09:00:00Z");
let db: Database;
let threats: ThreatSyncCapabilities;

function store(raw: unknown, detectorId = DETECTOR) {
  const mapped = mapThreat(raw, { detectorId, nowMs: NOW });
  if (mapped === null || mapped === "sample") throw new Error("not a threat");
  upsertIndexedItem(db, mapped.row);
  return mapped.row;
}

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  threats = buildThreatSyncCapabilities(db, "guardduty");
});
afterEach(() => db.close());

describe("the stored threats", () => {
  test("the open ones of one detector, in the order of their ids, from after one of them", () => {
    for (const n of [3, 1, 2, 5]) store(finding({ id: findingId(n) }));
    store(finding({ id: findingId(4), archived: true }));
    store(finding({ id: findingId(6) }), "other");
    const ids = (afterId: string | null, limit: number) =>
      threats.storedOpenThreats(DETECTOR, afterId, limit).map((t) => t.id);
    expect(ids(null, 10)).toEqual([1, 2, 3, 5].map(findingId));
    expect(ids(null, 2)).toEqual([1, 2].map(findingId));
    expect(ids(findingId(2), 10)).toEqual([3, 5].map(findingId));
  });

  test("every detector and Region that has an open one", () => {
    store(finding({ id: findingId(1) }));
    store(finding({ id: findingId(2) }));
    store(finding({ id: findingId(3), region: "us-east-1" }), "other");
    store(finding({ id: findingId(4), region: "us-west-2", archived: true }), "closed");
    expect(threats.openThreatDetectors()).toEqual([
      { detectorId: DETECTOR, region: "eu-west-1" },
      { detectorId: "other", region: "us-east-1" },
    ]);
  });

  test("one threat comes back as the row it was stored as", () => {
    const row = store(finding({ archived: true }));
    expect(threats.storedThreat(findingId(1))).toEqual({
      id: findingId(1),
      state: "archived",
      detectorId: DETECTOR,
      region: "eu-west-1",
      closedAtMs: NOW,
      lastSeenMs: Date.parse("2026-12-30T07:55:00Z"),
      baseline: undefined,
      row,
    });
    expect(threats.storedThreat(findingId(2))).toBeNull();
  });

  test("a damaged row is no threat", () => {
    store(finding());
    db.run("UPDATE item SET metadata = '{'");
    expect(threats.storedThreat(findingId(1))).toBeNull();
    expect(threats.storedOpenThreats(DETECTOR, null, 10)).toEqual([]);
    expect(threats.openThreatDetectors()).toEqual([]);
  });
});

test("no other service has them", () => {
  const other = buildThreatSyncCapabilities(db, "aws");
  expect(() => other.storedThreat("1")).toThrow('storedThreat is not available to "aws"');
  const refused = refusingThreatSyncCapabilities((what) => {
    throw new Error(`refused ${what}`);
  });
  expect(() => refused.storedOpenThreats("1", null, 1)).toThrow("refused storedOpenThreats");
  expect(() => refused.openThreatDetectors()).toThrow("refused openThreatDetectors");
});
