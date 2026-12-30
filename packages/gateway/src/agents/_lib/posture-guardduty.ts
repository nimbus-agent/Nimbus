// GuardDuty's open threats as runtime risks of `nimbus posture`, and whose they are. Local index only.

import type { Database } from "bun:sqlite";

import { GUARDDUTY_SERVICE_ID, THREAT_TYPE } from "../../connectors/guardduty/threat-mapping.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { awsAccounts } from "./posture-aws-accounts.ts";
import { metaOf, text } from "./posture-sources.ts";
import type { PostureFinding, PostureScope } from "./posture-types.ts";

const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low"];

type Row = {
  readonly id: string;
  readonly title: string;
  readonly modified_at: number;
  readonly metadata: string | null;
};

type OpenThreat = {
  readonly account: string | null;
  readonly region: string;
  readonly finding: Omit<PostureFinding, "place">;
};

// lane-census: scope=threat service=guardduty
function openThreat(row: Row): OpenThreat | null {
  const metadata = metaOf(row.metadata);
  const severity = SEVERITIES.find((s) => s === metadata["severity"]);
  if (severity === undefined || metadata["state"] !== "open") return null;
  const firstSeen = metadata["first_seen_ms"];
  return {
    account: text(metadata, "account_id"),
    region: text(metadata, "region") ?? "Region not known",
    finding: {
      lane: "runtime",
      source: "guardduty",
      id: row.id,
      title: row.title,
      severity,
      firstSeen: typeof firstSeen === "number" ? firstSeen : row.modified_at,
      resource: text(metadata, "resource_name") ?? "resource not named",
      wizType: null,
      businessImpact: null,
      serviceTag: text(metadata, "resource_service"),
      repo: null,
    },
  };
}

export function readThreats(
  db: Database,
  scope: PostureScope,
): { readonly findings: PostureFinding[]; readonly unplaced: number; readonly stored: number } {
  const findings: PostureFinding[] = [];
  let unplaced = 0;
  let stored = 0;
  if (scope.cloud === "none") return { findings, unplaced, stored };
  const rows = db
    .query<Row, [string, string]>(
      "SELECT id, title, modified_at, metadata FROM item WHERE service = ? AND type = ?",
    )
    .all(GUARDDUTY_SERVICE_ID, THREAT_TYPE);
  const accounts = awsAccounts(db, scope.cloud);
  for (const row of rows) {
    const threat = openThreat(row);
    if (threat === null) continue;
    stored += 1;
    const { account, region, finding } = threat;
    const where = accounts.match(account);
    if (where === "unplaced") unplaced += 1;
    if (where !== "in") continue;
    findings.push({ ...finding, place: `${accounts.nameOf(account)}, ${region}` });
  }
  return { findings, unplaced, stored };
}
