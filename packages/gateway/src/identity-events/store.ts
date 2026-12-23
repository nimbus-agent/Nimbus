/**
 * The one writer of `identity_event` (I73, static D59). Nothing is written once the run's signal is aborted or
 * the rows were erased since the store was opened: they must not come back.
 */
import type { Database } from "bun:sqlite";
import { noteErasure, watchErasure } from "../db/erasure-watch.ts";
import { dbRun, dbStmtRun } from "../db/write.ts";
import { findHoneytokensIn, redactHoneytokensIn } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";
import { IDENTITY_EVENT_KEEP_MS, IDENTITY_EVENT_SERVICE_ID, type IdentityEvent } from "./types.ts";

export interface IdentityEventStore {
  /** Stores what is not there yet and returns how many that was. */
  save(events: readonly IdentityEvent[]): number;
  prune(now: number): void;
  /** For a change of organisation: the rows of the old one say nothing about the new one. */
  clear(): void;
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
    save: (events) =>
      write(() => {
        const insert = db.prepare(
          `INSERT OR IGNORE INTO identity_event (
             uuid, published, event_type, result, reason, severity, actor_id, actor_type, actor_login,
             ip, country, as_org, is_proxy, threat_suspected, target_ids, target_types
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
            ).changes;
          }
          return added;
        } finally {
          insert.finalize();
        }
      }),
    prune: (now) => {
      write(() =>
        dbRun(db, "DELETE FROM identity_event WHERE published < ?", [now - IDENTITY_EVENT_KEEP_MS]),
      );
    },
    clear: () => {
      write(() => dbRun(db, "DELETE FROM identity_event"));
    },
  };
}
