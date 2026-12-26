/** Renders what a local search put in front of the model: each pass's pool, candidate by candidate. */

import { fmtTimestamp } from "./header-fields.ts";
import type {
  CandidateOutcome,
  ContributingPass,
  LocalCandidate,
  LocalContextPayload,
  PrimaryRetrieval,
} from "./types.ts";

function passKey(pass: ContributingPass): string {
  switch (pass.kind) {
    case "primary-hybrid":
      return "primary-hybrid";
    case "quoted":
      return `quoted:${pass.query}`;
    case "repo-slug":
      return `repo-slug:${pass.slug}`;
    case "item-kind":
      return `item-kind:${pass.type}`;
    case "listed":
      return `listed:${pass.slug ?? ""}:${pass.state ?? ""}`;
    case "fallback-term":
      return `fallback-term:${pass.term}`;
  }
}

/**
 * `LocalIndex.searchRankedAsync` falls back to plain FTS whenever semantic search is off,
 * `sqlite-vec` is unavailable, or the schema predates it — so the primary pass is NOT always
 * hybrid, and printing "primary hybrid search" unconditionally would claim semantic retrieval ran
 * when it did not. The label is derived from the GROUP's own `scoringFormula` (never from the
 * pass kind alone) so it reflects what actually happened on this turn: `undefined` — no candidate
 * in the group carried a formula at all — falls back to a neutral label rather than guessing.
 */
function passLabel(
  pass: ContributingPass,
  formula: LocalCandidate["scoringFormula"],
  retrieval: PrimaryRetrieval | undefined,
): string {
  switch (pass.kind) {
    case "primary-hybrid":
      // The search's own disclosure wins over the formula: a query whose embedding timed out or was
      // still loading is keyword-only, yet every row it returned still carries `hybrid_rrf`.
      if (retrieval?.vectorRanked === false) {
        return "primary search (keyword-only — semantic ranking did not run)";
      }
      if (formula === "hybrid_rrf") return "primary search (hybrid RRF)";
      if (formula === "fts_rank") return "primary search (FTS rank)";
      return "primary index search";
    case "quoted":
      return `quoted-phrase match "${pass.query}"`;
    case "repo-slug":
      return `repo-slug lookup ${pass.slug}`;
    case "item-kind":
      return `${pass.type} items (the question named them)`;
    case "listed": {
      const state = pass.state === undefined ? "" : `${pass.state} `;
      const where = pass.slug === undefined ? "" : ` in ${pass.slug}`;
      return `list of ${state}issues and pull requests${where}`;
    }
    case "fallback-term":
      return `fallback term search "${pass.term}"`;
  }
}

/** Score DESC within a group; score-less candidates sink to the end, original order preserved. */
function sortGroup(items: readonly LocalCandidate[]): LocalCandidate[] {
  return [...items].sort((a, b) => {
    if (a.score === undefined && b.score === undefined) return 0;
    if (a.score === undefined) return 1;
    if (b.score === undefined) return -1;
    return b.score - a.score;
  });
}

type PoolGroup = {
  readonly pass: ContributingPass;
  readonly formula: LocalCandidate["scoringFormula"];
  readonly items: readonly LocalCandidate[];
};

/**
 * Groups by contributing pass — never a single ranked list across passes, which is precisely the
 * cross-formula comparison the honesty rules forbid. Groups appear in first-seen order; within a
 * group, candidates are sorted by score, never across groups.
 */
function groupPool(pool: readonly LocalCandidate[]): PoolGroup[] {
  const order: string[] = [];
  const byKey = new Map<string, LocalCandidate[]>();
  const passByKey = new Map<string, ContributingPass>();
  for (const c of pool) {
    const key = passKey(c.pass);
    let bucket = byKey.get(key);
    if (bucket === undefined) {
      bucket = [];
      byKey.set(key, bucket);
      passByKey.set(key, c.pass);
      order.push(key);
    }
    bucket.push(c);
  }
  return order.map((key) => {
    const items = byKey.get(key) ?? [];
    const pass = passByKey.get(key) ?? { kind: "primary-hybrid" as const };
    const formula = items.find((c) => c.scoringFormula !== undefined)?.scoringFormula;
    return { pass, formula, items: sortGroup(items) };
  });
}

function distinctFormulas(pool: readonly LocalCandidate[]): Set<string> {
  const s = new Set<string>();
  for (const c of pool) {
    if (c.scoringFormula !== undefined) s.add(c.scoringFormula);
  }
  return s;
}

function fmtComponent(n: number | undefined): string {
  return n === undefined ? "n/a" : n.toFixed(2);
}

function renderCandidateLine(c: LocalCandidate): string {
  const outcome = outcomeLabel(c.outcome);
  // Absent for repo-slug rows (that projection does not select modified_at) — omitted rather than
  // printing a fabricated timestamp. Useful beside `recencyComponent`: it is the raw input that
  // component was computed from.
  const modifiedPart = c.modifiedAt === undefined ? "" : ` modified=${fmtTimestamp(c.modifiedAt)}`;
  const head = `  - [${outcome}] ${c.title} (${c.service} ${c.indexedType})${modifiedPart}`;
  if (c.score === undefined) return head;
  const components =
    `match=${fmtComponent(c.matchScore)} recency=${fmtComponent(c.recencyComponent)} ` +
    `priority=${fmtComponent(c.servicePriorityComponent)}`;
  return `${head} score=${c.score.toFixed(2)} (${components})`;
}

function outcomeLabel(o: CandidateOutcome): string {
  switch (o) {
    case "shown":
      return "shown";
    case "cut: probe slice":
      return "cut — outside the primary probe's top slice";
    case "cut: over cap":
      return "cut — over the final cap";
    case "cut: service fairness":
      return "cut — displaced by per-service fairness";
  }
}

/** The "Given to the model" line: `total` matching items against the `shown` that were given. */
function givenLine(shown: number, total: number, totalLabel: string, kinds: boolean): string {
  if (total >= shown) {
    return `Given to the model: ${shown} of ${totalLabel} matching items`;
  }
  if (total === 0) {
    return `Given to the model: ${shown} items; no indexed item holds words of the question (those given are the nearest by meaning)`;
  }
  const match = kinds
    ? "match the question, by its words or by a kind it names"
    : "hold words of the question";
  return `Given to the model: ${shown} items; ${totalLabel} indexed items ${match}, and not all of those need be among the ${shown} (the others given are the nearest by meaning)`;
}

/**
 * Shared renderer for a `local_context`-shaped payload — used both for the top-level
 * `local_context` route and for `agent_tools`'s optional `localContextAlsoGiven`. When `heading`
 * is given it is printed first, making this pool's status (assembled before a fallback, not the
 * primary retrieval for this turn) explicit rather than implied by position alone.
 */
export function renderLocalContextPayload(
  p: LocalContextPayload,
  heading: string | undefined,
): string[] {
  const lines: string[] = [];
  if (heading !== undefined) {
    lines.push(heading, "");
  }
  lines.push(`Search terms: ${p.searchTerms}`);
  if (p.fallbackTermFired !== undefined) {
    lines.push(`Fallback term fired: ${p.fallbackTermFired}`);
  }
  // `atLeast` means the primary probe hit its own ceiling, so `total` is a floor, not an exact
  // count — printing an exact total there would overclaim exactly the class of defect this
  // feature exists to expose.
  const totalLabel = p.truncation.atLeast
    ? `at least ${p.truncation.total}`
    : `${p.truncation.total}`;
  // Under semantic ranking the gateway counts the indexed items that hold words of the question,
  // and the context is filled with the nearest by meaning, so the count can be BELOW what was
  // given. It is a count over the index, not over the items given: the per-service cap can leave
  // a counted item out, so the line does not say that all of them are among those given.
  const kinds = p.pool.some((c) => c.pass.kind === "item-kind");
  lines.push(givenLine(p.truncation.shown, p.truncation.total, totalLabel, kinds));
  for (const note of p.primaryRetrieval?.notes ?? []) {
    lines.push(`Retrieval note: ${note}`);
  }
  lines.push("");

  const groups = groupPool(p.pool);
  if (distinctFormulas(p.pool).size > 1) {
    lines.push(
      "These groups use different scoring formulas and are not comparable to each other — " +
        "do not read this as one ranked list.",
      "",
    );
  }

  if (groups.length === 0) {
    lines.push("(no candidates in this pool)", "");
  }
  for (const g of groups) {
    // Absent for a score-less pass (repo-slug direct lookups): those rows were never ranked, so
    // "n/a (direct query)" is printed rather than a fabricated 0.00, which would claim the item
    // ranked last when it was never ranked at all.
    const formulaLabel = g.formula ?? "n/a (direct query)";
    lines.push(
      `Pass: ${passLabel(g.pass, g.formula, p.primaryRetrieval)} — scoring: ${formulaLabel}`,
    );
    for (const c of g.items) {
      lines.push(renderCandidateLine(c));
    }
    lines.push("");
  }

  if (p.discardedTail.length === 0) {
    lines.push("Discarded beyond the shown set: none.");
  } else {
    lines.push("Discarded beyond the shown set (not individually listed):");
    for (const d of p.discardedTail) {
      lines.push(`  - ${d.count} ${d.service} ${d.type}`);
    }
  }
  lines.push("");
  return lines;
}
