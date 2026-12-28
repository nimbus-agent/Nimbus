import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { Embedder } from "../../src/embedding/types.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../../src/index/sqlite-vec-load.ts";
import { demoItems, openDemoIndex } from "./search-quality/demo-index.ts";
import { QUESTIONS, type Question } from "./search-quality/questions.ts";
import { isAnswer, rankOf, score } from "./search-quality/score.ts";

function vecAvailable(): boolean {
  const db = new Database(":memory:");
  try {
    tryLoadSqliteVec(db);
    return isVecLoaded(db);
  } finally {
    db.close();
  }
}

describe("the search quality questions", () => {
  test("there are fifty different ones, and every answer is an item of the demo data", () => {
    expect(QUESTIONS).toHaveLength(50);
    expect(new Set(QUESTIONS.map((q) => q.query)).size).toBe(50);
    const titles = demoItems().map((i) => i.title);
    for (const q of QUESTIONS) {
      for (const answer of q.answers) {
        const found = titles.some((t) => t.startsWith(answer));
        expect({ query: q.query, answer, found }).toEqual({ query: q.query, answer, found: true });
      }
    }
  });
});

describe("the score", () => {
  const q: Question = { kind: "words", query: "x", answers: ["Right"] };

  test("a right answer counts by its place, a review of it too, and only in the first ten", () => {
    expect(isAnswer(q, "Review: Right one")).toBe(true);
    expect(isAnswer(q, "Not Right")).toBe(false);
    expect(rankOf(q, ["Wrong", "Right"]).rank).toBe(2);
    expect(rankOf(q, [...Array<string>(10).fill("Wrong"), "Right"]).rank).toBeNull();
  });

  test("it is the mean of 1/place, with 0 for a miss", () => {
    const ranked = [1, 2, null].map((rank) => ({ question: q, rank }));
    expect(score(ranked)).toEqual({ questions: 3, mrr: 0.5, first: 1, found: 2 });
    expect(score([]).mrr).toBe(0);
  });
});

/** A stand-in model: texts that hold "FX" share one direction, all others another. */
const fxEmbedder: Embedder = {
  model: "fx",
  dims: 384,
  isLocal: true,
  embed: async (texts) =>
    texts.map((t) => {
      const v = new Float32Array(384);
      v[t.includes("FX") ? 0 : 1] = 1;
      return v;
    }),
};

test.skipIf(!vecAvailable())(
  "the three modes search the demo index through the real code",
  async () => {
    const index = await openDemoIndex(fxEmbedder);
    try {
      const fx = "Cache FX rates for five minutes";
      expect((await index.search("keyword", "FX rates"))[0]).toContain(fx);
      // No item holds "zzz": only the vector half can answer.
      expect(await index.search("keyword", "FX zzz")).toEqual([]);
      expect((await index.search("vector", "FX zzz"))[0]).toContain(fx);
      expect((await index.search("both", "FX zzz"))[0]).toContain(fx);
    } finally {
      index.close();
    }
  },
);
