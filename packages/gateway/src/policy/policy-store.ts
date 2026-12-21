import type { Database } from "bun:sqlite";
import { dbRun } from "../db/write.ts";
import type { PolicySource } from "./types.ts";

export interface PersistedPolicy {
  readonly toml: string;
  readonly sig: string;
  readonly org: string;
  readonly version: number;
  readonly issuedAt?: string;
  readonly fetchedAt: number;
  readonly source: PolicySource;
}

/** The `org_policy_state.source` column is plain TEXT (no CHECK). Validate against the
 * allowed set before trusting it; fail closed to "none" (ungoverned) on any unexpected value. */
function toPolicySource(value: string): PolicySource {
  return value === "anchor" || value === "peer" || value === "none" ? value : "none";
}

interface PolicyRow {
  toml: string;
  sig: string;
  org: string;
  version: number;
  issued_at: string | null;
  fetched_at: number;
  source: string;
}

/** The whole `policy_anchor_pin` row, for an exact restore after a failed rotation. */
export interface AnchorPinRow {
  readonly pubkey: string;
  readonly pinnedAt: number;
  readonly source: string;
  readonly frozen: boolean;
}

export class PolicyStore {
  constructor(private readonly db: Database) {}

  persist(p: PersistedPolicy): void {
    dbRun(
      this.db,
      `INSERT INTO org_policy_state (id, toml, sig, org, version, issued_at, fetched_at, source)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         toml = excluded.toml, sig = excluded.sig, org = excluded.org,
         version = excluded.version, issued_at = excluded.issued_at,
         fetched_at = excluded.fetched_at, source = excluded.source`,
      [p.toml, p.sig, p.org, p.version, p.issuedAt ?? null, p.fetchedAt, p.source],
    );
  }

  load(): PersistedPolicy | undefined {
    const row = this.db
      .query(
        "SELECT toml, sig, org, version, issued_at, fetched_at, source FROM org_policy_state WHERE id = 1",
      )
      .get() as PolicyRow | null;
    if (row === null) {
      return undefined;
    }
    return {
      toml: row.toml,
      sig: row.sig,
      org: row.org,
      version: row.version,
      ...(row.issued_at === null ? {} : { issuedAt: row.issued_at }),
      fetchedAt: row.fetched_at,
      source: toPolicySource(row.source),
    };
  }

  /** Pin (or re-pin) the anchor pubkey. A pin, new or replaced, is never frozen: re-pinning clears a freeze (V118). */
  pinAnchorPubkey(pubkey: string, source: "pairing" | "manual", nowMs: number): void {
    dbRun(
      this.db,
      `INSERT INTO policy_anchor_pin (id, pubkey, pinned_at, source, frozen) VALUES (1, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET pubkey = excluded.pubkey, pinned_at = excluded.pinned_at,
         source = excluded.source, frozen = 0`,
      [pubkey, nowMs, source],
    );
  }

  /**
   * Set or clear the freeze on the pinned anchor (`nimbus policy freeze`). Returns false, changing
   * nothing, when no anchor is pinned: there is nothing to freeze, and deleting or inventing a pin
   * is never the freeze (an empty pin boots ungoverned).
   */
  setFrozen(frozen: boolean): boolean {
    const r = dbRun(this.db, "UPDATE policy_anchor_pin SET frozen = ? WHERE id = 1", [
      frozen ? 1 : 0,
    ]);
    return r.changes > 0;
  }

  /** The pin row as stored, or undefined when nothing is pinned. */
  loadAnchorPin(): AnchorPinRow | undefined {
    const row = this.db
      .query("SELECT pubkey, pinned_at, source, frozen FROM policy_anchor_pin WHERE id = 1")
      .get() as { pubkey: string; pinned_at: number; source: string; frozen: number } | null;
    if (row === null) return undefined;
    return {
      pubkey: row.pubkey,
      pinnedAt: row.pinned_at,
      source: row.source,
      frozen: row.frozen === 1,
    };
  }

  /** Write back a row read by `loadAnchorPin`, every column as it was (rotation rollback only). */
  restoreAnchorPin(row: AnchorPinRow): void {
    dbRun(
      this.db,
      `INSERT INTO policy_anchor_pin (id, pubkey, pinned_at, source, frozen) VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET pubkey = excluded.pubkey, pinned_at = excluded.pinned_at,
         source = excluded.source, frozen = excluded.frozen`,
      [row.pubkey, row.pinnedAt, row.source, row.frozen ? 1 : 0],
    );
  }

  /** True while the pinned anchor is frozen: every policy ingestion path refuses an update. */
  isFrozen(): boolean {
    const row = this.db.query("SELECT frozen FROM policy_anchor_pin WHERE id = 1").get() as {
      frozen: number;
    } | null;
    return row?.frozen === 1;
  }

  getAnchorPubkey(): string | undefined {
    const row = this.db.query("SELECT pubkey FROM policy_anchor_pin WHERE id = 1").get() as {
      pubkey: string;
    } | null;
    return row?.pubkey;
  }
}
