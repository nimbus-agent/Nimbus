import type { Database } from "bun:sqlite";
import { discoverPhase } from "./decision-extract/discovery.ts";
import {
  extractAsSnippet,
  type PassTally,
  runModelQueue,
} from "./decision-extract/extraction-queue.ts";
import type { DecisionPassOptions, DecisionPassSummary } from "./decision-extract/pass-types.ts";
import {
  clearDecisions,
  selectPendingByPriority,
  selectSnippetUpgrades,
} from "./decision-store.ts";

export {
  loadDecisionCandidates,
  MAX_DISCOVERY_BATCHES,
  SCAN_BATCH_LIMIT,
} from "./decision-extract/discovery.ts";
export type { DecisionPassOptions, DecisionPassSummary } from "./decision-extract/pass-types.ts";

/**
 * Per-pass work budget. `maxLlmCalls` reaches here from config/IPC, so a
 * non-finite or fractional value must be normalised BEFORE it becomes a SQL
 * `LIMIT` — both branches of `runDecisionPass` use this, not just the LLM one.
 */
function passBudget(maxLlmCalls: number): number {
  return Number.isFinite(maxLlmCalls) ? Math.max(0, Math.trunc(maxLlmCalls)) : 0;
}

/**
 * A CAP on upgrade slots per pass, mirroring `glossary`'s UPGRADE_RESERVE —
 * not a fixed carve-out of the budget. `runDecisionPass` over-fetches both the
 * pending and snippet-upgrade queues to the full per-pass budget, then hands
 * upgrades `min(UPGRADE_RESERVE, upgradeCandidates)` slots: it yields the rest
 * to pending when there are fewer real upgrade candidates than the cap (so a
 * reserve with no work to do never idles), and it absorbs the whole budget
 * when there are no pending candidates at all (so a pass with only upgrade
 * work outstanding still does something, even at `maxLlmCalls: 1`).
 */
export const UPGRADE_RESERVE = 5;

export async function runDecisionPass(
  db: Database,
  opts: DecisionPassOptions,
): Promise<DecisionPassSummary> {
  const { scanned, discovered, discoveryComplete } = discoverPhase(db, opts);

  const tally: PassTally = { extracted: 0, vetoed: 0, upgraded: 0, failed: 0, noModel: 0 };

  const cooldownBefore = opts.nowMs - opts.retryCooldownMs;

  if (opts.useLlm && opts.llm !== undefined) {
    const llm = opts.llm;
    // Adaptive allocation, not a static split: over-fetch BOTH queues at the
    // full budget, then let either absorb the other's slack. A static split
    // (e.g. `min(RESERVE, budget-1)` upgrade / remainder pending) wastes
    // slots in either corner — a reserve bigger than the real upgrade
    // backlog leaves slots idle instead of falling back to pending, and a
    // reserve computed before the pending backlog is known can starve
    // pending even when upgrades have nothing to do. Mirrors
    // `glossary-extract/consolidation-phase.ts`'s `selectConsolidationWork`.
    const budget = passBudget(opts.maxLlmCalls);
    const pendingAll = selectPendingByPriority(db, budget, cooldownBefore, opts.mapping);
    const upgradeAll = selectSnippetUpgrades(db, budget, opts.mapping);

    // Reserve only as many upgrade slots as there are real upgrade
    // candidates, so a reserve with no work to do falls back to pending
    // instead of idling.
    const reserve = Math.min(UPGRADE_RESERVE, upgradeAll.length);
    const pendingTake = Math.min(pendingAll.length, Math.max(0, budget - reserve));
    const upgradeTake = Math.min(upgradeAll.length, budget - pendingTake);

    await runModelQueue(db, pendingAll.slice(0, pendingTake), llm, opts, tally, "extracted");
    await runModelQueue(db, upgradeAll.slice(0, upgradeTake), llm, opts, tally, "upgraded");
  } else {
    // `use_llm = false` (or no model wired). Every row here takes the snippet
    // fallback, so each one is BOTH an extraction and a no-model extraction —
    // the same both-counters convention the pending queue uses above. Counting
    // only `extracted` produced the exact outcome `noModel` exists to prevent:
    // `12 extracted, 0 upgraded, 0 no model`, from which a user concludes the
    // LLM ran and never learns every statement is a verbatim snippet.
    for (const row of selectPendingByPriority(
      db,
      passBudget(opts.maxLlmCalls),
      cooldownBefore,
      opts.mapping,
    )) {
      extractAsSnippet(db, row, opts);
      tally.extracted++;
      tally.noModel++;
    }
  }

  return { scanned, discovered, ...tally, discoveryComplete };
}

/**
 * Clears the store — vetoes included — and re-mines from scratch. The escape
 * hatch for the case veto durability otherwise creates: a veto is a judgement
 * by whatever local model was running, and without a reset an early or
 * misconfigured model would poison the store permanently.
 */
export async function rebuildDecisions(
  db: Database,
  opts: DecisionPassOptions,
): Promise<DecisionPassSummary> {
  clearDecisions(db);
  return await runDecisionPass(db, opts);
}

export { countByStatus } from "./decision-store.ts";
