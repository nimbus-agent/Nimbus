import type { Database } from "bun:sqlite";
import { givenContextItem } from "../answer-guard/given-items.ts";
import { stripInternalRankField } from "../context-fairness.ts";
import { wrapToolOutput } from "../tool-output-envelope.ts";
import { buildCandidatePool, summarizeDiscardedTail } from "./candidate-pool.ts";
import type { LocalContextItem } from "./context-item.ts";
import { nowNote, withTimes } from "./item-times.ts";
import {
  LIST_ONLY_NOTE,
  type LocalIndexedContext,
  NO_SEARCH,
  resolveLocalContextItemLimit,
} from "./local-context.ts";

type Item = Omit<LocalContextItem, "rank">;

/** The answer to a question that a list answers, and the line Nimbus adds under it. */
export type ListAnswer = {
  /** Undefined when the list is empty. */
  readonly context: LocalIndexedContext | undefined;
  readonly line: string;
};

/** The context of a question that is nothing but a list: the first of `items`, and no word search. */
export function listContext(
  db: Database,
  list: {
    readonly title: string;
    readonly items: readonly Item[];
    /** How many there are; undefined when only those shown were asked for. */
    readonly total: number | undefined;
  },
  clock: { readonly nowMs: number; readonly zone: string },
  more: (items: readonly Item[]) => readonly Item[] = (items) => items,
): LocalIndexedContext {
  const { title, items, total } = list;
  const limit = resolveLocalContextItemLimit();
  const shown = more(withTimes(db, items.slice(0, limit), clock)).map((item, i) => ({
    ...item,
    rank: i + 1,
  }));
  const pool = buildCandidatePool({
    byId: new Map(items.map((item) => [item.sourceId, item])),
    passById: new Map(items.map((item) => [item.sourceId, { kind: "listed" }])),
    rankedById: new Map(),
    primary: [],
    shownIds: new Set(shown.map((item) => item.sourceId)),
    limit,
  });
  return {
    text: `Indexed Nimbus context (${title}):\n${nowNote(shown, clock)}${wrapToolOutput(
      { service: "nimbus", tool: "localIndex.searchRanked" },
      stripInternalRankField(shown),
    )}`,
    given: shown.map(givenContextItem),
    truncation: { shown: shown.length, total: total ?? shown.length, atLeast: false },
    explain: {
      searchTerms: "",
      primaryRetrieval: { ...NO_SEARCH, notes: [LIST_ONLY_NOTE] },
      pool,
      discardedTail: summarizeDiscardedTail(pool),
    },
  };
}
