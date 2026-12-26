/** Stage two of the pass: define the queued terms and tally what happened to each. */

import type { Database } from "bun:sqlite";
import { dbTransaction } from "../../db/write.ts";
import { type ConsolidationOutcome, consolidateTerm } from "../glossary-consolidate.ts";
import { unprojectTerm } from "../glossary-project.ts";
import {
  computeTermStats,
  getTerm,
  listConsolidated,
  markConsolidated,
  markVetoed,
  NEAR_MISS_POOL,
  recordAttempt,
  selectPendingBatch,
  selectSnippetUpgradeBatch,
} from "../glossary-store.ts";
import type { GlossarySets, GlossaryTerm } from "../glossary-types.ts";
import { routesRemotely, syncTermProjection } from "../glossary-visibility.ts";
import { findNearMisses } from "../near-miss.ts";
import type { GlossaryPassOptions } from "./pass-types.ts";

/**
 * Upgrade slots held back from `maxNewTermsPerPass`, clamped to at most half
 * the budget.
 *
 * Without a floor, a pending queue that stays above the budget starves snippet
 * upgrades indefinitely — a term consolidated without a model would never
 * improve for as long as first-time mining continues. At the default budget
 * of 25 this reserves 5, leaving new terminology the other 20 of 25 slots.
 *
 * The half-budget clamp exists because `maxNewTermsPerPass` is a real,
 * user-facing throttle (the way a laptop-class local LLM spares itself calls
 * per pass), so small values are not a corner case: an UNCLAMPED `min(5,
 * budget)` reserve at `budget = 4` computes `reserve = 4` — the entire pass —
 * and pending is starved OUTRIGHT, the opposite of what the floor exists to
 * prevent. `Math.floor(budget / 2)` guarantees pending always keeps at least
 * half the pass. A module constant rather than a config key, matching
 * `NEAR_MISS_POOL` / `MAX_SYNONYMS`.
 *
 * At `budget <= 1` the floor itself is 0 — `Math.floor(1 / 2) = 0` — so
 * nothing is GUARANTEED to upgrades. That is correct, not a gap: a floor of
 * 0 just means neither queue is entitled to the single slot, and the
 * allocation below still hands it to whichever queue actually has work
 * (pending first, since the two `slice` calls always favor `pendingAll`
 * before spilling into `upgradeAll`'s slack). The query that FEEDS the
 * reserve is a separate decision — see `hasLlm` below — so a 0 floor never
 * means the upgrade queue goes unqueried.
 */
const UPGRADE_RESERVE = 5;

/** Cap on `vetoedTerms` — this is a user notification, not an audit trail. */
const VETOED_TERMS_REPORTED = 10;

/**
 * Snippets handed to consolidation — the indexed text of a term's top sources — with each one's
 * `service:type`, since a definition is derived from exactly these items and so inherits their
 * routing (spec § 7.1).
 */
function snippetsFor(
  db: Database,
  itemIds: readonly string[],
): Array<{ text: string; serviceType: string }> {
  if (itemIds.length === 0) return [];
  const ph = itemIds.map(() => "?").join(", ");
  const rows = db
    .query(`SELECT title, body, service, type FROM item WHERE id IN (${ph})`)
    .all(...itemIds) as Array<{
    title: string;
    body: string | null;
    service: string;
    type: string;
  }>;
  return rows.map((r) => ({
    text: `${r.title}. ${r.body ?? ""}`.trim(),
    serviceType: `${r.service}:${r.type}`,
  }));
}

/** One unit of Phase B work: a term, plus whether it came from the upgrade queue. */
type ConsolidationUnit = { term: GlossaryTerm; isUpgrade: boolean };

/** Running counters for one consolidate phase; mutated by the per-outcome helpers. */
type ConsolidationTally = {
  consolidated: number;
  upgraded: number;
  vetoed: number;
  upgradesVetoed: number;
  vetoedTerms: string[];
  retried: number;
  llmProduced: boolean;
};

/**
 * Splits the per-pass budget between the pending queue and the snippet-upgrade
 * queue, and returns the flattened work list in execution order.
 */
function selectConsolidationWork(
  db: Database,
  opts: GlossaryPassOptions,
  sets: GlossarySets,
): ConsolidationUnit[] {
  // Budget allocation. `UPGRADE_RESERVE` is a FLOOR on upgrade slots, never a
  // ceiling, and each queue absorbs the other's slack — both one-sided
  // formulations waste budget in a corner:
  //   * upgrades capped at the reserve  -> 20 slots idle when pending is empty
  //   * pending capped at budget-reserve -> 5 slots idle whenever NO snippet
  //     rows exist, which is the common case on a machine that always had a
  //     model, so it would be a permanent 20% throughput loss on mining.
  // Over-fetching both queues to the full budget and allocating afterwards is
  // correct in every corner and costs at most `budget` extra indexed rows.
  const budget = opts.maxNewTermsPerPass;
  // Two DIFFERENT questions, deliberately NOT the same sentinel:
  //   * hasLlm gates whether the upgrade QUERY runs at all — with no model,
  //     an "upgrade" would just re-derive the same snippet from the same
  //     sources, so the query must not run.
  //   * reserve gates the FLOOR only, and can legitimately be 0 even with a
  //     model configured — `Math.floor(budget / 2)` is 0 at budget <= 1.
  // Collapsing them (as `reserve === 0 ? [] : selectSnippetUpgradeBatch(...)`)
  // meant that at budget 1 the upgrade query never ran even with a model
  // configured and real snippet work outstanding: reserve=0, so upgradeAll
  // was forced to `[]`, pendingAll was also empty, and the pass did nothing
  // with a full slot of budget sitting idle — the exact defect this
  // allocation exists to prevent, reintroduced at the boundary the clamp
  // itself created.
  const hasLlm = opts.llm !== undefined;
  const reserve = hasLlm ? Math.min(UPGRADE_RESERVE, Math.floor(budget / 2)) : 0;
  // A term the effective mapping hides is not spent a model call on; it stays as it is.
  const pendingAll = selectPendingBatch(
    db,
    budget,
    {
      nowMs: opts.nowMs,
      retryBaseCooldownMs: opts.retryBaseCooldownMs,
      minDocFreq: opts.minDocFreq,
    },
    sets,
  );
  const upgradeAll = hasLlm
    ? selectSnippetUpgradeBatch(
        db,
        budget,
        { nowMs: opts.nowMs, retryBaseCooldownMs: opts.retryBaseCooldownMs },
        sets,
      )
    : [];
  const upgradeTake = Math.min(upgradeAll.length, Math.max(reserve, budget - pendingAll.length));
  const batch = pendingAll.slice(0, Math.min(pendingAll.length, budget - upgradeTake));
  const upgradeBatch = upgradeAll.slice(0, upgradeTake);

  return [
    ...batch.map((term) => ({ term, isUpgrade: false })),
    ...upgradeBatch.map((term) => ({ term, isUpgrade: true })),
  ];
}

/** What every outcome of one consolidate phase shares. */
type ConsolidationContext = {
  knownKeys: string[];
  nowMs: number;
  sets: GlossarySets;
  /** `service:type` of the snippets this unit's definition is written from (spec § 7.1). */
  snippetTypes: readonly string[];
};

/** Only a model can veto, so reaching here proves the model answered. */
function applyVetoedOutcome(
  db: Database,
  unit: ConsolidationUnit,
  nowMs: number,
  tally: ConsolidationTally,
): void {
  tally.llmProduced = true;
  unprojectTerm(db, unit.term.termKey);
  // False for a row that vanished or became an owner-accepted agent row during the model call:
  // no veto happened, so none is reported.
  if (!markVetoed(db, unit.term.termKey, nowMs)) return;
  tally.vetoed += 1;
  if (!unit.isUpgrade) return;
  tally.upgradesVetoed += 1;
  // A term the user could see yesterday and cannot see today. Named so
  // `--refresh` can report it rather than letting it vanish silently.
  // `displayTerm`, not `termKey`: the rebuild preview (via
  // `agents.glossary`) shows the display form (e.g. "CDR"), and this
  // list must read the same way, not as the lowercased normalized key.
  if (tally.vetoedTerms.length < VETOED_TERMS_REPORTED) {
    tally.vetoedTerms.push(unit.term.displayTerm);
  }
}

function applyDefinedOutcome(
  db: Database,
  unit: ConsolidationUnit,
  outcome: Extract<ConsolidationOutcome, { kind: "defined" }>,
  ctx: ConsolidationContext,
  tally: ConsolidationTally,
): void {
  if (outcome.source === "llm") tally.llmProduced = true;
  // One transaction: a crash between markConsolidated and projectTerm would
  // otherwise strand the term `consolidated` with no projected item row —
  // invisible in search, and (per the reconciliation sweep's own contract)
  // never self-healed, since the sweep only re-verifies rows already
  // `consolidated` and this row genuinely is. `db.transaction` nests safely
  // via savepoints, so this composes with any outer transaction.
  const applied = dbTransaction(db, (): boolean => {
    // § 7.1: the definition is written from `ctx.snippetTypes`, so it is local-only if any of them, or
    // any type the term occurs in now, is not remote-eligible. Recorded on the row, so deleting
    // that item later cannot send this text to the remote embedder.
    const stats = computeTermStats(db, unit.term.termKey, ctx.sets.known);
    const definitionLocal = !routesRemotely([...stats.contributingTypes, ...ctx.snippetTypes]);
    const changed = markConsolidated(db, {
      termKey: unit.term.termKey,
      definition: outcome.definition,
      definitionSource: outcome.source,
      definitionLocal,
      synonyms: outcome.synonyms,
      nearMisses: findNearMisses(unit.term.termKey, ctx.knownKeys),
      nowMs: ctx.nowMs,
    });
    const stored = getTerm(db, unit.term.termKey);
    // The row exists but the guarded UPDATE did not take: a capture for this key was accepted
    // during the model call. Agent text is never projected (it can be remote-embedded).
    if (!changed && stored !== null) return false;
    if (stored !== null) syncTermProjection(db, stored.termKey, ctx.sets, ctx.nowMs, stats);
    return true;
  });
  if (!applied) return;
  if (unit.isUpgrade) tally.upgraded += 1;
  else tally.consolidated += 1;
}

function applyConsolidationOutcome(
  db: Database,
  unit: ConsolidationUnit,
  outcome: ConsolidationOutcome,
  ctx: ConsolidationContext,
  tally: ConsolidationTally,
): void {
  if (outcome.kind === "vetoed") {
    applyVetoedOutcome(db, unit, ctx.nowMs, tally);
    return;
  }
  if (outcome.kind === "retry") {
    // Stamps the attempt for BOTH queues' backoff — a failing upgrade steps
    // aside from its reserved slot exactly like a failing pending term.
    recordAttempt(db, unit.term.termKey, ctx.nowMs);
    tally.retried += 1;
    return;
  }
  applyDefinedOutcome(db, unit, outcome, ctx, tally);
}

/**
 * Phase B — consolidate. One transaction per term, sequential.
 *
 * Sequential is deliberate: parallel requests multiply resident model memory on
 * a local Ollama, and nothing user-facing waits on this pass (reads hit the
 * materialized table).
 */
export async function consolidatePhase(
  db: Database,
  opts: GlossaryPassOptions,
  sets: GlossarySets,
): Promise<ConsolidationTally & { aborted: boolean }> {
  const work = selectConsolidationWork(db, opts, sets);
  // Consolidated keys only — mirrors the agent's near-miss lane. Drawing from
  // every status (via `listAllKeys`) let a `pending` or `vetoed` key surface
  // as a stored "Easily confused with:" suggestion, which either points at a
  // term with no definition yet or one deliberately rejected.
  const knownKeys = listConsolidated(db, NEAR_MISS_POOL).map((t) => t.termKey);

  const tally: ConsolidationTally = {
    consolidated: 0,
    upgraded: 0,
    vetoed: 0,
    upgradesVetoed: 0,
    vetoedTerms: [],
    retried: 0,
    llmProduced: false,
  };
  let done = 0;
  // The same for every term — `consolidateTerm` only reads it — so it is built once.
  const consolidateOpts: Parameters<typeof consolidateTerm>[2] = {
    ...(opts.llm === undefined ? {} : { llm: opts.llm }),
    timeoutMs: opts.consolidateTimeoutMs,
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  };

  for (const unit of work) {
    if (opts.signal?.aborted === true) return { ...tally, aborted: true };

    // The stored top sources come from the KNOWN set, so a source the mapping now hides could
    // supply the definition of a term that stays visible through another. On the slow path
    // (effective differs from known) recompute them over the EFFECTIVE set; `snippetTypes` below
    // still feeds the locality decision, which is over the known set plus these snippets.
    const snippetSources = sets.fast
      ? unit.term.topSources
      : computeTermStats(db, unit.term.termKey, sets.effective).topSources;
    const snippets = snippetsFor(
      db,
      snippetSources.map((s) => s.itemId),
    );
    const snippetTypes = snippets.map((s) => s.serviceType);
    const outcome = await consolidateTerm(unit.term, snippets, consolidateOpts); // NOSONAR S9382: deliberately sequential (see the doc above) - concurrent calls multiply resident model memory on a local Ollama, and each term re-checks the abort signal and reports ordered progress

    applyConsolidationOutcome(
      db,
      unit,
      outcome,
      { knownKeys, nowMs: opts.nowMs, sets, snippetTypes },
      tally,
    );

    done += 1;
    opts.onProgress?.({
      done,
      total: work.length,
      consolidated: tally.consolidated,
      upgraded: tally.upgraded,
      vetoed: tally.vetoed,
      retried: tally.retried,
    });
  }

  return { ...tally, aborted: opts.signal?.aborted === true };
}
