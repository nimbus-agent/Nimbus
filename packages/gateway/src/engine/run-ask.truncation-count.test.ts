/**
 * The "this answer was given N indexed items, but M match" note counted, under semantic ranking,
 * every nearest neighbour the vector search returned. On a small index that is the whole index, so
 * the note read "given 8 indexed items, but 36 match" under every answer, also for a question about
 * the weather. A nearest neighbour is not a match: the count is now what the keyword arm found.
 */
import { describe, expect, test } from "bun:test";
import type { LocalIndex } from "../index/local-index.ts";
import type { RankedIndexItem } from "../index/ranked-item.ts";
import type { SearchRankedResult, SearchRetrieval } from "../index/search-retrieval.ts";
import { contextTruncationLine } from "./context-truncation-disclosure.ts";
import { buildLocalIndexedContextForTest } from "./run-ask.ts";

const VECTOR: SearchRetrieval = { vectorRanked: true, reason: null, partial: null, backfill: null };
const KEYWORD: SearchRetrieval = {
  vectorRanked: false,
  reason: "no_embedding_runtime",
  partial: null,
  backfill: null,
};

function hit(i: number): RankedIndexItem {
  return {
    id: `fs:${String(i)}`,
    service: "filesystem",
    itemType: "file",
    name: `file ${String(i)}`,
    score: 1 - i / 1000,
    indexPrimaryKey: `fs:${String(i)}`,
    indexedType: "file",
  };
}

/**
 * `quoted` items come back from every supplementary search, numbered from `quotedFrom`: 500 keeps
 * them apart from the primary results, 0 makes them the items the primary search returned too.
 */
function indexWith(
  primary: number,
  retrieval: SearchRetrieval,
  quoted = 0,
  quotedFrom = 500,
): LocalIndex {
  return {
    searchRankedAsync: (): Promise<SearchRankedResult> =>
      Promise.resolve({ items: Array.from({ length: primary }, (_, i) => hit(i)), retrieval }),
    searchRanked: (): RankedIndexItem[] =>
      Array.from({ length: quoted }, (_, i) => hit(quotedFrom + i)),
    getBodyPreview: (): string | undefined => undefined,
    getDatabase: () => ({ query: () => ({ all: () => [] }) }),
  } as unknown as LocalIndex;
}

async function truncationOf(
  index: LocalIndex,
  question = "weather tel aviv",
): Promise<{ shown: number; total: number; atLeast: boolean } | undefined> {
  // The counts below assume the default context budget of 8.
  const prev = process.env["NIMBUS_ASK_CONTEXT_ITEMS"];
  delete process.env["NIMBUS_ASK_CONTEXT_ITEMS"];
  try {
    return (await buildLocalIndexedContextForTest(index, question))?.truncation;
  } finally {
    if (prev !== undefined) process.env["NIMBUS_ASK_CONTEXT_ITEMS"] = prev;
  }
}

describe("ask's truncation count under semantic ranking", () => {
  test("nearest neighbours that hold none of the words are not matches: no note", async () => {
    const t = await truncationOf(indexWith(36, { ...VECTOR, keywordMatches: 0 }));
    expect(t).toEqual({ shown: 8, total: 0, atLeast: false });
    expect(t === undefined ? "" : contextTruncationLine(t)).toBeUndefined();
  });

  test("the count is the keyword matches, not the neighbours", async () => {
    const t = await truncationOf(indexWith(36, { ...VECTOR, keywordMatches: 16 }));
    expect(t).toEqual({ shown: 8, total: 16, atLeast: false });
    expect(t === undefined ? "" : contextTruncationLine(t)).toContain(
      "given 8 indexed items, but 16 match",
    );
  });

  test("keyword matches that all fit are not a truncation", async () => {
    const t = await truncationOf(indexWith(36, { ...VECTOR, keywordMatches: 5 }));
    expect(t === undefined ? "" : contextTruncationLine(t)).toBeUndefined();
  });

  test("a keyword arm that filled its page is a floor", async () => {
    const t = await truncationOf(indexWith(100, { ...VECTOR, keywordMatches: 100 }));
    expect(t).toEqual({ shown: 8, total: 100, atLeast: true });
  });

  test("items a quoted search found are matches too", async () => {
    const t = await truncationOf(
      indexWith(36, { ...VECTOR, keywordMatches: 0 }, 8),
      'what is "tel aviv" weather',
    );
    expect(t?.total).toBe(8);
  });

  test("a quoted match the primary search returned first is still counted", async () => {
    // The count read who found each item FIRST, so five quoted matches that were also among the
    // nearest neighbours counted as none.
    const t = await truncationOf(
      indexWith(36, { ...VECTOR, keywordMatches: 0 }, 5, 0),
      'what is "tel aviv" weather',
    );
    expect(t).toEqual({ shown: 8, total: 5, atLeast: false });
  });

  test("a quoted search that came back as long as its limit makes the count a floor", async () => {
    // Each quoted search stops at the context budget (8), so eight results may not be all of them.
    const full = await truncationOf(
      indexWith(100, { ...VECTOR, keywordMatches: 0 }, 8),
      'what is "tel aviv" weather',
    );
    expect(full).toEqual({ shown: 8, total: 8, atLeast: true });
    const short = await truncationOf(
      indexWith(100, { ...VECTOR, keywordMatches: 0 }, 7),
      'what is "tel aviv" weather',
    );
    expect(short).toEqual({ shown: 8, total: 7, atLeast: false });
  });

  test("keyword-only ranking also reports a floor after a full quoted search", async () => {
    const t = await truncationOf(indexWith(20, KEYWORD, 8), 'what is "tel aviv" weather');
    expect(t).toEqual({ shown: 8, total: 20, atLeast: true });
  });

  test("a vector-ranked result that carries no keyword count keeps the old count", async () => {
    expect(await truncationOf(indexWith(36, VECTOR))).toEqual({
      shown: 8,
      total: 36,
      atLeast: false,
    });
  });

  test("keyword-only ranking is unchanged: every result is a match", async () => {
    expect(await truncationOf(indexWith(20, KEYWORD))).toEqual({
      shown: 8,
      total: 20,
      atLeast: false,
    });
  });
});
