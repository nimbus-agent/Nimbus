import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type AskedState, askedState, isInState, stateCondition } from "./asked-state.ts";

describe("askedState", () => {
  test.each([
    ["What is open?", "open"],
    ["which were Merged", "merged"],
    ["closed issues", "closed"],
    ["open or closed?", undefined],
    ["the open-source policy", undefined],
    ["read docs/open.md", undefined],
    ["who opened it", undefined],
  ] as const)("%s", (question, expected) => {
    expect(askedState(question)).toBe(expected);
  });
});

describe("isInState and stateCondition", () => {
  const CASES: readonly [string | null, readonly AskedState[], known: boolean][] = [
    ['{"state":"open"}', ["open"], true],
    ['{"state":"merged"}', ["merged"], true],
    ['{"state":"closed","status_category":"todo"}', ["closed"], true],
    ['{"status_category":"todo"}', ["open"], true],
    ['{"status_category":"in_progress"}', ["open"], true],
    ['{"status_category":"done"}', ["closed"], true],
    ['{"status_category":"canceled"}', ["closed"], true],
    ['{"status_category":"unknown"}', [], false],
    ["{}", [], false],
    ["not json", [], false],
    [null, [], false],
  ];
  test.each(CASES)("%s", (metadata, states, known) => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE item (metadata TEXT)");
    db.query("INSERT INTO item VALUES (?)").run(metadata);
    const parsed = metadata?.startsWith("{") ? JSON.parse(metadata) : undefined;
    for (const state of ["open", "closed", "merged"] as const) {
      const c = stateCondition(state);
      const found = db.query(`SELECT 1 FROM item WHERE ${c.sql}`).all(...c.params).length > 0;
      expect(found).toBe(states.includes(state));
      expect(isInState(parsed, state)).toBe(known ? states.includes(state) : undefined);
    }
    db.close();
  });
});
