import type { RankedIndexItem } from "../../index/ranked-item.ts";
import type { SearchRetrieval } from "../../index/search-retrieval.ts";
import type { ContributingPass, LocalCandidate } from "../ask-explain-types.ts";
import type { AskedState } from "../asked-state.ts";
import { capPerService } from "../context-fairness.ts";
import type { ContextTruncation } from "../context-truncation-disclosure.ts";
import { buildCandidatePool } from "./candidate-pool.ts";
import type { LocalContextItem } from "./context-item.ts";
import { type KindContext, kindShares } from "./item-kinds.ts";
import type { Listing } from "./listed-items.ts";

/** Of everything one build gathered: what the model is given, and how much was left out. */

/**
 * How far the primary ranked search looks before the context is sliced to
 * `resolveLocalContextItemLimit`.
 *
 * The context budget defaults to 8; this exists only so the answer can SAY how much it left out.
 * Before it, the search itself asked for 8, so nothing downstream could tell "8 matches" from
 * "800 matches, of which you are seeing 8" — and `ask` served the second as the first.
 *
 * A ceiling rather than a full count because the ranked search fuses FTS with vector hits and
 * has no cheap `COUNT(*)`. When the probe comes back full the total is reported as a FLOOR
 * ("at least 100"), never as an exact number the query cannot support.
 */
export const LOCAL_CONTEXT_TOTAL_PROBE_LIMIT = 100;

/** Whether an item may carry its own time and its author's name: see `LocalContextItem`. */
export type ItemFacts = { readonly pointInTime: boolean; readonly namePeople: boolean };

/** What the build has gathered so far, by id, with the pass that first found each item. */
export type Gathered = {
  readonly facts: ItemFacts;
  /** Set when the question asks for a state and the listing found items in it: no other state is added then. */
  readonly state: AskedState | undefined;
  readonly byId: Map<string, Omit<LocalContextItem, "rank">>;
  readonly passById: Map<string, ContributingPass>;
  /** The scores survive ONLY here: `formatContextItem` drops them, and `byId` never gets them back (spec §2.4). */
  readonly rankedById: Map<string, RankedIndexItem>;
  /**
   * What the supplementary passes (quoted, repository, fallback) returned: every id, also one the
   * primary pass had gathered first, and whether any pass came back as long as its limit.
   * `passById` says who found an item FIRST. That is provenance, and counting it left out a quoted
   * match the primary search happened to return too.
   */
  readonly supplementary: { readonly ids: Set<string>; full: boolean };
};

/**
 * Shares the places, and says of every candidate whether it got one.
 *
 * The kind items (`item-kinds.ts`) come first and are reserved: the question named them, and the
 * service round-robin would cut them whenever several services have keyword hits. An item both they
 * and a search found is shown once, as a kind item, and with no score: beside the others of its kind,
 * which were never scored, one score would misplace it.
 */
export function chooseItems(
  g: Gathered,
  kind: KindContext,
  listed: readonly Omit<LocalContextItem, "rank">[],
  primary: readonly RankedIndexItem[],
  limit: number,
): { readonly shown: LocalContextItem[]; readonly pool: LocalCandidate[] } {
  const notKind = (item: { readonly sourceId: string }) => !kind.typeById.has(item.sourceId);
  // A list asked for takes the places next: sharing them would cut the very items the question is about.
  const room = limit - kind.items.length;
  const first = capPerService(listed.filter(notKind), room);
  const others = [...g.byId.values()].slice(listed.length).filter(notKind);
  // Round-robin across services before slicing (F12b): `github_actions` held 11,979 items to
  // `github`'s 214 on the audited index, so the eight highest-ranked were all CI runs and a
  // question about a repo never saw a PR.
  const shown = [...kind.items, ...first, ...capPerService(others, room - first.length)].map(
    (item, idx) => ({ ...item, rank: idx + 1 }),
  );
  const byId = new Map(
    [...kind.items, ...[...g.byId.values()].filter(notKind)].map((item) => [item.sourceId, item]),
  );
  const passById = new Map(g.passById);
  const rankedById = new Map(g.rankedById);
  for (const [id, type] of kind.typeById) {
    passById.set(id, { kind: "item-kind", type });
    rankedById.delete(id);
  }
  const shownIds = new Set(shown.map((i) => i.sourceId));
  return {
    shown,
    pool: buildCandidatePool({ byId, passById, rankedById, primary, shownIds, limit }),
  };
}

/**
 * How many items MATCH, for the truncation note ("given 8 indexed items, but N match").
 *
 * Keyword ranking: every primary result holds the words, so the probe's length is the count, and
 * `byId` can exceed it (the quoted-query and repository passes add items the primary missed).
 *
 * Vector ranking: the primary result is as long as the probe asked for whatever the question was,
 * because a nearest neighbour exists for every query. Counting those made the note read "but 36
 * match" (the whole index) under every answer. What matches is what the keyword arm found, or what
 * the supplementary passes found, all of which are keyword reads. A relevant item that shares no
 * word with the question is not counted: nothing here can tell it from an unrelated neighbour.
 *
 * Every item of a kind the question named matches too, and is counted once: an item of that type
 * the words also found is left out of the word count. Under vector ranking the keyword arm gives a
 * number and no ids, so what the two share is unknown, and the larger of them is a floor.
 *
 * Either way the total is a floor, never an upper bound on what the index holds. It is SAID to be
 * one (`atLeast`) when a search that feeds it came back as long as its limit: the primary probe,
 * or a supplementary pass, each of which stops at its own limit and may have left matches out.
 *
 * `others`: how many of them are of no kind the question named; undefined when that is not known.
 */
function matchTotal(
  g: Gathered,
  kind: KindContext,
  primary: readonly RankedIndexItem[],
  retrieval: SearchRetrieval,
): { readonly total: number; readonly atLeast: boolean; readonly others: number | undefined } {
  const kindTypes = new Set(kind.typeById.values());
  const isOther = (type: string | undefined) => type === undefined || !kindTypes.has(type);
  const keywordMatches = retrieval.vectorRanked ? retrieval.keywordMatches : undefined;
  if (keywordMatches === undefined) {
    const found = primary.filter((item) => isOther(item.indexedType)).length;
    const gathered = [...g.byId.values()].filter((item) => isOther(item.indexedType)).length;
    const others = Math.max(found, gathered);
    const atLeast = primary.length >= LOCAL_CONTEXT_TOTAL_PROBE_LIMIT || g.supplementary.full;
    return { total: others + kind.total, atLeast, others: atLeast ? undefined : others };
  }
  const supplementary = [...g.supplementary.ids].filter((id) =>
    isOther(g.byId.get(id)?.indexedType),
  ).length;
  return {
    total: Math.max(keywordMatches, supplementary + kind.total),
    atLeast:
      keywordMatches >= LOCAL_CONTEXT_TOTAL_PROBE_LIMIT ||
      g.supplementary.full ||
      (kind.total > 0 && keywordMatches > 0),
    others: keywordMatches > 0 || g.supplementary.full ? undefined : supplementary,
  };
}

/** What was given of what matches. For a list asked for, the list is what matches. */
export function truncationOf(
  g: Gathered,
  kind: KindContext,
  from: {
    readonly listings: readonly Listing[];
    readonly listed: number;
    readonly primary: readonly RankedIndexItem[];
    readonly retrieval: SearchRetrieval;
  },
  items: readonly LocalContextItem[],
): ContextTruncation {
  const shown = items.length;
  const { share, given } = kindShares(kind, items);
  // A listing as long as its limit may have left some out: how many others match is then not known.
  const cutList = from.listings.some((l) => l.items.length >= LOCAL_CONTEXT_TOTAL_PROBE_LIMIT);
  const { others, ...matches } =
    from.listings.length === 0
      ? matchTotal(g, kind, from.primary, from.retrieval)
      : {
          total: Math.max(from.listed + kind.total, shown),
          atLeast: cutList,
          others: cutList ? undefined : from.listed,
        };
  // Said when only items of the kind were left out, or when the totals would say nothing was.
  const onlyKind = others !== undefined && others <= shown - given;
  const said = share !== undefined && (onlyKind || matches.total <= shown);
  return { shown, ...matches, ...(said ? { kindShare: share } : {}) };
}
