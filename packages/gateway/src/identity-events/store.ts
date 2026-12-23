/**
 * The one writer and the one reader of `identity_event` (I73, static D59). Nothing is written once the run's signal is aborted or
 * the rows were erased since the store was opened: they must not come back.
 */
import type { Database } from "bun:sqlite";
import { noteErasure, watchErasure } from "../db/erasure-watch.ts";
import { dbRun, dbStmtRun } from "../db/write.ts";
import { findHoneytokensIn, redactHoneytokensIn } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";
import { IDENTITY_EVENT_KEEP_MS, IDENTITY_EVENT_SERVICE_ID, type IdentityEvent } from "./types.ts";

export interface IdentityEventStore {
  /** Stores what is not there yet of the organisation at `origin`, and returns how many that was. */
  save(events: readonly IdentityEvent[], origin: string): number;
  /**
   * Deletes the rows of every other organisation. A row stored before V125 names none: it is this one's when the
   * cursor is (`continues`), and goes when nothing says whose it is.
   */
  keepOnly(origin: string, continues: boolean): void;
}

/** Erases everything the sync stored when the service being removed is Okta. */
export function eraseIdentityEventsForService(db: Database, service: string): void {
  if (service !== IDENTITY_EVENT_SERVICE_ID) return;
  noteErasure(IDENTITY_EVENT_SERVICE_ID);
  dbRun(db, "DELETE FROM identity_event");
}

/** I69: a planted decoy typed as a user name, or used from elsewhere, is reported and not kept. */
function withoutDecoys(event: IdentityEvent): IdentityEvent {
  const ids = findHoneytokensIn(event);
  if (ids.length === 0) return event;
  reportHoneytokenHit(ids, "index", IDENTITY_EVENT_SERVICE_ID);
  return redactHoneytokensIn(event);
}

const flag = (value: boolean | null): number | null => (value === null ? null : Number(value));

export function identityEventStore(db: Database, signal: AbortSignal): IdentityEventStore {
  const assertNotErased = watchErasure(IDENTITY_EVENT_SERVICE_ID);
  const write = <T>(work: () => T): T => {
    signal.throwIfAborted();
    assertNotErased();
    return db.transaction(work)();
  };
  return {
    save: (events, origin) =>
      write(() => {
        const insert = db.prepare(
          `INSERT OR IGNORE INTO identity_event (
             uuid, published, event_type, result, reason, severity, actor_id, actor_type, actor_login,
             ip, country, as_org, is_proxy, threat_suspected, target_ids, target_types, origin
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        try {
          let added = 0;
          for (const e of events.map(withoutDecoys)) {
            added += dbStmtRun(
              insert,
              e.uuid,
              e.published,
              e.eventType,
              e.result,
              e.reason,
              e.severity,
              e.actorId,
              e.actorType,
              e.actorLogin,
              e.ip,
              e.country,
              e.asOrg,
              flag(e.isProxy),
              flag(e.threatSuspected),
              JSON.stringify(e.targetIds),
              JSON.stringify(e.targetTypes),
              origin,
            ).changes;
          }
          return added;
        } finally {
          insert.finalize();
        }
      }),
    keepOnly: (origin, continues) => {
      write(() => {
        if (continues) {
          dbRun(db, "UPDATE identity_event SET origin = ? WHERE origin IS NULL", [origin]);
        }
        dbRun(db, "DELETE FROM identity_event WHERE origin IS NOT ?", [origin]);
      });
    },
  };
}

const RETENTION_INTERVAL_MS = 3_600_000;

/**
 * Deletes the events older than 90 days, now and every hour. It does not wait for a sync: with Okta paused, its token
 * expired or its credentials gone, no sync succeeds and the rows would stay.
 */
export function startIdentityEventRetention(
  db: Database,
  onError: (err: unknown) => void,
  intervalMs = RETENTION_INTERVAL_MS,
): () => void {
  const pass = (): void => {
    try {
      dbRun(db, "DELETE FROM identity_event WHERE published < ?", [
        Date.now() - IDENTITY_EVENT_KEEP_MS,
      ]);
    } catch (err) {
      onError(err);
    }
  };
  pass();
  const timer = setInterval(pass, intervalMs);
  return () => clearInterval(timer);
}

interface Row {
  uuid: string;
  published: number;
  event_type: string;
  result: string | null;
  reason: string | null;
  severity: string | null;
  actor_id: string | null;
  actor_type: string | null;
  actor_login: string | null;
  ip: string | null;
  country: string | null;
  as_org: string | null;
  is_proxy: number | null;
  threat_suspected: number;
  target_ids: string;
  target_types: string;
}

function eventOf(r: Row): IdentityEvent {
  return {
    uuid: r.uuid,
    published: r.published,
    eventType: r.event_type,
    result: r.result,
    reason: r.reason,
    severity: r.severity,
    actorId: r.actor_id,
    actorType: r.actor_type,
    actorLogin: r.actor_login,
    ip: r.ip,
    country: r.country,
    asOrg: r.as_org,
    isProxy: r.is_proxy === null ? null : r.is_proxy === 1,
    threatSuspected: r.threat_suspected === 1,
    // Written by `save` above, as JSON arrays of strings.
    targetIds: JSON.parse(r.target_ids) as string[],
    targetTypes: JSON.parse(r.target_types) as string[],
  };
}

export function identityEventById(db: Database, uuid: string): IdentityEvent | null {
  const row = db.query("SELECT * FROM identity_event WHERE uuid = ?").get(uuid) as Row | null;
  return row === null ? null : eventOf(row);
}

/** The events of `[from, to]` that `wanted` picks, the oldest first. */
export function identityEventsBetween(
  db: Database,
  from: number,
  to: number,
  wanted: (event: IdentityEvent) => boolean,
): IdentityEvent[] {
  const rows = db
    .query("SELECT * FROM identity_event WHERE published BETWEEN ? AND ? ORDER BY published, uuid")
    .iterate(from, to) as IterableIterator<Row>;
  const out: IdentityEvent[] = [];
  for (const row of rows) {
    const event = eventOf(row);
    if (wanted(event)) out.push(event);
  }
  return out;
}
