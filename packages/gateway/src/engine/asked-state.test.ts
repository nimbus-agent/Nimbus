import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type AskedState,
  askedState,
  excludesState,
  isInState,
  stateCondition,
  withoutStateWords,
} from "./asked-state.ts";

describe("askedState", () => {
  test.each([
    ["What is open?", "open"],
    ["which were Merged", "merged"],
    ["closed issues", "closed"],
    ["open or closed?", undefined],
    ["the open-source policy", undefined],
    ["read docs/open.md", undefined],
    ["who opened it", undefined],
    ['which issues mention "closed"?', undefined],
    ['open issues that mention "closed"', "open"],
    ["which are not closed?", undefined],
    ["which PRs aren't merged", undefined],
    ["everything except the closed ones", undefined],
    ["not yet merged", undefined],
    ["merged, not on GitHub", "merged"],
  ] as const)("%s", (question, expected) => {
    expect(askedState(question)).toBe(expected);
  });
});

test("a state that is left out is told apart from none", () => {
  expect(excludesState("which are not closed?")).toBe(true);
  expect(excludesState("which are closed?")).toBe(false);
  expect(excludesState('not "closed"')).toBe(false);
});

test("state words leave the search text, quoted ones stay", () => {
  const rest = withoutStateWords('open issues about "open basket" merged');
  expect(rest.replaceAll(/\s+/g, " ").trim()).toBe('issues about "open basket"');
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
      // NULL where nothing is known: a list can keep those beside the ones in the state.
      const row = db.query(`SELECT ${c.sql} IS NULL AS unknown FROM item`).get(...c.params);
      expect(row).toEqual({ unknown: known ? 0 : 1 });
    }
    db.close();
  });
});
