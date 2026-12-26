import type { Database } from "bun:sqlite";
import { hexToBytes } from "@noble/hashes/utils.js";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { dbRun, dbTransaction } from "../db/write.ts";
import type { HoneytokenKind, HoneytokenPart } from "./decoy.ts";
import type { RegisteredValue } from "./match.ts";
import type { HoneytokenSighting } from "./report.ts";

/** The honeytoken tables (V121). Hashes only: no decoy's value is ever stored. */

export interface HoneytokenRow {
  readonly id: string;
  readonly kind: HoneytokenKind;
  readonly file: string;
  readonly plantedAt: number;
  readonly lastSeenAt: number | null;
}

export interface HoneytokenAlertRow {
  readonly id: number;
  readonly honeytokenId: string;
  readonly kind: HoneytokenKind;
  readonly file: string;
  readonly place: string;
  readonly detail: string;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly count: number;
  readonly ackedAt: number | null;
}

export function insertHoneytoken(
  db: Database,
  token: {
    id: string;
    kind: HoneytokenKind;
    file: string;
    plantedAt: number;
    saltCheck: Uint8Array;
  },
  values: readonly { part: HoneytokenPart; hash: string }[],
): void {
  dbTransaction(db, () => {
    dbRun(
      db,
      "INSERT INTO honeytoken (id, kind, file, planted_at, salt_check) VALUES (?, ?, ?, ?, ?)",
      [token.id, token.kind, token.file, token.plantedAt, token.saltCheck],
    );
    for (const v of values) {
      dbRun(db, "INSERT INTO honeytoken_value (hash, honeytoken_id, part) VALUES (?, ?, ?)", [
        hexToBytes(v.hash),
        token.id,
        v.part,
      ]);
    }
  });
}

/** Undo of a plant whose file write failed: the decoy exists nowhere. */
export function deleteHoneytoken(db: Database, id: string): void {
  dbTransaction(db, () => {
    dbRun(db, "DELETE FROM honeytoken_value WHERE honeytoken_id = ?", [id]);
    dbRun(db, "DELETE FROM honeytoken WHERE id = ?", [id]);
  });
}

/** Forgets a decoy's values. Its row stays, so an old alert still says what was seen. */
export function retireHoneytoken(db: Database, id: string, now: number): void {
  dbTransaction(db, () => {
    dbRun(db, "DELETE FROM honeytoken_value WHERE honeytoken_id = ?", [id]);
    dbRun(db, "UPDATE honeytoken SET removed_at = ? WHERE id = ?", [now, id]);
  });
}

export function activeValues(db: Database): RegisteredValue[] {
  return db
    .query<{ hash: string; honeytokenId: string; part: HoneytokenPart }, []>(
      `SELECT lower(hex(v.hash)) AS hash, v.honeytoken_id AS honeytokenId, v.part AS part
         FROM honeytoken_value v JOIN honeytoken t ON t.id = v.honeytoken_id WHERE t.removed_at IS NULL`,
    )
    .all();
}

/** The salt check of every live decoy. */
export function saltChecks(db: Database): Uint8Array[] {
  return db
    .query<{ c: Uint8Array }, []>("SELECT salt_check AS c FROM honeytoken WHERE removed_at IS NULL")
    .all()
    .map((r) => r.c);
}

export function listHoneytokens(db: Database): HoneytokenRow[] {
  return db
    .query<HoneytokenRow, []>(
      `SELECT t.id, t.kind, t.file, t.planted_at AS plantedAt,
              (SELECT MAX(last_seen_at) FROM honeytoken_alert a WHERE a.honeytoken_id = t.id) AS lastSeenAt
         FROM honeytoken t WHERE t.removed_at IS NULL ORDER BY t.planted_at, t.id`,
    )
    .all();
}

const ALERT_COLUMNS = `SELECT a.id, a.honeytoken_id AS honeytokenId, t.kind, t.file, a.place, a.detail,
  a.first_seen_at AS firstSeenAt, a.last_seen_at AS lastSeenAt, a.count, a.acked_at AS ackedAt
  FROM honeytoken_alert a JOIN honeytoken t ON t.id = a.honeytoken_id`;

/** Newest first, at most 200. */
export function listHoneytokenAlerts(db: Database, includeAcked: boolean): HoneytokenAlertRow[] {
  const where = includeAcked ? "" : "WHERE a.acked_at IS NULL";
  return db
    .query<HoneytokenAlertRow, []>(
      `${ALERT_COLUMNS} ${where} ORDER BY a.last_seen_at DESC, a.id DESC LIMIT 200`,
    )
    .all();
}

export function getHoneytokenAlert(db: Database, id: number): HoneytokenAlertRow | undefined {
  return (
    db.query<HoneytokenAlertRow, [number]>(`${ALERT_COLUMNS} WHERE a.id = ?`).get(id) ?? undefined
  );
}

export function openHoneytokenAlertCount(db: Database): number {
  return (
    db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM honeytoken_alert WHERE acked_at IS NULL")
      .get()?.n ?? 0
  );
}

/** Ends an alert that still stands at the `count` the owner was shown; false when it does not. */
export function acknowledgeAlert(
  db: Database,
  alert: Pick<HoneytokenAlertRow, "id" | "count">,
  now: number,
): boolean {
  return (
    dbRun(
      db,
      "UPDATE honeytoken_alert SET acked_at = ? WHERE id = ? AND count = ? AND acked_at IS NULL",
      [now, alert.id, alert.count],
    ).changes === 1
  );
}

/** One audit row and one alert change per sighting, all or none. */
export function recordSightings(db: Database, sightings: readonly HoneytokenSighting[]): void {
  dbTransaction(db, () => {
    for (const s of sightings) {
      appendAuditEntry(db, {
        actionType: "honeytoken.hit",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({
          honeytoken: s.honeytokenId,
          place: s.place,
          detail: s.detail,
        }),
        timestamp: s.at,
      });
      dbRun(
        db,
        `INSERT INTO honeytoken_alert (honeytoken_id, place, detail, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(honeytoken_id, place, detail) WHERE acked_at IS NULL
         DO UPDATE SET last_seen_at = excluded.last_seen_at, count = count + 1`,
        [s.honeytokenId, s.place, s.detail, s.at, s.at],
      );
    }
  });
}
