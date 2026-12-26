/**
 * The one writer of the V123 tables (static D58). An inventory or a report replaces the one before
 * it whole, in one transaction, and nothing read is written once the run's signal is aborted or the
 * rows were erased since the store was opened: they must not come back.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { noteErasure, watchErasure } from "../db/erasure-watch.ts";
import { dbRun, dbStmtRun, dbTransaction, escapeIdentifier } from "../db/write.ts";
import { constantTimeStringEqual } from "../util/timing-safe-compare.ts";
import { readAttachments, readPolicies, readPrincipals } from "./read.ts";
import {
  ACCESS_SERVICE_ID,
  type Inventory,
  type PolicyEntry,
  type Principal,
  reportSubjectOf,
  type StoredPolicy,
  type UseRow,
} from "./types.ts";
import { DAY_MS, exclusionOf } from "./unused.ts";

const TABLES = [
  "access_run",
  "access_principal",
  "access_policy",
  "access_attachment",
  "access_entry",
  "access_subject",
  "access_use",
] as const;
/** The rows of an account that was not read for this long are deleted, unless it is the current one. */
const KEEP_OTHER_ACCOUNT_MS = 7 * DAY_MS;
/**
 * After a longer time without a whole inventory every date starts again: a grant could have been
 * taken away and given back meanwhile. A computer that is off for a weekend keeps its dates.
 */
const MAX_UNWATCHED_MS = 7 * DAY_MS;

const cleared = (table: (typeof TABLES)[number]): string =>
  `DELETE FROM ${escapeIdentifier(table)}`;

function insertAll(
  db: Database,
  table: (typeof TABLES)[number],
  columns: readonly string[],
  rows: readonly (readonly SQLQueryBindings[])[],
): void {
  const marks = columns.map(() => "?").join(", ");
  const statement = db.prepare(
    `INSERT INTO ${escapeIdentifier(table)} (${columns.map(escapeIdentifier).join(", ")}) VALUES (${marks})`,
  );
  try {
    for (const row of rows) dbStmtRun(statement, ...row);
  } finally {
    statement.finalize();
  }
}

/** Erases everything the sync stored, when the service being removed is AWS or the sync itself. */
export function eraseAccessReviewForService(db: Database, service: string): void {
  if (service !== ACCESS_SERVICE_ID && service !== "aws") return;
  noteErasure(ACCESS_SERVICE_ID);
  for (const table of TABLES) dbRun(db, cleared(table));
}

export interface ReportSubject {
  readonly arn: string;
  /** Every entry its report is asked for. */
  readonly entries: readonly PolicyEntry[];
}

export interface AccessStore {
  begin(account: string, now: number): void;
  saveInventory(account: string, inventory: Inventory, heldBack: number, now: number): void;
  inventoryFailed(account: string, gap: string): void;
  /** Whose use is asked next, the one tried longest ago first. */
  subjects(account: string, limit: number): readonly ReportSubject[];
  attempt(account: string, arn: string, now: number): void;
  saveReport(account: string, arn: string, rows: readonly UseRow[], reportAt: number): void;
  /** The rows of the last good report stay, with their date. */
  reportFailed(account: string, arn: string, gap: string): void;
  reportsEnded(account: string, gap: string | null): void;
  /** The owner was told of the first unused entries of these policies. */
  noticed(account: string, policies: readonly string[], now: number): void;
}

interface Before {
  /** Whether the dates still count: a recent whole inventory, and no Region on that IAM does not track. */
  readonly watched: boolean;
  readonly principals: ReadonlyMap<string, Principal & { since: number }>;
  readonly policies: ReadonlyMap<string, StoredPolicy>;
  readonly attachments: ReadonlyMap<string, number>;
}

const attachmentKey = (policy: string, principal: string): string => `${policy} ${principal}`;

function readBefore(db: Database, account: string, now: number): Before {
  const last = db
    .query(
      "SELECT inventory_at AS at, untracked_regions AS regions FROM access_run WHERE account = ?",
    )
    .get(account) as { at: number | null; regions: string } | null;
  return {
    watched:
      last !== null &&
      last.at !== null &&
      now - last.at <= MAX_UNWATCHED_MS &&
      last.regions === "[]",
    principals: new Map(readPrincipals(db, account).map((p) => [p.arn, p])),
    policies: new Map(readPolicies(db, account).map((p) => [p.key, p])),
    attachments: new Map(
      readAttachments(db, account).map((a) => [
        attachmentKey(a.policy_key, a.principal),
        a.first_seen_at,
      ]),
    ),
  };
}

const sameHash = (a: string | null | undefined, b: string | null): boolean =>
  typeof a === "string" && b !== null ? constantTimeStringEqual(a, b) : a === b;

function replaceInventory(
  db: Database,
  account: string,
  { principals, policies }: Inventory,
  now: number,
): void {
  const before = readBefore(db, account, now);
  const idOf = new Map(principals.map((p) => [p.arn, p.awsId]));
  const samePrincipal = (arn: string): boolean =>
    before.principals.get(arn)?.awsId === idOf.get(arn);
  const samePolicy = (key: string, awsId: string): boolean =>
    before.policies.get(key)?.awsId === awsId;
  const hashSince = (key: string, awsId: string, hash: string | null): number => {
    const was = before.policies.get(key);
    return before.watched && samePolicy(key, awsId) && sameHash(was?.documentHash, hash)
      ? (was?.hashSince ?? now)
      : now;
  };
  const attachedSince = (key: string, awsId: string, principal: string): number =>
    before.watched && samePolicy(key, awsId) && samePrincipal(principal)
      ? (before.attachments.get(attachmentKey(key, principal)) ?? now)
      : now;

  for (const table of [
    "access_principal",
    "access_policy",
    "access_attachment",
    "access_entry",
  ] as const) {
    dbRun(db, `${cleared(table)} WHERE account = ?`, [account]);
  }
  insertAll(
    db,
    "access_principal",
    ["account", "arn", "aws_id", "kind", "name", "first_seen_at"],
    principals.map((p) => [
      account,
      p.arn,
      p.awsId,
      p.kind,
      p.name,
      samePrincipal(p.arn) ? (before.principals.get(p.arn)?.since ?? now) : now,
    ]),
  );
  insertAll(
    db,
    "access_policy",
    [
      "account",
      "policy_key",
      "aws_id",
      "kind",
      "name",
      "document_hash",
      "hash_since",
      "default_version",
      "boundary_uses",
      "holders_unclear",
      "noticed_at",
    ],
    policies.map((p) => [
      account,
      p.key,
      p.awsId,
      p.kind,
      p.name,
      p.documentHash,
      hashSince(p.key, p.awsId, p.documentHash),
      p.defaultVersion,
      p.boundaryUses,
      p.holdersUnclear ? 1 : 0,
      samePolicy(p.key, p.awsId) ? (before.policies.get(p.key)?.noticedAt ?? null) : null,
    ]),
  );
  insertAll(
    db,
    "access_attachment",
    ["account", "policy_key", "principal", "first_seen_at"],
    policies.flatMap((p) =>
      p.holders.map((h) => [account, p.key, h, attachedSince(p.key, p.awsId, h)]),
    ),
  );
  insertAll(
    db,
    "access_entry",
    ["account", "policy_key", "statement", "entry", "not_resource", "has_condition"],
    policies.flatMap((p) =>
      p.entries.map((e) => [
        account,
        p.key,
        e.statement,
        e.entry,
        e.notResource ? 1 : 0,
        e.hasCondition ? 1 : 0,
      ]),
    ),
  );
}

/** The use reports worth asking for: of every policy something could be found in. */
function subjectsOf({ principals, policies }: Inventory): ReadonlySet<string> {
  const known = new Map(principals.map((p) => [p.arn, p]));
  return new Set(
    policies
      .filter((p) => p.holders.length > 0 && p.entries.length > 0)
      .filter((p) => exclusionOf(p, known, []) === undefined)
      .map(reportSubjectOf),
  );
}

function replaceSubjects(db: Database, account: string, subjects: ReadonlySet<string>): void {
  const listed = JSON.stringify([...subjects]);
  dbRun(
    db,
    "DELETE FROM access_subject WHERE account = ? AND arn NOT IN (SELECT value FROM json_each(?))",
    [account, listed],
  );
  dbRun(
    db,
    "DELETE FROM access_use WHERE account = ? AND subject NOT IN (SELECT value FROM json_each(?))",
    [account, listed],
  );
  dbRun(
    db,
    "INSERT OR IGNORE INTO access_subject (account, arn) SELECT ?, value FROM json_each(?)",
    [account, listed],
  );
}

export function accessStore(db: Database, signal: AbortSignal): AccessStore {
  const assertNotErased = watchErasure(ACCESS_SERVICE_ID);
  const writeUnlessErased = (work: () => void): void => {
    assertNotErased();
    dbTransaction(db, work);
  };
  const write = (work: () => void): void => {
    signal.throwIfAborted();
    writeUnlessErased(work);
  };
  return {
    begin(account, now) {
      write(() => {
        dbRun(
          db,
          `INSERT INTO access_run (account, last_attempt_at) VALUES (?, ?)
           ON CONFLICT(account) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
          [account, now],
        );
        const old = db
          .query("SELECT account FROM access_run WHERE account <> ? AND last_attempt_at < ?")
          .all(account, now - KEEP_OTHER_ACCOUNT_MS) as { account: string }[];
        for (const table of TABLES) {
          for (const o of old) dbRun(db, `${cleared(table)} WHERE account = ?`, [o.account]);
        }
      });
    },
    saveInventory(account, inventory, heldBack, now) {
      write(() => {
        replaceInventory(db, account, inventory, now);
        replaceSubjects(db, account, subjectsOf(inventory));
        dbRun(
          db,
          `UPDATE access_run SET inventory_at = ?, inventory_gap = NULL, held_back = ?,
             untracked_regions = ? WHERE account = ?`,
          [now, heldBack, JSON.stringify(inventory.untrackedRegions), account],
        );
      });
    },
    inventoryFailed(account, gap) {
      write(() =>
        dbRun(db, "UPDATE access_run SET inventory_gap = ? WHERE account = ?", [gap, account]),
      );
    },
    subjects(account, limit) {
      const rows = db
        .query(
          `SELECT arn FROM access_subject WHERE account = ?
           ORDER BY last_attempt_at IS NOT NULL, last_attempt_at, arn LIMIT ?`,
        )
        .all(account, limit) as { arn: string }[];
      const entries = new Map<string, PolicyEntry[]>();
      for (const p of readPolicies(db, account)) {
        const subject = reportSubjectOf(p);
        entries.set(subject, [...(entries.get(subject) ?? []), ...p.entries]);
      }
      return rows.map(({ arn }) => ({ arn, entries: entries.get(arn) ?? [] }));
    },
    attempt(account, arn, now) {
      write(() =>
        dbRun(db, "UPDATE access_subject SET last_attempt_at = ? WHERE account = ? AND arn = ?", [
          now,
          account,
          arn,
        ]),
      );
    },
    saveReport(account, arn, rows, reportAt) {
      write(() => {
        dbRun(db, "DELETE FROM access_use WHERE account = ? AND subject = ?", [account, arn]);
        insertAll(
          db,
          "access_use",
          ["account", "subject", "service", "action", "last_used_at"],
          rows.map((r) => [account, arn, r.service, r.action, r.lastUsedAt]),
        );
        dbRun(
          db,
          "UPDATE access_subject SET report_at = ?, gap = NULL WHERE account = ? AND arn = ?",
          [reportAt, account, arn],
        );
      });
    },
    reportFailed(account, arn, gap) {
      write(() =>
        dbRun(db, "UPDATE access_subject SET gap = ? WHERE account = ? AND arn = ?", [
          gap,
          account,
          arn,
        ]),
      );
    },
    noticed(account, policies, now) {
      // The notification was shown, so this is true even when a stop came meanwhile.
      writeUnlessErased(() => {
        dbRun(
          db,
          "UPDATE access_policy SET noticed_at = ? WHERE account = ? AND policy_key IN (SELECT value FROM json_each(?))",
          [now, account, JSON.stringify(policies)],
        );
        dbRun(db, "UPDATE access_run SET notice_at = ? WHERE account = ?", [now, account]);
      });
    },
    reportsEnded(account, gap) {
      write(() =>
        dbRun(db, "UPDATE access_run SET reports_gap = ? WHERE account = ?", [gap, account]),
      );
    },
  };
}
