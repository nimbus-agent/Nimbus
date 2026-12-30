// GuardDuty's open threats as runtime risks of `nimbus posture`, and whose they are. Local index only.

import type { Database } from "bun:sqlite";

import { GUARDDUTY_SERVICE_ID, THREAT_TYPE } from "../../connectors/guardduty/threat-mapping.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { type CloudMatch, indexedAccounts, metaOf, text } from "./posture-sources.ts";
import type { PostureFinding, PostureScope } from "./posture-types.ts";

const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low"];

/** Account ids, each with the names Wiz gives it: GuardDuty knows no names. */
function accountNames(db: Database): ReadonlyMap<string, readonly string[]> {
  const names = new Map<string, string[]>();
  for (const { id, name } of indexedAccounts(db)) {
    if (id !== null && name !== null) names.set(id, [...(names.get(id) ?? []), name]);
  }
  return names;
}

/** `unplaced`: the target names a Wiz project, or an account by a name, and this threat's account has no known one. */
function matcher(
  cloud: PostureScope["cloud"],
): (id: string | null, names: readonly string[]) => CloudMatch {
  if (typeof cloud === "string") return () => (cloud === "all" ? "in" : "out");
  const fold = (s: string): string => (cloud.exact ? s : s.toLowerCase());
  const accounts = new Set(cloud.accounts.map(fold));
  const givenByName = cloud.accounts.some((a) => !/^\d{12}$/.test(a));
  return (id, names) => {
    if (id !== null && accounts.has(id)) return "in";
    if (names.some((n) => accounts.has(fold(n)))) return "in";
    const inDoubt = id === null || (givenByName && names.length === 0);
    return cloud.projects.length > 0 || inDoubt ? "unplaced" : "out";
  };
}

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
  const names = accountNames(db);
  const match = matcher(scope.cloud);
  for (const row of rows) {
    const threat = openThreat(row);
    if (threat === null) continue;
    stored += 1;
    const { account, region, finding } = threat;
    const called = names.get(account ?? "") ?? [];
    const where = match(account, called);
    if (where === "unplaced") unplaced += 1;
    if (where !== "in") continue;
    const owner = called[0] ?? account ?? "account not known";
    findings.push({ ...finding, place: `${owner}, ${region}` });
  }
  return { findings, unplaced, stored };
}
