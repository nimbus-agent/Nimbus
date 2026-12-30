import type { PointInTimeFacts } from "../../index/item-history-at.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { RankedIndexItem } from "../../index/ranked-item.ts";
import {
  describeRetrieval,
  type SearchRankedResult,
  type SearchRetrieval,
} from "../../index/search-retrieval.ts";
import { gatewayZone } from "../../util/zoned-time.ts";
import { type GivenItem, givenContextItem } from "../answer-guard/given-items.ts";
import type { ContributingPass, LocalCandidate, PrimaryRetrieval } from "../ask-explain-types.ts";
import { askedState, isInState, withoutStateWords } from "../asked-state.ts";
import { stripInternalRankField } from "../context-fairness.ts";
import type { ContextTruncation } from "../context-truncation-disclosure.ts";
import { namedListTypes } from "../index-count-question.ts";
import { cleanContextText, itemState } from "../item-state.ts";
import { fallbackSearchTerms, questionSearchTerms } from "../question-search-terms.ts";
import { wrapToolOutput } from "../tool-output-envelope.ts";
import { withAssignees } from "./assignees.ts";
import { type DiscardedTailEntry, summarizeDiscardedTail } from "./candidate-pool.ts";
import {
  clipContextText,
  LOCAL_CONTEXT_PREVIEW_MAX_CHARS,
  type LocalContextItem,
} from "./context-item.ts";
import {
  chooseItems,
  type Gathered,
  type ItemFacts,
  LOCAL_CONTEXT_TOTAL_PROBE_LIMIT,
  truncationOf,
} from "./context-selection.ts";
import { contextAuthor, gatherKindContext, kindShares, NO_KIND_CONTEXT } from "./item-kinds.ts";
import { nowNote, withTimes } from "./item-times.ts";
import { itemsOfRepository, listByState, repositorySlugs } from "./listed-items.ts";
import { runAskLog } from "./log.ts";
import { namedItems } from "./named-items.ts";
import type { ScopeOutcome, SourceScope } from "./source-scope.ts";

const DEFAULT_LOCAL_CONTEXT_ITEM_LIMIT = 8;

/**
 * How many indexed items `ask` puts in front of the model.
 *
 * The default of 8 was sized for a small local model and is kept as-is, so no
 * existing deployment changes behaviour. It is a ceiling on the ANSWER, not on
 * the search: with a larger local model (a 14B-class one holds a 128k window)
 * the cap, not the model, is what makes `ask` say it has no data while dozens
 * of items match — the disclosure note below reports exactly that shortfall.
 * Raise it via NIMBUS_ASK_CONTEXT_ITEMS when the configured model can hold more.
 *
 * Read per call rather than cached so a caller can change it without a restart;
 * a non-positive or unparseable value falls back to the default instead of
 * throwing, since a malformed override must not make `ask` unusable.
 */
export function resolveLocalContextItemLimit(): number {
  const raw = process.env["NIMBUS_ASK_CONTEXT_ITEMS"];
  if (raw === undefined || raw === "") return DEFAULT_LOCAL_CONTEXT_ITEM_LIMIT;
  // Number(), not parseInt(): parseInt stops at the first non-digit, so "40ms"
  // would silently become a budget of 40 and "1.5" a budget of 1.
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return DEFAULT_LOCAL_CONTEXT_ITEM_LIMIT;
  return n;
}
const LOCAL_CONTEXT_QUOTED_QUERY_LIMIT = 4;

function extractQuotedSearchQueries(input: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of input.matchAll(/["'`]([^"'`]{3,120})["'`]/g)) {
    const query = cleanContextText(match[1] ?? "");
    const key = query.toLowerCase();
    if (query !== "" && !seen.has(key)) {
      seen.add(key);
      out.push(query);
    }
    if (out.length >= LOCAL_CONTEXT_QUOTED_QUERY_LIMIT) {
      break;
    }
  }
  return out;
}

function formatContextItem(
  localIndex: LocalIndex,
  item: RankedIndexItem,
  facts: ItemFacts,
): Omit<LocalContextItem, "rank"> {
  const title = cleanContextText(item.name);
  const preview = cleanContextText(
    item.semanticSnippet ?? localIndex.getBodyPreview(item.indexPrimaryKey) ?? "",
  );
  const url = cleanContextText(item.canonicalUrl ?? item.url ?? "");
  // The row read on a point-in-time turn is the current one: its author is not known to be what it was then.
  const author =
    facts.pointInTime || !facts.namePeople
      ? undefined
      : contextAuthor(localIndex, item.indexPrimaryKey);
  return {
    sourceId: item.indexPrimaryKey,
    service: item.service,
    indexedType: item.indexedType,
    title,
    ...(preview === ""
      ? {}
      : { preview: clipContextText(preview, LOCAL_CONTEXT_PREVIEW_MAX_CHARS) }),
    ...(url === "" ? {} : { url }),
    ...(author === undefined ? {} : { author }),
    ...(item.asOf === undefined ? itemState(item.indexedType, item.rawMeta) : { asOf: item.asOf }),
  };
}

export interface LocalIndexedContext {
  readonly text: string;
  /** The items in `text`, for the checks on the answer (`answer-guard/`). */
  readonly given: readonly GivenItem[];
  readonly truncation: ContextTruncation;
  readonly explain: {
    readonly searchTerms: string;
    readonly primaryRetrieval: PrimaryRetrieval;
    readonly fallbackTermFired?: string;
    readonly pool: LocalCandidate[];
    readonly discardedTail: DiscardedTailEntry[];
  };
}

/** What every search of one build carries: the instant, and the sources it is limited to. */
type SearchScope = { readonly atMs?: number; readonly service?: readonly string[] };

export const NO_SEARCH: SearchRetrieval = {
  vectorRanked: false,
  reason: "no_query",
  partial: null,
  backfill: null,
};
export const LIST_ONLY_NOTE = "No word search was run: the question asks for a list.";

/** Whether an item is known to be in another state than the one listed. */
function isOutsideState(g: Gathered, item: RankedIndexItem): boolean {
  return g.state !== undefined && isInState(item.rawMeta, g.state) === false;
}

/** Records a supplementary pass's results as matches. A pass as long as its limit may have left some out. */
function noteSupplementary(g: Gathered, ids: readonly string[], limit: number): void {
  for (const id of ids) g.supplementary.ids.add(id);
  if (ids.length >= limit) g.supplementary.full = true;
}

function addRankedResults(
  g: Gathered,
  localIndex: LocalIndex,
  items: RankedIndexItem[],
  pass: ContributingPass,
): void {
  for (const item of items) {
    if (!isOutsideState(g, item) && !g.byId.has(item.indexPrimaryKey)) {
      g.byId.set(item.indexPrimaryKey, formatContextItem(localIndex, item, g.facts));
      g.passById.set(item.indexPrimaryKey, pass);
      g.rankedById.set(item.indexPrimaryKey, item);
    }
  }
}

function addContextItems(
  g: Gathered,
  items: Array<Omit<LocalContextItem, "rank">>,
  pass: ContributingPass,
): void {
  for (const item of items) {
    if (!g.byId.has(item.sourceId)) {
      g.byId.set(item.sourceId, item);
      g.passById.set(item.sourceId, pass);
      // Deliberately NOT added to rankedById: these rows were never scored (spec §2.4).
    }
  }
}

/**
 * The AND join is strict enough that three reasonable words routinely describe a document
 * containing only two — "what should I do for the smoke test issue?" misses an item titled
 * "add a smoke test" on `issue`, which is its TYPE and appears in neither its title nor
 * its body. Retry with the single most distinctive term: the same question with the
 * strictest part relaxed, not a different one. Returns the term that found something.
 */
function runFallbackTerms(
  { g, localIndex, scope, noteFacts }: Search,
  searchTerms: string,
): string | undefined {
  for (const term of fallbackSearchTerms(searchTerms)) {
    noteFacts(term, LOCAL_CONTEXT_TOTAL_PROBE_LIMIT);
    // The PROBE limit, not the context limit: `capPerService` below can only balance the pool
    // it is handed, and fetching eight rows from a service holding 11,979 of them returns
    // eight rows from that service. Widening here is what gives the cap something to choose
    // between; the slice back to eight still happens after it.
    const found = localIndex.searchRanked({
      name: term,
      limit: LOCAL_CONTEXT_TOTAL_PROBE_LIMIT,
      ...scope,
    });
    noteSupplementary(
      g,
      found.map((i) => i.indexPrimaryKey),
      LOCAL_CONTEXT_TOTAL_PROBE_LIMIT,
    );
    addRankedResults(g, localIndex, found, { kind: "fallback-term", term });
    if (g.byId.size > 0) return term;
  }
  return undefined;
}

export type ContextOptions = {
  /**
   * Whether an item's author may be named. The caller says yes only when the answer cannot leave the
   * machine; this context also reaches a remote model (a remote route, or the agent taking over from
   * a failed local one), and a colleague's name is not sent there.
   */
  readonly namePeople?: boolean;
  /** The only sources read. */
  readonly services?: readonly string[];
};

/**
 * The context inside the question's limit. A preferred limit that gives nothing is dropped and all sources are searched;
 * a strict one never is.
 */
export async function buildScopedContext(
  localIndex: LocalIndex,
  input: string,
  scope: SourceScope | undefined,
  atMs?: number,
  searched?: PointInTimeFacts[],
  people: Pick<ContextOptions, "namePeople"> = {},
): Promise<{ readonly context: LocalIndexedContext | undefined; readonly outcome?: ScopeOutcome }> {
  if (scope === undefined) {
    return { context: await buildLocalIndexedContext(localIndex, input, atMs, searched, people) };
  }
  if (scope.missing.length < scope.services.length) {
    const facts: PointInTimeFacts[] = [];
    const { rest, services } = scope;
    const context = await buildLocalIndexedContext(localIndex, rest, atMs, facts, {
      ...people,
      services,
    });
    searched?.push(...facts);
    if (context !== undefined || scope.strict) {
      return { context, outcome: context === undefined ? "nothing" : "items" };
    }
  } else if (scope.strict) {
    return { context: undefined, outcome: "nothing" };
  }
  const context = await buildLocalIndexedContext(localIndex, scope.rest, atMs, searched, people);
  return { context, outcome: "all-sources" };
}

/** What the word searches of one build share. */
type Search = {
  readonly g: Gathered;
  readonly localIndex: LocalIndex;
  /** Carried by EVERY search: a time-travel context must never mix in a row the index did not hold then. */
  readonly scope: SearchScope;
  readonly limit: number;
  /** The supplementary searches' gap facts: `searchRanked` returns items only. */
  readonly noteFacts: (name: string, limit: number) => void;
};

function searchWithin(
  base: Pick<Search, "g" | "localIndex" | "limit">,
  atMs: number | undefined,
  services: readonly string[] | undefined,
  searched: PointInTimeFacts[] | undefined,
): Search {
  const scope: SearchScope = {
    ...(atMs === undefined ? {} : { atMs }),
    ...(services === undefined ? {} : { service: services }),
  };
  return {
    ...base,
    scope,
    noteFacts: (name, limit) => {
      if (atMs === undefined || searched === undefined) return;
      const facts = base.localIndex.pointInTimeFacts({ name, limit, ...scope });
      if (facts !== undefined) searched.push(facts);
    },
  };
}

function runQuotedSearches(s: Search, query: string): void {
  for (const quotedQuery of extractQuotedSearchQueries(query)) {
    s.noteFacts(quotedQuery, s.limit);
    const found = s.localIndex.searchRanked({ name: quotedQuery, limit: s.limit, ...s.scope });
    const ids = found.map((i) => i.indexPrimaryKey);
    noteSupplementary(s.g, ids, s.limit);
    addRankedResults(s.g, s.localIndex, found, { kind: "quoted", query: quotedQuery });
  }
}

function addRepositories(s: Search, slugs: readonly string[]): void {
  for (const slug of slugs) {
    const by = { services: s.scope.service, state: s.g.state, orUnknown: true };
    const found = itemsOfRepository(s.localIndex.getDatabase(), slug, by, s.limit);
    const ids = found.map((i) => i.sourceId);
    noteSupplementary(s.g, ids, s.limit);
    addContextItems(s.g, found, { kind: "listed", slug });
  }
}

function retrievalNotes(
  searchTerms: string | undefined,
  retrieval: SearchRankedResult["retrieval"],
) {
  return searchTerms === undefined ? [LIST_ONLY_NOTE] : describeRetrieval(retrieval);
}

/** The question with no state words where a list answers them; undefined when no search term is left. */
function searchTermsOf(query: string, hasList: boolean): string | undefined {
  return questionSearchTerms(hasList ? withoutStateWords(query) : query);
}

/** The word search. Not run for a question that is nothing but a list ("what is open on GitLab?"). */
async function runPrimarySearch(
  localIndex: LocalIndex,
  name: string | undefined,
  scope: SearchScope,
): Promise<SearchRankedResult> {
  if (name === undefined) return { items: [], retrieval: NO_SEARCH };
  // Probe wide, serve narrow: the length of this result is the only honest source for "how many match". Every
  // other search is itself capped, so counting what was gathered would just re-measure the truncation.
  return localIndex.searchRankedAsync(
    { name, limit: LOCAL_CONTEXT_TOTAL_PROBE_LIMIT, ...scope },
    { semantic: true, contextChunks: 2 },
  );
}

/** The repositories and state the question names, and the lists they ask for; none unless `current`. */
function askedLists(
  localIndex: LocalIndex,
  query: string,
  current: boolean,
  services: readonly string[] | undefined,
) {
  const slugs = current ? repositorySlugs(query) : [];
  const state = current ? askedState(query) : undefined;
  const db = localIndex.getDatabase();
  const want = { slugs, services, state, types: namedListTypes(query) };
  return { slugs, state, ...listByState(db, want, LOCAL_CONTEXT_TOTAL_PROBE_LIMIT) };
}

/**
 * `searched` (point-in-time turns): receives the facts of EVERY keyword search the build ran (primary, quoted,
 * fallback), pushed as each ran, so they survive a build that returns no context and a context whose items came
 * from a supplementary search.
 */
export async function buildLocalIndexedContext(
  localIndex: LocalIndex,
  input: string,
  atMs?: number,
  searched?: PointInTimeFacts[],
  { namePeople = false, services }: ContextOptions = {},
): Promise<LocalIndexedContext | undefined> {
  const query = input.trim();
  if (query === "") {
    return undefined;
  }
  try {
    const limit = resolveLocalContextItemLimit();
    // Listings read the CURRENT items with raw SQL: none on a point-in-time turn.
    const current = atMs === undefined;
    const { slugs, state, asked, listings } = askedLists(localIndex, query, current, services);
    const hasList = listings.length > 0;
    // The SENTENCE is not a search term (F1). `ftsTitleMatchQuery` AND-joins every whitespace
    // token and keeps punctuation, so "what does egressRowToItem do?" contains `"do?"` — a
    // prefix term nothing matches — and the whole conjunction is unsatisfiable even though the
    // symbol is indexed and trivially findable on its own.
    const searchTerms = searchTermsOf(query, hasList);
    const named = current ? namedItems(localIndex.getDatabase(), query, services) : [];
    if (searchTerms === undefined && !hasList && named.length === 0) {
      return undefined;
    }
    const g: Gathered = {
      facts: { pointInTime: !current, namePeople },
      state: asked ? state : undefined,
      byId: new Map(),
      passById: new Map(),
      rankedById: new Map(),
      supplementary: { ids: new Set(), full: false },
    };
    for (const { name, item } of named) {
      g.supplementary.ids.add(item.sourceId);
      addContextItems(g, [item], { kind: "quoted", query: name });
    }
    for (const { items, pass } of listings) addContextItems(g, items, pass);
    // These take the first places: what the question names, then the lists it asks for.
    const listed = [...g.byId.values()];
    const s = searchWithin({ g, localIndex, limit }, atMs, services, searched);
    const { items, retrieval, pointInTime } = await runPrimarySearch(
      localIndex,
      searchTerms,
      s.scope,
    );
    if (pointInTime !== undefined) searched?.push(pointInTime);
    const primary = items.filter((item) => !isOutsideState(g, item));
    addRankedResults(g, localIndex, primary.slice(0, limit), { kind: "primary-hybrid" });
    runQuotedSearches(s, query);
    if (!hasList) addRepositories(s, slugs);
    const fallbackTermFired =
      g.byId.size === 0 && searchTerms !== undefined ? runFallbackTerms(s, searchTerms) : undefined;
    // The no-name fallback is GONE (F1, fix 2). `searchRanked` with no `name` sets
    // `useFts = false` and returns arbitrary recent items, which were then handed to the model
    // under an authoritative "Indexed Nimbus context:" header inside a `<tool_output>` envelope.
    //
    // That is how `ask` answered a question about the user's Fargate log groups with a list of
    // `microsoft/winget-pkgs` CI runs: the term matched nothing, the fallback fetched whatever
    // was recent, `github_actions` is the highest-volume service, and the model answered the
    // question it was asked using the only data it was given — even tagging each row
    // "(GitHub Actions)". It reported its source honestly; the retrieval layer had asserted a
    // relevance it did not have. No prompt change fixes that, and no context is better than
    // confident, specific, false claims about someone's production infrastructure.
    //
    // The kind pass is not that fallback: it runs only when the question itself names a kind of
    // item, and adds only items of that kind. It reads the CURRENT rows, as the listings do.
    const kind = current
      ? gatherKindContext(localIndex, query, limit, { namePeople, services })
      : NO_KIND_CONTEXT;
    if (g.byId.size === 0 && kind.items.length === 0) {
      return undefined;
    }
    const { shown: chosen, pool } = chooseItems(g, kind, listed, primary, limit);
    const clock = { nowMs: Date.now(), zone: gatewayZone() };
    // Read from the current rows, so nothing on a point-in-time turn.
    const timed = current ? withTimes(localIndex.getDatabase(), chosen, clock) : chosen;
    const shown = current && namePeople ? withAssignees(localIndex.getDatabase(), timed) : timed;
    return {
      // `rank` is stripped before serialising (F12c). It is internal relevance ordering, the
      // envelope carries no schema to say so, and models reported it as data — "PR #414691 is
      // ranked 1st" for GitHub, and for CloudWatch an invented "priority within the RequiemNexus
      // infrastructure". Deleting the field works for every model; a prompt rule would not.
      text: `Indexed Nimbus context${kindShares(kind, shown).note}:\n${nowNote(shown, clock)}${wrapToolOutput(
        { service: "nimbus", tool: "localIndex.searchRanked" },
        stripInternalRankField(shown),
      )}`,
      given: shown.map(givenContextItem),
      truncation: truncationOf(
        g,
        kind,
        { listings, listed: listed.length, primary, retrieval },
        shown,
      ),
      explain: {
        searchTerms: searchTerms ?? "",
        primaryRetrieval: {
          ...retrieval,
          notes: retrievalNotes(searchTerms, retrieval),
        },
        ...(fallbackTermFired === undefined ? {} : { fallbackTermFired }),
        pool,
        discardedTail: summarizeDiscardedTail(pool),
      },
    };
  } catch (e) {
    runAskLog.warn({ err: e }, "failed to build local indexed context for local LLM");
    return undefined;
  }
}
