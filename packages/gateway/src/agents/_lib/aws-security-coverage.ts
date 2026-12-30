// What a report may say about one of AWS's security services: whether `[aws_security]` reads it, and how each Region
// stands. A Region nobody could read must never pass for one without findings. Local index only.

import type { Database } from "bun:sqlite";
import type { GapNote } from "@nimbus-dev/sdk";

import { loadAwsSecurityConfig } from "../../config/aws-security-toml.ts";
import type { AwsSecuritySource } from "../../connectors/_lib/aws-security-run.ts";
import { isConnectorConnected } from "../../db/connector-connected.ts";
import { connectorState, pausedOrCursor } from "./posture-sources.ts";
import type { PostureSourceState } from "./posture-types.ts";

/** What `[aws_security]` says now. `refused`: it holds a mistake, and nothing is read. */
export type AwsSecuritySetting =
  | { readonly kind: "on"; readonly regions: readonly string[] }
  | { readonly kind: "off" }
  | { readonly kind: "refused" };

export function awsSecuritySettingOf(
  configDir: string | undefined,
  source: AwsSecuritySource,
): AwsSecuritySetting {
  if (configDir === undefined) return { kind: "off" };
  const read = loadAwsSecurityConfig(configDir);
  if (read.kind === "error") return { kind: "refused" };
  return read.config[source] ? { kind: "on", regions: read.config.regions } : { kind: "off" };
}

type AnyRegion = {
  /** Null: the profile's own Region, before a run found its name. */
  readonly name: string | null;
  readonly state: string;
  readonly readMs: number | null;
};

export type AwsCoverage<R> = {
  readonly state: PostureSourceState;
  readonly lastSyncMs: number | null;
  readonly notRead: readonly R[];
};

export type AwsSecurityService<R extends AnyRegion> = {
  readonly service: string;
  readonly setting: AwsSecuritySource;
  /** Its short name, as in "GuardDuty is switched off". */
  readonly label: string;
  /** Its name and what is missing while it is off. */
  readonly offDetail: string;
  readonly regions: (
    cursor: string | null,
    names: readonly string[],
    nowMs: number,
  ) => readonly R[];
  /** Whether a Region in this state was read, if not whole. */
  readonly wasRead: (state: string) => boolean;
  /** Why a Region was not read whole. */
  readonly why: (region: R) => string;
};

export function awsCoverage<R extends AnyRegion>(
  db: Database,
  { service, regions: regionsOf, wasRead }: AwsSecurityService<R>,
  setting: AwsSecuritySetting,
  nowMs: number,
): AwsCoverage<R> {
  const known = connectorState(db, service);
  if (setting.kind === "off") return { ...known, state: "off", notRead: [] };
  if (setting.kind === "refused") return { ...known, state: "misconfigured", notRead: [] };
  // Nothing ran yet: that says it for every Region.
  if (known.state === "not_connected" || known.state === "never_synced") {
    return { ...known, notRead: [] };
  }
  const { cursor } = pausedOrCursor(db, service);
  const regions = regionsOf(cursor, setting.regions, nowMs);
  const notRead = regions.filter((r) => r.state !== "read");
  // One refused Region fails every run. While another one is read, the source as a whole has not failed.
  const readMs = regions.flatMap((r) => (wasRead(r.state) ? (r.readMs ?? []) : []));
  const partly =
    notRead.length > 0 &&
    (known.state === "ok" || (known.state === "failing" && readMs.length > 0));
  if (!partly) return { ...known, notRead };
  const lastSyncMs = readMs.length === 0 ? known.lastSyncMs : Math.max(...readMs);
  return { state: "partly_read", lastSyncMs, notRead };
}

/** One line that names each Region that was not read whole, or null. */
export function awsRegionsLine<R extends AnyRegion>(
  { label, why }: AwsSecurityService<R>,
  notRead: readonly R[],
): string | null {
  if (notRead.length === 0) return null;
  const regions = notRead.map((r) => `${r.name ?? "the profile's own Region"} (${why(r)})`);
  return `${label} was not read whole in: ${regions.join(", ")}.`;
}

/** What the owner can do about a service that is not read. */
export function awsRemedy<R extends AnyRegion>(
  db: Database,
  { service, setting: key }: AwsSecurityService<R>,
  setting: AwsSecuritySetting,
): string {
  if (setting.kind === "refused") {
    return "`nimbus config explain aws_security` names the mistake, then restart the gateway";
  }
  if (setting.kind === "off") {
    return `set \`${key} = true\` under \`[aws_security]\` in nimbus.toml, then restart the gateway`;
  }
  return isConnectorConnected(db, "aws")
    ? `restart the gateway, then \`nimbus connector sync ${service}\``
    : "nimbus connector auth aws";
}

/** For who has AWS and does not read the service. Without AWS nobody needs to hear of it. */
export function awsOffGap<R extends AnyRegion>(
  db: Database,
  service: AwsSecurityService<R>,
  setting: AwsSecuritySetting,
): GapNote | null {
  if (setting.kind !== "off" || !isConnectorConnected(db, "aws")) return null;
  return {
    category: "missing_connector",
    detail: service.offDetail,
    remediation: awsRemedy(db, service, setting),
  };
}
