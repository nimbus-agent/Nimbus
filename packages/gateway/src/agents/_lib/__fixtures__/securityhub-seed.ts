// Seeds for the reports' Security Hub tests: findings written the way the sync writes them, and what it remembers.

import type { Database } from "bun:sqlite";

import { mapHubFinding } from "../../../connectors/securityhub/hub-mapping.ts";
import {
  encodeHubRegions,
  type HubRegionMemory,
  unreadHubRegion,
} from "../../../connectors/securityhub/hub-region-state.ts";
import { dbRun } from "../../../db/write.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import type { AwsSecuritySetting } from "../aws-security-coverage.ts";
import { synced } from "./posture-seed.ts";
import { NOW } from "./security-seed.ts";

export const HUB_ON: AwsSecuritySetting = { kind: "on", regions: ["eu-west-1"] };

/** Returns the item's id. */
export function hubFinding(db: Database, raw: Record<string, unknown>): string {
  const mapped = mapHubFinding(raw, { nowMs: NOW, readRegion: "eu-west-1" });
  if (mapped.kind !== "finding") throw new Error(`no finding: ${mapped.kind}`);
  upsertIndexedItem(db, mapped.row);
  return `securityhub:${mapped.id}`;
}

export const hubReadAt = (
  region: string,
  over: Partial<HubRegionMemory> = {},
): HubRegionMemory => ({
  ...unreadHubRegion(region),
  state: "read",
  lowestWhole: "medium",
  readMs: NOW - 60_000,
  ...over,
});

/** A connector in order that remembers `regions`. */
export function hubSynced(db: Database, ...regions: HubRegionMemory[]): void {
  synced(db, "securityhub");
  dbRun(db, "UPDATE scheduler_state SET cursor = ? WHERE service_id = 'securityhub'", [
    encodeHubRegions(regions),
  ]);
}
