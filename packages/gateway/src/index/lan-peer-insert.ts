import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";

export interface LanPeerInsert {
  peerId: string;
  peerPubkey: Uint8Array;
  direction: "inbound" | "outbound";
  hostIp?: string;
  hostPort?: number;
  displayName?: string;
  /**
   * D-FS-17: 2 for a peer made by an `XXpsk0` pairing. Absent for the legacy `pair` frame, whose
   * insert leaves the column at its default (1) and never touches an existing row's value; a
   * present value raises it with `MAX`, so a re-pairing can never lower it.
   */
  protoVersion?: 1 | 2;
}

const UPSERT = `ON CONFLICT(peer_pubkey) DO UPDATE SET
         host_ip = excluded.host_ip,
         host_port = excluded.host_port,
         display_name = excluded.display_name,
         direction = excluded.direction,
         paired_at = excluded.paired_at`;

/** Inserts or refreshes a `lan_peers` row (`LocalIndex.addLanPeer`). */
export function insertLanPeer(db: Database, params: LanPeerInsert): void {
  const values = [
    params.peerId,
    Buffer.from(params.peerPubkey),
    params.direction,
    params.hostIp ?? null,
    params.hostPort ?? null,
    params.displayName ?? null,
    new Date().toISOString(),
  ];
  if (params.protoVersion === undefined) {
    dbRun(
      db,
      `INSERT INTO lan_peers (peer_id, peer_pubkey, direction, host_ip, host_port, display_name, write_allowed, paired_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ${UPSERT}`,
      values,
    );
    return;
  }
  dbRun(
    db,
    `INSERT INTO lan_peers (peer_id, peer_pubkey, direction, host_ip, host_port, display_name, write_allowed, paired_at, proto_version)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
       ${UPSERT},
         proto_version = MAX(proto_version, excluded.proto_version)`,
    [...values, params.protoVersion],
  );
}

/** A peer can call many times a second; its last contact is written at most this often. */
const SEEN_EVERY_MS = 60_000;

/**
 * Notes that a session with this peer completed its handshake (`LocalIndex.noteLanPeerSeen`). For the
 * status page only, so it never throws: a database that cannot be written must not end the session.
 */
export function noteLanPeerSeen(db: Database, pubkey: Uint8Array, nowMs: number): void {
  try {
    const key = Buffer.from(pubkey);
    const row = db
      .query(`SELECT last_seen_at AS at FROM lan_peers WHERE peer_pubkey = ?`)
      .get(key) as { at: string | null } | null;
    if (row === null) return;
    const age = row.at === null ? Number.NaN : nowMs - Date.parse(row.at);
    // A time in the future (the clock was set back) is replaced, not waited for.
    if (age >= 0 && age < SEEN_EVERY_MS) return;
    dbRun(db, `UPDATE lan_peers SET last_seen_at = ? WHERE peer_pubkey = ?`, [
      new Date(nowMs).toISOString(),
      key,
    ]);
  } catch {
    // The next session writes it.
  }
}

/** Deletes one peer's `lan_peers` row and the namespaces it advertised (`LocalIndex.removeLanPeer`). */
export function removeLanPeerRows(db: Database, peerId: string): void {
  if (typeof peerId !== "string" || peerId === "") {
    throw new Error("removeLanPeerRows: a non-empty peerId is required (use removeAllLanPeerRows)");
  }
  dbRun(db, `DELETE FROM lan_peers WHERE peer_id = ?`, [peerId]);
  dbRun(db, `DELETE FROM federation_known_namespaces WHERE peer_id = ?`, [peerId]);
}

/** Deletes every `lan_peers` row and known namespace (`LocalIndex.removeAllLanPeers`); returns the peer count. */
export function removeAllLanPeerRows(db: Database): number {
  const n = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM lan_peers`).get()?.n ?? 0;
  dbRun(db, `DELETE FROM lan_peers`, []);
  dbRun(db, `DELETE FROM federation_known_namespaces`, []);
  return n;
}

/** Sets `write_allowed` on an inbound peer (`LocalIndex.grantLanWrite` / `revokeLanWrite`). */
export function setLanWrite(db: Database, peerId: string, allowed: 0 | 1): void {
  dbRun(db, `UPDATE lan_peers SET write_allowed = ? WHERE peer_id = ? AND direction = 'inbound'`, [
    allowed,
    peerId,
  ]);
}
