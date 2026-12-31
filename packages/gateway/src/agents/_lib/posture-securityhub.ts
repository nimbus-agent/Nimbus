// Security Hub's open findings as cloud risks of `nimbus posture`. Local index only.

import type { Database } from "bun:sqlite";

import { SEVERITY_RANK } from "../../security/findings/finding-query.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import { awsAccounts } from "./posture-aws-accounts.ts";
import { metaOf, text } from "./posture-sources.ts";
import type { PostureFinding, PostureScope } from "./posture-types.ts";

type Row = {
  readonly item_id: string;
  readonly severity: FindingSeverity;
  readonly first_seen: number;
  readonly dedupe_key: string | null;
  readonly title: string;
  readonly metadata: string | null;
};

/** One check on one resource counts once, however many standards ask for it: the worst of them. */
function onePerCheck(rows: readonly Row[]): readonly Row[] {
  const kept = new Map<string, Row>();
  for (const row of rows) {
    const key = row.dedupe_key ?? row.item_id;
    const other = kept.get(key);
    if (other === undefined || SEVERITY_RANK[row.severity] > SEVERITY_RANK[other.severity]) {
      kept.set(key, row);
    }
  }
  return [...kept.values()];
}

// lane-census: scope=finding service=securityhub
function findingOf(row: Row, account: string): PostureFinding {
  const metadata = metaOf(row.metadata);
  return {
    lane: "cloud",
    source: "securityhub",
    id: row.item_id,
    title: row.title,
    severity: row.severity,
    firstSeen: row.first_seen,
    resource: text(metadata, "resource_name") ?? "resource not named",
    place: `${account}, ${text(metadata, "region") ?? "Region not known"}`,
    wizType: null,
    knownExploit: metadata["exploit_available"] === true,
    businessImpact: null,
    serviceTag: text(metadata, "resource_service"),
    repo: null,
  };
}

export function readHubFindings(
  db: Database,
  scope: PostureScope,
): { readonly findings: PostureFinding[]; readonly unplaced: number; readonly stored: number } {
  if (scope.cloud === "none") return { findings: [], unplaced: 0, stored: 0 };
  const rows = onePerCheck(
    db
      .query<Row, []>(
        `SELECT f.item_id, f.severity, f.first_seen, f.dedupe_key, i.title, i.metadata
           FROM security_finding f JOIN item i ON i.id = f.item_id
          WHERE f.source = 'securityhub' AND f.status = 'open' ORDER BY f.item_id`,
      )
      .all(),
  );
  const accounts = awsAccounts(db, scope.cloud);
  const findings: PostureFinding[] = [];
  let unplaced = 0;
  for (const row of rows) {
    const id = text(metaOf(row.metadata), "account_id");
    const where = accounts.match(id);
    if (where === "unplaced") unplaced += 1;
    if (where === "in") findings.push(findingOf(row, accounts.nameOf(id)));
  }
  return { findings, unplaced, stored: rows.length };
}
