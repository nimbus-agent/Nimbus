/** What a glossary pass is handed and what it reports. */

import type { ManualSkip } from "../../config/nimbus-toml-glossary-terms.ts";
import type { SourceMapping } from "../../sources/source-mapping.ts";
import type { ConsolidatorLlm } from "../glossary-consolidate.ts";
import type { GlossaryPassProgress } from "../glossary-types.ts";

export type GlossaryPassOptions = {
  maxNewTermsPerPass: number;
  statsRecheckPerPass: number;
  /** Skip re-verifying terms checked more recently than this. */
  statsRecheckCooldownMs: number;
  minDocFreq: number;
  consolidateTimeoutMs: number;
  /** Base for the exponential retry backoff that prevents queue starvation. */
  retryBaseCooldownMs: number;
  llm?: ConsolidatorLlm;
  nowMs: number;
  signal?: AbortSignal;
  /** Per-term progress, for on-demand passes driven by `nimbus glossary --refresh`. */
  onProgress?: (p: GlossaryPassProgress) => void;
  /**
   * Config directory holding `nimbus.toml`, re-read EVERY pass so
   * `nimbus glossary --refresh` applies an edit without a gateway restart.
   * `assemble.ts` loads the numeric `[glossary]` knobs once at startup, but
   * authored content is what a user actively edits.
   *
   * Optional: a pass without it (tests, a degraded boot) reads no config, and
   * `applyManualTerms` treats that as `loaded: false` — inert, never a
   * desired-state wipe.
   */
  configDir?: string;
  /**
   * The effective source mapping this run mines (`sources/source-mapping.ts`). Required: the
   * production caller resolves it from the layered config at the start of EVERY run, so a pack
   * install or an owner edit applies without a restart.
   */
  mapping: SourceMapping;
  /**
   * The mapping as it stands NOW, re-read by catch-up between batches so a type that leaves the
   * mapping mid-run stops. Defaults to `() => mapping`; a test injects one that changes.
   */
  mappingAt?: () => SourceMapping;
};

export type GlossaryPassSummary = {
  scanned: number;
  discovered: number;
  consolidated: number;
  vetoed: number;
  retried: number;
  demoted: number;
  aborted: boolean;
  /** Snippet definitions re-consolidated by the model this pass. */
  upgraded: number;
  /** Previously-consolidated snippet terms the model rejected — they LEFT the glossary. */
  upgradesVetoed: number;
  /**
   * Upgrade vetoes only (never a first-time pending veto), capped at
   * `VETOED_TERMS_REPORTED`, so the CLI can name a bounded list of terms that
   * were visible yesterday and are gone today.
   */
  vetoedTerms: string[];
  /** An adapter was supplied (i.e. `[glossary].use_llm` is on and one was built). */
  llmConfigured: boolean;
  /** The model actually answered at least once — a definition or a veto. */
  llmProduced: boolean;
  /** Authored terms upserted from `[glossary.terms]` this pass. */
  manualAdded: number;
  /** Authored rows demoted because their config entry was removed. */
  manualRemoved: number;
  /** Config entries rejected by validation, for `--refresh` to report. */
  manualSkipped: ManualSkip[];
};
