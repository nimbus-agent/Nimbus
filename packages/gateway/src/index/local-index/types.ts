/** The public shapes `LocalIndex` takes and returns. Types only. */
import type { NimbusItem } from "@nimbus-dev/sdk";
import type { DualVectorsOutcome } from "../../embedding/embedding-readiness.ts";
import type { BackfillPassProgress } from "../search-retrieval.ts";

/**
 * A `NimbusItem` plus the index primary key (`service:external_id`).
 *
 * `rowToItem` sets `id` to the bare `external_id`, which is NOT unique across
 * services, so list consumers need the composite key for stable identity.
 * Mirrors how `RankedIndexItem` exposes `indexPrimaryKey`.
 */
export type IndexedItem = NimbusItem & { indexPrimaryKey: string };

export type SearchRankOptions = {
  nowMs?: number;
  searchServicePriority?: ReadonlyMap<string, number>;
  candidateLimit?: number;
};

export type AuditEntry = {
  id: number;
  actionType: string;
  hitlStatus: "approved" | "rejected" | "not_required" | "standing_approved";
  actionJson: string;
  timestamp: number;
};

export type SemanticSearchDeps = {
  model: string;
  embedQuery: (text: string) => Promise<Float32Array | null>;
  /**
   * The query vectors AND, when there are none, the temporary reason why (`warming` /
   * `timeout`). Never the bare vectors: a degrade that drops its reason is how a keyword-only
   * result came to be reported as complete.
   */
  embedQueryDualOutcome: (text: string) => Promise<DualVectorsOutcome>;
  /** The running background embedding pass, or `null` when none is running. O(1). */
  activeBackfillPass: () => BackfillPassProgress | null;
};

export type LocalIndexOptions = {
  scheduleItemEmbedding?: (itemId: string) => void;
  semanticSearch?: SemanticSearchDeps;
};

export interface LanPeerRow {
  peer_id: string;
  peer_pubkey: Uint8Array;
  direction: "inbound" | "outbound";
  host_ip: string | null;
  host_port: number | null;
  display_name: string | null;
  write_allowed: number;
  paired_at: string;
  last_seen_at: string | null;
  /** 1 = the old static-box wire, 2 = a Noise IK session completed once (V95; the downgrade ratchet). */
  proto_version: number;
}
