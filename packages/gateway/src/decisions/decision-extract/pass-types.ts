/** What a decision pass is handed and what it reports. */

import type { SourceMapping } from "../../sources/source-mapping.ts";
import type { DecisionLlm } from "../decision-llm-adapter.ts";

export interface DecisionPassOptions {
  readonly nowMs: number;
  readonly useLlm: boolean;
  readonly maxLlmCalls: number;
  // No `minConfidence` here on purpose. Extraction stores every candidate with
  // its computed score and filters nothing; `[decisions].min_confidence` is a
  // READ-path floor applied in `agents/decisions.ts`, so changing it re-filters
  // an existing store instead of requiring a `--rebuild`.
  readonly retryCooldownMs: number;
  readonly llm?: DecisionLlm;
  /**
   * Rows per discovery batch. Production never sets this — it exists so a test
   * can prove the drain loop over 3 batches instead of seeding 15,001 rows.
   * Normalised like `maxLlmCalls`: a non-finite or <1 value falls back to
   * `SCAN_BATCH_LIMIT` rather than reaching SQL as a `LIMIT`.
   */
  readonly scanBatchLimit?: number;
  /** Test seam for `MAX_DISCOVERY_BATCHES`; same normalisation. */
  readonly maxDiscoveryBatches?: number;
  /**
   * The effective source mapping this run mines (`sources/source-mapping.ts`). Required: the
   * production caller resolves it from the layered config at the start of EVERY run, so a pack
   * install or an owner edit applies without a restart.
   */
  readonly mapping: SourceMapping;
  /**
   * The mapping as it stands NOW, re-read by catch-up between batches so a type that leaves the
   * mapping mid-run stops. Defaults to `() => mapping`; a test injects one that changes.
   */
  readonly mappingAt?: () => SourceMapping;
}

export interface DecisionPassSummary {
  readonly scanned: number;
  readonly discovered: number;
  readonly extracted: number;
  readonly vetoed: number;
  readonly upgraded: number;
  readonly failed: number;
  /**
   * Rows extracted via the snippet fallback because no local model was
   * available at call time (`extractDecision` returned `null`) — distinct
   * from `failed`, which means the model replied with unparseable output.
   */
  readonly noModel: number;
  /**
   * `false` when discovery stopped on the `MAX_DISCOVERY_BATCHES` safety bound
   * with items still behind the watermark. A capped scan that reports success
   * is the silent-truncation shape this feature already had to fix once in the
   * ADR query, so the truth is carried in the summary rather than inferred.
   * The next pass resumes from the persisted watermark, so the work is
   * deferred, never lost.
   */
  readonly discoveryComplete: boolean;
}
