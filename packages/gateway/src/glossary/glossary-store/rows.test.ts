import { describe, expect, test } from "bun:test";
import { parseJsonArray, type Row, toTerm } from "./rows.ts";

const ROW: Row = {
  term_key: "cdr",
  display_term: "CDR",
  status: "consolidated",
  definition: "Call detail record",
  definition_source: "llm",
  definition_local: 1,
  doc_freq: 4,
  service_spread: 2,
  score: 1.5,
  form: "acronym",
  first_seen_at: 1,
  last_seen_at: 2,
  top_sources: '[{"itemId":"i1"}]',
  synonyms: '["call record"]',
  near_misses: "[]",
  consolidated_at: 3,
  stats_verified_at: 4,
  updated_at: 5,
};

describe("parseJsonArray", () => {
  test("answers an empty list for text that is not a JSON array", () => {
    for (const raw of ["", "{", "{}", "7", "null"]) expect(parseJsonArray(raw)).toEqual([]);
    expect(parseJsonArray<number>("[1,2]")).toEqual([1, 2]);
  });
});

describe("toTerm", () => {
  test("maps the stored columns, reading the list columns", () => {
    const term = toTerm(ROW);
    expect(term.termKey).toBe("cdr");
    expect(term.definitionLocal).toBe(true);
    expect(term.synonyms).toEqual(["call record"]);
    expect(term.nearMisses).toEqual([]);
    expect(term.consolidatedAt).toBe(3);
  });

  test("keeps a row whose list columns are damaged, with empty lists", () => {
    const term = toTerm({ ...ROW, definition_local: 0, top_sources: "{", synonyms: "1" });
    expect(term.definitionLocal).toBe(false);
    expect(term.topSources).toEqual([]);
    expect(term.synonyms).toEqual([]);
  });
});
