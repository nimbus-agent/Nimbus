// What a report may say about AWS Security Hub (`aws-security-coverage.ts` holds the rules).

import { SECURITY_HUB_SERVICE_ID } from "../../connectors/securityhub/hub-mapping.ts";
import {
  type HubRegionReport,
  hubRegions,
  wasHubRead,
} from "../../connectors/securityhub/hub-region-state.ts";
import type { AwsCoverage, AwsSecurityService } from "./aws-security-coverage.ts";

export type HubRegionNotRead = HubRegionReport;
export type HubCoverage = AwsCoverage<HubRegionReport>;

const WHOLE_DOWN_TO = {
  critical: "only critical ones were read whole",
  high: "only critical and high ones were read whole",
  // The sync never says this of a cut Region: medium is the last severity it asks for.
  medium: "not all were read",
} as const;

const WHY: Readonly<Record<Exclude<HubRegionReport["state"], "cut" | "unreadable">, string>> = {
  read: "read",
  not_read_yet: "not read yet",
  not_enabled: "Security Hub is not switched on there",
  not_allowed: "not allowed",
  failed: "failed",
  old: "last read more than two days ago",
};

function why({ state, lowestWhole, unreadable }: HubRegionReport): string {
  if (state !== "cut" && state !== "unreadable") return WHY[state];
  const damaged = `${String(unreadable)} finding${unreadable === 1 ? "" : "s"} could not be read`;
  if (state === "unreadable") return damaged;
  const whole =
    lowestWhole === null
      ? "not even the critical ones were read whole"
      : WHOLE_DOWN_TO[lowestWhole];
  const cut = `it has more open findings than one read takes, ${whole}`;
  return unreadable === 0 ? cut : `${cut}; ${damaged}`;
}

export const SECURITY_HUB: AwsSecurityService<HubRegionReport> = {
  service: SECURITY_HUB_SERVICE_ID,
  setting: "security_hub",
  label: "Security Hub",
  offDetail: "AWS Security Hub is switched off, so its findings are not read.",
  regions: hubRegions,
  wasRead: wasHubRead,
  why,
};
