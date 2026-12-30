import type { LocalIndex } from "../index/local-index.ts";
import { auditLogHasFederationJson, computeAuditRowHash, GENESIS_HASH } from "./audit-chain.ts";

/** Rows read per page while verifying; bounds memory, never the result. */
export const VERIFY_PAGE_ROWS = 1_000;

export type AuditVerifyOptions = {
  fromId: number;
  /**
   * Phase 10 IC4: stop after the row with this id (inclusive), so `nimbus audit replay` verifies only the range
   * it read. Absent: to the end of the table, exactly as before. A `toId` below `fromId` throws.
   */
  toId?: number;
};

export type AuditVerifyResult = {
  /** False with a break AND with a gap: neither proves that the log is whole. */
  ok: boolean;
  verifiedRows: number;
  lastVerifiedId: number;
  firstBreakAtId?: number;
  /**
   * The entries `nimbus db repair` wrote without their hashes (up to 12.27.0). The writer began a new chain after each,
   * so the check goes on behind it. Whether entries are missing at such a place cannot be proved. Absent without one.
   */
  gaps?: number[];
  reason?: string;
};

type AuditVerifyRow = {
  id: number;
  action_type: string;
  hitl_status: string;
  action_json: string;
  timestamp: number;
  row_hash: string | null;
  prev_hash: string | null;
  federation_json?: string | null;
};

/** Only this one known fault: any other row without its hashes is a break. */
function isRepairGap(r: AuditVerifyRow): boolean {
  return r.action_type === "db.repair" && r.row_hash === null && r.prev_hash === null;
}

/** Which hash of the row does not fit behind `prev`, if one does not. */
function brokenHash(r: AuditVerifyRow, prev: string): "prev_hash" | "row_hash" | undefined {
  if (r.prev_hash !== prev) return "prev_hash";
  const expected = computeAuditRowHash({
    prevHash: prev,
    actionType: r.action_type,
    hitlStatus: r.hitl_status,
    actionJson: r.action_json,
    timestamp: r.timestamp,
    federationJson: r.federation_json ?? null,
  });
  return expected === r.row_hash ? undefined : "row_hash";
}

function gapReason(gaps: readonly number[]): string {
  const [first] = gaps;
  return gaps.length === 1
    ? `row ${String(first)} was written by db repair without a checksum`
    : `${String(gaps.length)} rows, the first is ${String(first)}, were written by db repair without a checksum`;
}

/** The hash the walk after `fromId` starts from. */
function anchorHash(idx: LocalIndex, fromId: number): string {
  if (fromId <= 0) return GENESIS_HASH;
  const row = idx.rawDb.query(`SELECT row_hash FROM audit_log WHERE id = ?`).get(fromId) as {
    row_hash: string | null;
  } | null;
  return row?.row_hash ?? GENESIS_HASH;
}

export function verifyAuditChain(idx: LocalIndex, opts: AuditVerifyOptions): AuditVerifyResult {
  // `federation_json` is a V33 column; SELECT it only when present so verification works on a
  // pre-V33 audit_log too (the fragment is a fixed literal — no caller data, I9-clean). A row
  // without the column reconstructs with federationJson = null, i.e. the legacy hash.
  const fedColumn = auditLogHasFederationJson(idx.rawDb) ? ", federation_json" : "";
  const fromId = Math.max(0, Math.floor(opts.fromId));
  const toId = opts.toId === undefined ? Number.MAX_SAFE_INTEGER : Math.floor(opts.toId);
  if (toId < fromId) throw new RangeError("verifyAuditChain: toId is below fromId");
  // Read in id-ordered pages so memory is bounded by one page, not by the table; the walk, its
  // result and its first-break id are the same as one read of every row.
  const page = idx.rawDb.query<AuditVerifyRow, [number, number, number]>(
    `SELECT id, action_type, hitl_status, action_json, timestamp, row_hash, prev_hash${fedColumn}
       FROM audit_log WHERE id > ? AND id <= ? ORDER BY id ASC LIMIT ?`,
  );

  let prev = anchorHash(idx, opts.fromId);
  let verified = 0;
  let lastId = opts.fromId;
  const gaps: number[] = [];
  const result = (breakAt?: { id: number; hash: string }): AuditVerifyResult => {
    const base = {
      ok: breakAt === undefined && gaps.length === 0,
      verifiedRows: verified,
      lastVerifiedId: lastId,
      ...(gaps.length === 0 ? {} : { gaps, reason: gapReason(gaps) }),
    };
    if (breakAt === undefined) return base;
    const { id, hash } = breakAt;
    return { ...base, firstBreakAtId: id, reason: `${hash} mismatch at id ${String(id)}` };
  };

  let after = fromId;
  for (;;) {
    const rows = page.all(after, toId, VERIFY_PAGE_ROWS);
    for (const r of rows) {
      after = r.id;
      if (isRepairGap(r)) {
        gaps.push(r.id);
        prev = GENESIS_HASH;
        continue;
      }
      const hash = brokenHash(r, prev);
      if (hash !== undefined) return result({ id: r.id, hash });
      prev = r.row_hash ?? GENESIS_HASH;
      verified += 1;
      lastId = r.id;
    }
    if (rows.length < VERIFY_PAGE_ROWS) break;
  }
  return result();
}
