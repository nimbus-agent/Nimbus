import type { Database } from "bun:sqlite";
import { AgentCoordinator, type SubTask } from "../engine/coordinator.ts";
import { collapseSeparatorVariants } from "../glossary/glossary-collapse.ts";
import { loadGlossaryCandidates } from "../glossary/glossary-extract.ts";
import {
  countByStatus,
  countSnippetSourced,
  effectiveView,
  findBySynonym,
  getTerm,
  listVisibleConsolidated,
  NEAR_MISS_POOL,
  readPassState,
} from "../glossary/glossary-store.ts";
import type { GlossarySets, GlossaryTerm } from "../glossary/glossary-types.ts";
import { glossarySets, isTermVisible } from "../glossary/glossary-visibility.ts";
import { findNearMisses } from "../glossary/near-miss.ts";
import { normalizeTerm } from "../glossary/term-normalize.ts";
import type { SourceMapping } from "../sources/source-mapping.ts";
import { emitBriefWithSynthesis } from "./_lib/emit-brief.ts";
import type { GapNote } from "./_lib/findings.ts";
import type {
  GlossaryBrief,
  GlossaryEntry,
  GlossaryInput,
  GlossaryMatchedVia,
} from "./_lib/glossary-types.ts";
import { decode, subAgent } from "./_lib/sub-agent.ts";
import type { SynthesisRunner } from "./_lib/synthesis-llm.ts";

export type GlossaryContext = {
  db: Database;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
  runner?: SynthesisRunner;
  /**
   * The source mapping resolved for THIS read (`sourceMappingFor(configDir)`), never a boot
   * snapshot. Required: it decides which terms the brief shows (spec § 7), so a construction site
   * that forgot it must fail to compile rather than silently show the built-in view.
   */
  mapping: SourceMapping;
};

const DEFAULT_LIMIT = 50;
/** Extra rows read so folding `quick-ask` and `Quick Ask` into one row cannot shorten the page. */
const LIST_VARIANT_HEADROOM = 25;

function toEntry(t: GlossaryTerm): GlossaryEntry {
  return {
    term: t.displayTerm,
    definition: t.definition,
    definitionSource: t.definitionSource,
    docFreq: t.docFreq,
    score: t.score,
    serviceSpread: t.serviceSpread,
    firstSeenAt: t.firstSeenAt,
    lastSeenAt: t.lastSeenAt,
    topSources: t.topSources,
    synonyms: t.synonyms,
    nearMisses: t.nearMisses,
  };
}

/**
 * Resolves a query in the documented order: exact key, then synonym, then
 * near-miss suggestions.
 *
 * Synonym resolution is not polish — the motivating user encounters the
 * EXPANDED phrase and wants the team's meaning. Requiring them to already know
 * the acronym would invert the feature.
 */
function resolveTerm(
  db: Database,
  raw: string,
  sets: GlossarySets,
): { term: GlossaryTerm | null; matchedVia: GlossaryMatchedVia } {
  const key = normalizeTerm(raw);
  if (key === "") return { term: null, matchedVia: null };

  // A term the mapping hides is never returned (spec § 7): a hidden exact match falls through to
  // the synonym lookup, which itself skips hidden holders. A match is shown through
  // `effectiveView`, so its statistics and near misses are over what the reader sees.
  const exact = getTerm(db, key);
  if (exact !== null && exact.status === "consolidated" && isTermVisible(db, exact, sets)) {
    return { term: effectiveView(db, exact, sets), matchedVia: "exact" };
  }
  const bySynonym = findBySynonym(db, key, sets);
  if (bySynonym !== null) {
    return { term: effectiveView(db, bySynonym, sets), matchedVia: "synonym" };
  }

  return { term: null, matchedVia: null };
}

function buildGaps(
  db: Database,
  sets: GlossarySets,
  counts: { total: number; hidden: number; pending: number; vetoed: number },
  lastPassAt: number | null,
  entryCount: number,
  truncation: { totalSources: number; truncatedSources: number },
): GapNote[] {
  const gaps: GapNote[] = [];
  const anyItems = db.query("SELECT 1 FROM item LIMIT 1").get() !== null;

  // Only claim an empty index when we are ALSO returning nothing. An index
  // reset clears `item` while consolidated glossary rows survive, and telling
  // a user the index is empty while showing them entries is self-contradictory.
  if (!anyItems && entryCount === 0) {
    gaps.push({
      category: "empty_index",
      detail: "The local index is empty, so no terminology could be extracted.",
      remediation: "Connect a source and run a sync, then try again.",
    });
    return gaps;
  }
  if (lastPassAt === null) {
    gaps.push({
      category: "missing_connector",
      detail: "The glossary extraction pass has not run yet.",
      remediation: "Run `nimbus glossary --refresh`, or wait for the next connector sync.",
    });
    return gaps;
  }
  // Terms the current source mapping hides are not "below the frequency floor": telling that
  // user to lower `min_doc_freq` would send them after the wrong setting. Stated whenever any term
  // is hidden, not only when the list is empty, since the list is shorter than the glossary.
  if (counts.hidden > 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        `${String(counts.hidden)} consolidated term(s) are hidden because their sources are ` +
        "not in the current source mapping.",
      remediation:
        "Run `nimbus config explain sources` to see the mapping; the terms reappear, unchanged, " +
        "when their sources are mapped again.",
    });
  }
  if (counts.total === 0 && counts.hidden === 0) {
    gaps.push({
      category: "missing_connector",
      detail: "A pass ran but no candidate met the minimum document frequency.",
      remediation: "Lower `[glossary].min_doc_freq`, or index more discussion sources.",
    });
  }
  if (counts.pending > 0) {
    gaps.push({
      category: "missing_connector",
      detail: `${String(counts.pending)} candidate term(s) are still awaiting consolidation.`,
      remediation: "The glossary fills in progressively — later passes will consolidate them.",
    });
  }
  // Snippet-sourced definitions are verbatim quotes, not consolidations. They
  // are labelled per-entry by the renderer, but a user whose local model is
  // simply not running has no way to notice the pattern — the glossary looks
  // built, just oddly worded. Report the ratio rather than picking a
  // "predominantly" threshold nobody can justify.
  const snippetCount = countSnippetSourced(db, sets);
  if (snippetCount > 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        `${String(snippetCount)} of ${String(counts.total)} definition(s) are verbatim snippets ` +
        "rather than model-consolidated.",
      remediation:
        "Start a local model (Ollama or llama.cpp) and run `nimbus glossary --refresh`; " +
        "snippet definitions are re-consolidated automatically on later passes.",
    });
  }
  // Honesty note, precise rather than a blanket cap claim: a source is
  // truncated when its connector has not declared a full body yet, or
  // declared one that exceeded its type's cap. Conditional, not standing —
  // an all-complete corpus states nothing false by staying silent.
  if (truncation.truncatedSources > 0) {
    gaps.push({
      category: "missing_connector",
      detail:
        `${String(truncation.truncatedSources)} of ${String(truncation.totalSources)} ` +
        "glossary source(s) are indexed with a truncated body, so a term mentioned only past " +
        "that cutoff is not visible to this pass.",
    });
  }
  return gaps;
}

export async function runGlossary(
  input: GlossaryInput,
  ctx: GlossaryContext,
): Promise<GlossaryBrief> {
  const start = performance.now();
  const limit = input.limit ?? DEFAULT_LIMIT;
  const rawTerm = input.term?.trim() ?? "";

  const coordinator = new AgentCoordinator({
    sessionId: ctx.sessionId,
    parentId: `glossary:${ctx.sessionId}`,
    depth: 1,
    toolCallCount: { value: 0 },
  });

  // Resolved once per brief, so the list, the lookup, the near misses and the counts agree.
  const sets = glossarySets(ctx.db, ctx.mapping);
  const counts = countByStatus(ctx.db, sets);
  const passState = readPassState(ctx.db);
  // The honesty count: how many of the glossary-source items indexed so far
  // carry a truncated body. No time window here — unlike `decisions`, the
  // glossary has no `--since`, so this covers the whole corpus.
  const candidates = loadGlossaryCandidates(ctx.db, {
    sinceMs: 0,
    mapping: ctx.mapping,
  });
  const truncation = {
    totalSources: candidates.total,
    truncatedSources: candidates.truncatedSources,
  };

  let mode: GlossaryBrief["mode"];
  let entries: GlossaryEntry[] = [];
  let matchedVia: GlossaryMatchedVia = null;
  let suggestions: string[] = [];

  if (rawTerm === "") {
    // List mode: ranked list / coverage stats. Gap notes need the entry
    // count, so they are computed after the lanes rather than inside one —
    // otherwise the empty-index note cannot know whether anything is
    // actually being returned.
    // One lane: `countByStatus` for stats/gaps is already computed in the
    // outer `counts` variable above — a second sub-task recomputing it was
    // dead code, its result never decoded. Matches term mode's earlier fix.
    const tasks: SubTask[] = [
      // Over-fetch so collapsing separator variants (`quick-ask` / `Quick Ask`) cannot shorten the page.
      subAgent(() =>
        listVisibleConsolidated(ctx.db, limit + LIST_VARIANT_HEADROOM, sets, {
          recomputeStats: true,
        }),
      ),
    ];
    const results = await coordinator.run(tasks);
    const terms = decode<GlossaryTerm[]>(results[0]?.text, []);
    entries = collapseSeparatorVariants(terms).slice(0, limit).map(toEntry);
    mode = "list";
    const gaps = buildGaps(ctx.db, sets, counts, passState.lastPassAt, entries.length, truncation);
    return {
      kind: "glossary",
      agentVersion: 1,
      generatedAt: Date.now(),
      latencyMs: Math.round(performance.now() - start),
      gaps,
      query: { term: null, limit },
      mode,
      entries,
      matchedVia: null,
      suggestions: [],
      stats: {
        ...counts,
        lastPassAt: passState.lastPassAt,
        truncatedSources: truncation.truncatedSources,
      },
    };
  }

  // Two lanes, not four. `toEntry` already carries topSources and synonyms from
  // the resolved term, so separate lanes for them recomputed `resolveTerm` and
  // threw the result away — burning coordinator budget and making "four parallel
  // lanes" a misnomer.
  //
  // Near-miss keys come from CONSOLIDATED terms only. Drawing from every key
  // suggests pending terms that have no definition yet, so following the
  // suggestion returns another miss — a loop with no exit.
  const tasks: SubTask[] = [
    subAgent(() => resolveTerm(ctx.db, rawTerm, sets)),
    subAgent(() =>
      findNearMisses(
        normalizeTerm(rawTerm),
        listVisibleConsolidated(ctx.db, NEAR_MISS_POOL, sets, { recomputeStats: false }).map(
          (t) => t.termKey,
        ),
      ),
    ),
  ];
  const results = await coordinator.run(tasks);

  const resolved = decode<{ term: GlossaryTerm | null; matchedVia: GlossaryMatchedVia }>(
    results[0]?.text,
    { term: null, matchedVia: null },
  );
  const nearMisses = decode<string[]>(results[1]?.text, []);

  if (resolved.term === null) {
    mode = "miss";
    suggestions = nearMisses;
  } else {
    mode = "term";
    matchedVia = resolved.matchedVia;
    entries = [toEntry(resolved.term)];
  }

  return {
    kind: "glossary",
    agentVersion: 1,
    generatedAt: Date.now(),
    latencyMs: Math.round(performance.now() - start),
    gaps: buildGaps(ctx.db, sets, counts, passState.lastPassAt, entries.length, truncation),
    query: { term: rawTerm, limit },
    mode,
    entries,
    matchedVia,
    suggestions,
    stats: {
      ...counts,
      lastPassAt: passState.lastPassAt,
      truncatedSources: truncation.truncatedSources,
    },
  };
}

export function emitGlossaryBrief(
  input: GlossaryInput,
  ctx: GlossaryContext,
): Promise<{ sessionId: string }> {
  return emitBriefWithSynthesis({
    sessionId: ctx.sessionId,
    briefReadyMethod: "glossary.briefReady",
    briefErrorMethod: "glossary.briefError",
    notify: ctx.notify,
    ...(ctx.runner === undefined ? {} : { runner: ctx.runner }),
    buildBrief: () => runGlossary(input, ctx),
  });
}
