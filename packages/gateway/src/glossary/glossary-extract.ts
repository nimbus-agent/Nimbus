import type { Database } from "bun:sqlite";

import {
  type GlossaryManualConfig,
  loadGlossaryManualFromConfigDir,
} from "../config/nimbus-toml-glossary-terms.ts";
import { dbTransaction } from "../db/write.ts";
import { consolidatePhase } from "./glossary-extract/consolidation-phase.ts";
import { discoverPhase, prepareSets } from "./glossary-extract/discovery.ts";
import type { GlossaryPassOptions, GlossaryPassSummary } from "./glossary-extract/pass-types.ts";
import { applyManualTerms } from "./glossary-manual.ts";
import { unprojectTerm } from "./glossary-project.ts";
import { clearGlossary, listAllKeys, listManualKeys } from "./glossary-store.ts";

export { GLOSSARY_CATCHUP_BATCHES, loadGlossaryCandidates } from "./glossary-extract/discovery.ts";
export type { GlossaryPassOptions, GlossaryPassSummary } from "./glossary-extract/pass-types.ts";

function readManualConfig(opts: GlossaryPassOptions): GlossaryManualConfig {
  return opts.configDir === undefined
    ? { loaded: false }
    : loadGlossaryManualFromConfigDir(opts.configDir);
}

export async function runGlossaryPass(
  db: Database,
  opts: GlossaryPassOptions,
): Promise<GlossaryPassSummary> {
  const llmConfigured = opts.llm !== undefined;
  // The authoring pre-pass runs FIRST, so `discoverPhase`'s `upsertCandidate`
  // refreshes an authored row's statistics in the same pass (its display_term
  // guard keeps the authored surface form).
  // Built once for the whole run, before anything projects (see `prepareSets`).
  const sets = prepareSets(db, opts);
  const m = applyManualTerms(db, readManualConfig(opts), { nowMs: opts.nowMs, sets });
  const manual = {
    manualAdded: m.added,
    manualRemoved: m.removed,
    manualSkipped: m.skipped,
  };
  const a = discoverPhase(db, opts, sets);
  if (opts.signal?.aborted === true) {
    return {
      ...a,
      ...manual,
      consolidated: 0,
      upgraded: 0,
      vetoed: 0,
      upgradesVetoed: 0,
      vetoedTerms: [],
      retried: 0,
      llmConfigured,
      llmProduced: false,
      aborted: true,
    };
  }
  const b = await consolidatePhase(db, opts, sets);
  return { ...a, ...manual, ...b, llmConfigured };
}

/**
 * Wipes every glossary row and projection, then re-mines from watermark zero.
 *
 * When the config IS readable, the unproject + truncate + authoring pre-pass
 * run in ONE transaction, so the state in which an authored term is absent is
 * never committed and therefore unobservable to any reader. Correctness comes
 * from the pre-pass being unconditional and model-free — authored rows need
 * no consolidation, so they never wait on the bounded per-pass budget.
 *
 * When the config is NOT readable and authored rows exist, that guarantee is
 * unavailable — there is nothing to re-read from — so this throws instead of
 * truncating. `applyManualTerms`'s `loaded:false` fail-safe only protects
 * `runGlossaryPass`, which never truncates; it cannot restore a row this
 * function already deleted.
 */
export async function rebuildGlossary(
  db: Database,
  opts: GlossaryPassOptions,
): Promise<GlossaryPassSummary> {
  const cfg = readManualConfig(opts);
  if (!cfg.loaded && listManualKeys(db).length > 0) {
    throw new Error("cannot rebuild: nimbus.toml is unreadable and authored terms would be lost");
  }
  let restored: ReturnType<typeof applyManualTerms> = { added: 0, removed: 0, skipped: [] };
  dbTransaction(db, () => {
    for (const key of listAllKeys(db)) unprojectTerm(db, key);
    clearGlossary(db);
    // Re-derived after the clear, which drops the catch-up rows: the authored terms are projected
    // against the same known set the pass below will use, never a pre-rebuild one.
    restored = applyManualTerms(db, cfg, { nowMs: opts.nowMs, sets: prepareSets(db, opts) });
  });

  // The pass below re-runs the pre-pass, which is idempotent: every authored
  // key is already present, so it upserts the same values and removes nothing.
  const summary = await runGlossaryPass(db, opts);
  return { ...summary, manualAdded: restored.added, manualRemoved: restored.removed };
}
