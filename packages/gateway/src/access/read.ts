/** Reads the V123 tables. The brief and the watch use this alone: no AWS, no network. */

import type { Database } from "bun:sqlite";
import { dbDeferredTransaction } from "../db/write.ts";
import type {
  AccessRun,
  AccessState,
  PolicyEntry,
  Principal,
  PrincipalKind,
  StoredPolicy,
  SubjectState,
  UseRow,
} from "./types.ts";

interface RunRow {
  account: string;
  last_attempt_at: number;
  inventory_at: number | null;
  inventory_gap: string | null;
  reports_gap: string | null;
  held_back: number;
  untracked_regions: string;
  notice_at: number | null;
}

/** The account of the last run, or undefined before the first. */
export function readCurrentRun(db: Database): AccessRun | undefined {
  const r = db
    .query("SELECT * FROM access_run ORDER BY last_attempt_at DESC, account LIMIT 1")
    .get() as RunRow | null;
  return r === null
    ? undefined
    : {
        account: r.account,
        lastAttemptAt: r.last_attempt_at,
        inventoryAt: r.inventory_at,
        inventoryGap: r.inventory_gap,
        reportsGap: r.reports_gap,
        heldBack: r.held_back,
        untrackedRegions: JSON.parse(r.untracked_regions) as string[],
        noticeAt: r.notice_at,
      };
}

function groupBy<R, T>(
  rows: readonly R[],
  keyOf: (r: R) => string,
  toValue: (r: R) => T,
): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(keyOf(r));
    if (list === undefined) out.set(keyOf(r), [toValue(r)]);
    else list.push(toValue(r));
  }
  return out;
}

export function readPrincipals(db: Database, account: string): (Principal & { since: number })[] {
  const rows = db
    .query("SELECT * FROM access_principal WHERE account = ? ORDER BY arn")
    .all(account) as {
    arn: string;
    aws_id: string;
    kind: PrincipalKind;
    name: string;
    first_seen_at: number;
  }[];
  return rows.map((r) => ({
    arn: r.arn,
    awsId: r.aws_id,
    kind: r.kind,
    name: r.name,
    since: r.first_seen_at,
  }));
}

export interface AttachmentRow {
  readonly policy_key: string;
  readonly principal: string;
  readonly first_seen_at: number;
}

export function readAttachments(db: Database, account: string): AttachmentRow[] {
  return db
    .query("SELECT * FROM access_attachment WHERE account = ? ORDER BY principal")
    .all(account) as AttachmentRow[];
}

interface EntryRow {
  policy_key: string;
  statement: number;
  entry: string;
  not_resource: number;
  has_condition: number;
}

function readEntries(db: Database, account: string): Map<string, PolicyEntry[]> {
  const rows = db
    .query("SELECT * FROM access_entry WHERE account = ? ORDER BY policy_key, statement, entry")
    .all(account) as EntryRow[];
  return groupBy(
    rows,
    (r) => r.policy_key,
    (r) => ({
      statement: r.statement,
      entry: r.entry,
      notResource: r.not_resource === 1,
      hasCondition: r.has_condition === 1,
    }),
  );
}

interface PolicyRow {
  policy_key: string;
  aws_id: string;
  kind: "managed" | "inline";
  name: string;
  document_hash: string | null;
  hash_since: number;
  default_version: string | null;
  boundary_uses: number;
  holders_unclear: number;
  noticed_at: number | null;
}

export function readPolicies(db: Database, account: string): StoredPolicy[] {
  const entries = readEntries(db, account);
  const holders = groupBy(
    readAttachments(db, account),
    (a) => a.policy_key,
    (a) => a,
  );
  const rows = db
    .query("SELECT * FROM access_policy WHERE account = ? ORDER BY policy_key")
    .all(account) as PolicyRow[];
  return rows.map((r) => {
    const having = holders.get(r.policy_key) ?? [];
    return {
      key: r.policy_key,
      awsId: r.aws_id,
      kind: r.kind,
      name: r.name,
      documentHash: r.document_hash,
      hashSince: r.hash_since,
      noticedAt: r.noticed_at,
      defaultVersion: r.default_version,
      boundaryUses: r.boundary_uses,
      holdersUnclear: r.holders_unclear === 1,
      holders: having.map((h) => h.principal),
      newestHolderSince: having.reduce<number | null>(
        (newest, h) => Math.max(newest ?? 0, h.first_seen_at),
        null,
      ),
      entries: entries.get(r.policy_key) ?? [],
    };
  });
}

/** One moment of the current account, or undefined before the first run. */
export function readAccessState(db: Database): AccessState | undefined {
  // Deferred: it only reads.
  return dbDeferredTransaction(db, (): AccessState | undefined => {
    const run = readCurrentRun(db);
    if (run === undefined) return undefined;
    const subjects = db
      .query(
        "SELECT arn, last_attempt_at AS lastAttemptAt, report_at AS reportAt, gap FROM access_subject WHERE account = ?",
      )
      .all(run.account) as SubjectState[];
    const uses = db
      .query("SELECT * FROM access_use WHERE account = ? ORDER BY subject, service, action")
      .all(run.account) as {
      subject: string;
      service: string;
      action: string;
      last_used_at: number | null;
    }[];
    return {
      run,
      principals: readPrincipals(db, run.account),
      policies: readPolicies(db, run.account),
      subjects: new Map(subjects.map((s) => [s.arn, s])),
      uses: groupBy(
        uses,
        (u) => u.subject,
        (u): UseRow => ({ service: u.service, action: u.action, lastUsedAt: u.last_used_at }),
      ),
    };
  });
}
