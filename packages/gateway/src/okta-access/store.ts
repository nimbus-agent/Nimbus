/**
 * The one writer of the V125 tables (I74, static D60). A list replaces the one before it whole, in one transaction, and
 * nothing read is written once the run's signal is aborted or the rows were erased since the store was opened: they must not
 * come back.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { noteErasure, watchErasure } from "../db/erasure-watch.ts";
import { dbRun, dbStmtRun, escapeIdentifier } from "../db/write.ts";
import { findHoneytokensIn } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";
import { readOktaAccessRun } from "./read.ts";
import {
  OKTA_ACCESS_SERVICE_ID,
  type OktaAccessRun,
  type OktaApp,
  type OktaAssignment,
  type OktaUse,
} from "./types.ts";

const TABLES = ["okta_access_run", "okta_access_app", "okta_access_assignment"] as const;

function eraseAll(db: Database): void {
  for (const table of TABLES) dbRun(db, `DELETE FROM ${escapeIdentifier(table)}`);
}

/** Erases everything the sync stored, when the service being removed is Okta or the sync itself. */
export function eraseOktaAccessForService(db: Database, service: string): void {
  if (service !== OKTA_ACCESS_SERVICE_ID && service !== "okta") return;
  noteErasure(OKTA_ACCESS_SERVICE_ID);
  eraseAll(db);
}

/** One page of the log, and where the next one is. */
export interface OktaLogPage {
  readonly uses: readonly OktaUse[];
  readonly next: string;
  /** Set when a sign-in on the page could not be read: the log has no gap only from then on. */
  readonly coveredFrom: number | null;
}

export interface OktaAccessStore {
  /** The run row of this organisation. What another one left is erased. */
  begin(origin: string): OktaAccessRun;
  saveApps(apps: readonly OktaApp[], otherApps: number, now: number): void;
  appsFailed(gap: string): void;
  /** Whose assignments are asked next: not tried since `before`, the one tried longest ago first. */
  dueApps(before: number, limit: number): readonly string[];
  attempt(appId: string, now: number): void;
  saveAssignments(appId: string, assignments: readonly OktaAssignment[], now: number): void;
  /** The rows of the last good read stay, with their date. */
  assignmentsFailed(appId: string, gap: string): void;
  /** The log is read from now on; what was seen before counts no more. */
  startLog(now: number): void;
  saveLogPage(page: OktaLogPage): void;
  /** The end was reached: everything before `readTo` was read. */
  logEnded(readTo: number): void;
  logFailed(gap: string): void;
  /** The owner was told of the first unused assignments of these applications. */
  noticed(appIds: readonly string[], now: number): void;
}

function holdsDecoy(value: unknown): boolean {
  const ids = findHoneytokensIn(value);
  reportHoneytokenHit(ids, "index", OKTA_ACCESS_SERVICE_ID);
  return ids.length > 0;
}

/** Runs one statement for each row. */
function each(db: Database, sql: string, rows: readonly (readonly SQLQueryBindings[])[]): void {
  const statement = db.prepare(sql);
  try {
    for (const row of rows) dbStmtRun(statement, ...row);
  } finally {
    statement.finalize();
  }
}

function replaceApps(db: Database, apps: readonly OktaApp[]): void {
  const listed = new Set(apps.map((a) => a.appId));
  const gone = db
    .query<{ id: string }, []>("SELECT app_id AS id FROM okta_access_app")
    .all()
    .filter((a) => !listed.has(a.id));
  const held = new Set(apps.filter(holdsDecoy).map((a) => a.appId));
  const dropped = [...gone.map((a) => a.id), ...held].map((id) => [id]);
  each(db, "DELETE FROM okta_access_assignment WHERE app_id = ?", dropped);
  each(
    db,
    "DELETE FROM okta_access_app WHERE app_id = ?",
    gone.map((a) => [a.id]),
  );
  // An empty label is the mark of a label that holds a decoy. One held back for a name in it stays
  // so until its list is read again without one.
  each(
    db,
    `INSERT INTO okta_access_app (app_id, label, mode, held_back) VALUES (?, ?, ?, ?)
     ON CONFLICT (app_id) DO UPDATE SET
       label = excluded.label, mode = excluded.mode, held_back = MAX(held_back, excluded.held_back)`,
    apps.map((a) => [a.appId, held.has(a.appId) ? "" : a.label, a.mode, Number(held.has(a.appId))]),
  );
}

function replaceAssignments(
  db: Database,
  appId: string,
  assignments: readonly OktaAssignment[],
  now: number,
): void {
  const app = db
    .query<{ label: string }, [string]>("SELECT label FROM okta_access_app WHERE app_id = ?")
    .get(appId);
  if (app === null) return;
  const held = holdsDecoy(assignments) || app.label === "";
  const before = new Map(
    db
      .query<{ user_id: string; first_seen_at: number; last_used_on: number | null }, [string]>(
        `SELECT user_id, first_seen_at, last_used_on FROM okta_access_assignment
         WHERE app_id = ?`,
      )
      .all(appId)
      .map((row) => [row.user_id, row]),
  );
  dbRun(db, "DELETE FROM okta_access_assignment WHERE app_id = ?", [appId]);
  each(
    db,
    `INSERT INTO okta_access_assignment
       (app_id, user_id, user_name, scope, status, created_at, first_seen_at, last_used_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    (held ? [] : assignments).map((a) => {
      const was = before.get(a.userId);
      const since = was?.first_seen_at ?? now;
      const used = was?.last_used_on ?? null;
      return [appId, a.userId, a.userName, a.scope, a.status, a.createdAt, since, used];
    }),
  );
  dbRun(
    db,
    "UPDATE okta_access_app SET assigned_at = ?, gap = NULL, held_back = ? WHERE app_id = ?",
    [now, Number(held), appId],
  );
}

function saveUses(db: Database, uses: readonly OktaUse[]): void {
  // Only an assignment that is listed has a row: a sign-in of anybody else leaves nothing.
  each(
    db,
    `UPDATE okta_access_assignment SET last_used_on = MAX(COALESCE(last_used_on, 0), ?)
     WHERE app_id = ? AND user_id = ?`,
    uses.map((u) => [u.day, u.appId, u.userId]),
  );
  const last = uses.reduce((day, u) => Math.max(day, u.day), 0);
  if (last === 0) return;
  dbRun(db, "UPDATE okta_access_run SET sso_seen_on = MAX(COALESCE(sso_seen_on, 0), ?)", [last]);
}

export function oktaAccessStore(db: Database, signal: AbortSignal): OktaAccessStore {
  const assertNotErased = watchErasure(OKTA_ACCESS_SERVICE_ID);
  const writeUnlessErased = <T>(work: () => T): T => {
    assertNotErased();
    return db.transaction(work)();
  };
  const write = <T>(work: () => T): T => {
    signal.throwIfAborted();
    return writeUnlessErased(work);
  };
  const run = (sql: string, ...values: SQLQueryBindings[]): void =>
    write(() => {
      dbRun(db, sql, values);
    });
  return {
    begin: (origin) =>
      write(() => {
        const was = readOktaAccessRun(db);
        if (was?.origin === origin) return was;
        eraseAll(db);
        dbRun(db, "INSERT INTO okta_access_run (origin) VALUES (?)", [origin]);
        const made = readOktaAccessRun(db);
        if (made === undefined) throw new Error("okta: the run could not be stored");
        return made;
      }),
    saveApps: (apps, otherApps, now) =>
      write(() => {
        replaceApps(db, apps);
        dbRun(db, "UPDATE okta_access_run SET apps_at = ?, apps_gap = NULL, other_apps = ?", [
          now,
          otherApps,
        ]);
      }),
    appsFailed: (gap) => run("UPDATE okta_access_run SET apps_gap = ?", gap),
    dueApps: (before, limit) =>
      db
        .query<{ id: string }, [number, number]>(
          `SELECT app_id AS id FROM okta_access_app
           WHERE last_attempt_at IS NULL OR last_attempt_at <= ?
           ORDER BY last_attempt_at, app_id LIMIT ?`,
        )
        .all(before, limit)
        .map((a) => a.id),
    attempt: (appId, now) =>
      run("UPDATE okta_access_app SET last_attempt_at = ? WHERE app_id = ?", now, appId),
    saveAssignments: (appId, assignments, now) =>
      write(() => replaceAssignments(db, appId, assignments, now)),
    assignmentsFailed: (appId, gap) =>
      run("UPDATE okta_access_app SET gap = ? WHERE app_id = ?", gap, appId),
    startLog: (now) =>
      run(
        `UPDATE okta_access_run SET log_next = NULL, log_read_to = ?, covered_from = ?,
           sso_seen_on = NULL, log_gap = NULL`,
        now,
        now,
      ),
    saveLogPage: ({ uses, next, coveredFrom }) =>
      write(() => {
        saveUses(db, uses);
        dbRun(
          db,
          "UPDATE okta_access_run SET log_next = ?, covered_from = COALESCE(?, covered_from)",
          [next, coveredFrom],
        );
      }),
    logEnded: (readTo) => run("UPDATE okta_access_run SET log_read_to = ?, log_gap = NULL", readTo),
    logFailed: (gap) => run("UPDATE okta_access_run SET log_gap = ?", gap),
    noticed: (appIds, now) =>
      // The notification was shown, so this is true even when a stop came meanwhile.
      writeUnlessErased(() => {
        each(
          db,
          "UPDATE okta_access_app SET noticed_at = ? WHERE app_id = ?",
          appIds.map((id) => [now, id]),
        );
        dbRun(db, "UPDATE okta_access_run SET notice_at = ?", [now]);
      }),
  };
}
