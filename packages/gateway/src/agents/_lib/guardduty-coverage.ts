// What a report may say about Amazon GuardDuty: whether `[aws_security]` reads it, and how each Region stands. A Region
// nobody could read must never pass for one without threats. Local index only.

import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";

import { loadAwsSecurityConfig } from "../../config/aws-security-toml.ts";
import {
  guarddutyRegions,
  type RegionReport,
  wasRead,
} from "../../connectors/guardduty/region-state.ts";
import { GUARDDUTY_SERVICE_ID } from "../../connectors/guardduty/threat-mapping.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import { connectorState, pausedOrCursor } from "./posture-sources.ts";
import type { PostureSourceState } from "./posture-types.ts";

/** What `[aws_security]` says now. `refused`: it holds a mistake, and nothing is read. */
export type GuarddutySetting =
  | { readonly kind: "on"; readonly regions: readonly string[] }
  | { readonly kind: "off" }
  | { readonly kind: "refused" };

export function guarddutySettingOf(configDir: string | undefined): GuarddutySetting {
  if (configDir === undefined) return { kind: "off" };
  const read = loadAwsSecurityConfig(configDir);
  if (read.kind === "error") return { kind: "refused" };
  return read.config.guardduty ? { kind: "on", regions: read.config.regions } : { kind: "off" };
}

export type RegionNotRead = Pick<RegionReport, "name"> & {
  readonly state: Exclude<RegionReport["state"], "read">;
};

export type GuarddutyCoverage = {
  readonly state: PostureSourceState;
  readonly lastSyncMs: number | null;
  readonly notRead: readonly RegionNotRead[];
};

export function guarddutyCoverage(
  db: Database,
  setting: GuarddutySetting,
  nowMs: number,
): GuarddutyCoverage {
  const known = connectorState(db, GUARDDUTY_SERVICE_ID);
  if (setting.kind === "off") return { ...known, state: "off", notRead: [] };
  if (setting.kind === "refused") return { ...known, state: "misconfigured", notRead: [] };
  // Nothing ran yet: that says it for every Region.
  if (known.state === "not_connected" || known.state === "never_synced") {
    return { ...known, notRead: [] };
  }
  const { cursor } = pausedOrCursor(db, GUARDDUTY_SERVICE_ID);
  const regions = guarddutyRegions(cursor, setting.regions, nowMs);
  const notRead = regions.flatMap(({ name, state }) => (state === "read" ? [] : [{ name, state }]));
  // One refused Region fails every run. While another one is read, the source as a whole has not failed.
  const readMs = regions.flatMap((r) => (wasRead(r.state) ? (r.readMs ?? []) : []));
  const partly =
    notRead.length > 0 &&
    (known.state === "ok" || (known.state === "failing" && readMs.length > 0));
  if (!partly) return { ...known, notRead };
  const lastSyncMs = readMs.length === 0 ? known.lastSyncMs : Math.max(...readMs);
  return { state: "partly_read", lastSyncMs, notRead };
}

const WHY: Readonly<Record<RegionNotRead["state"], string>> = {
  cut: "it has more open threats than one read takes",
  unreadable: "Nimbus could not read some of its findings",
  not_read_yet: "not read yet",
  no_detector: "GuardDuty is not switched on there",
  not_allowed: "not allowed",
  failed: "failed",
  old: "last read more than two days ago",
};

/** One line that names each Region that was not read whole, or null. */
export function regionsNotReadLine(notRead: readonly RegionNotRead[]): string | null {
  if (notRead.length === 0) return null;
  const regions = notRead.map((r) => `${r.name ?? "the profile's own Region"} (${WHY[r.state]})`);
  return `GuardDuty was not read whole in: ${regions.join(", ")}.`;
}

/** What the owner can do about a GuardDuty that is not read. */
export function guarddutyRemedy(db: Database, setting: GuarddutySetting): string {
  if (setting.kind === "refused") {
    return "`nimbus config explain aws_security` names the mistake, then restart the gateway";
  }
  if (setting.kind === "off") {
    return "set `guardduty = true` under `[aws_security]` in nimbus.toml, then restart the gateway";
  }
  return isConnectorConnected(db, "aws")
    ? "restart the gateway, then `nimbus connector sync guardduty`"
    : "nimbus connector auth aws";
}

/** For who has AWS and does not read GuardDuty. Without AWS nobody needs to hear of it. */
export function guarddutyOffGap(db: Database, setting: GuarddutySetting): GapNote | null {
  if (setting.kind !== "off" || !isConnectorConnected(db, "aws")) return null;
  return {
    category: "missing_connector",
    detail: "GuardDuty is switched off, so its threats are not read.",
    remediation: guarddutyRemedy(db, setting),
  };
}
