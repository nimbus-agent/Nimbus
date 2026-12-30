// Seeds for the reports' GuardDuty tests: threats written the way the sync writes them, and what it remembers.

import type { Database } from "bun:sqlite";

import {
  encodeRegions,
  type RegionMemory,
  unreadRegion,
} from "../../../connectors/guardduty/region-state.ts";
import { DETECTOR, finding } from "../../../connectors/guardduty/testing/findings.ts";
import { mapThreat } from "../../../connectors/guardduty/threat-mapping.ts";
import { dbRun } from "../../../db/write.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import type { AwsSecuritySetting } from "../aws-security-coverage.ts";
import { synced } from "./posture-seed.ts";
import { NOW } from "./security-seed.ts";

export const ON: AwsSecuritySetting = { kind: "on", regions: ["eu-west-1"] };

/** Returns the item's id. */
export function threat(db: Database, over: Parameters<typeof finding>[0] = {}): string {
  const mapped = mapThreat(finding(over), { detectorId: DETECTOR, nowMs: NOW });
  if (mapped === null || mapped === "sample") throw new Error("not a threat");
  upsertIndexedItem(db, mapped.row);
  return `guardduty:${mapped.id}`;
}

export const readAt = (region: string | null, over: Partial<RegionMemory> = {}): RegionMemory => ({
  ...unreadRegion(region),
  state: "read",
  detectorId: DETECTOR,
  completeMs: NOW - 60_000,
  ...over,
});

/** A connector in order that remembers `regions`. */
export function guarddutySynced(db: Database, ...regions: RegionMemory[]): void {
  synced(db, "guardduty");
  dbRun(db, "UPDATE scheduler_state SET cursor = ? WHERE service_id = 'guardduty'", [
    encodeRegions(regions),
  ]);
}
