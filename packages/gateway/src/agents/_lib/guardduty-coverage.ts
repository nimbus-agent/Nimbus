// What a report may say about Amazon GuardDuty (`aws-security-coverage.ts` holds the rules).

import {
  guarddutyRegions,
  type RegionReport,
  wasRead,
} from "../../connectors/guardduty/region-state.ts";
import { GUARDDUTY_SERVICE_ID } from "../../connectors/guardduty/threat-mapping.ts";
import type { AwsSecurityService } from "./aws-security-coverage.ts";

export type RegionNotRead = RegionReport;

const WHY: Readonly<Record<RegionReport["state"], string>> = {
  read: "read",
  cut: "it has more open threats than one read takes",
  unreadable: "Nimbus could not read some of its findings",
  not_read_yet: "not read yet",
  no_detector: "GuardDuty is not switched on there",
  not_allowed: "not allowed",
  failed: "failed",
  old: "last read more than two days ago",
};

export const GUARDDUTY: AwsSecurityService<RegionReport> = {
  service: GUARDDUTY_SERVICE_ID,
  setting: "guardduty",
  label: "GuardDuty",
  offDetail: "GuardDuty is switched off, so its threats are not read.",
  regions: guarddutyRegions,
  wasRead,
  why: (r) => WHY[r.state],
};
