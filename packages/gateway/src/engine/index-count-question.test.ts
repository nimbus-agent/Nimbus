import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../index/local-index.ts";
import {
  asksForEveryItem,
  countQuestionType,
  indexCountFor,
  indexCountLine,
} from "./index-count-question.ts";

/**
 * F23 — `nimbus ask "how many PRs are in the index?"` answered "3", then "2.2 PRs: Wingetbot PR
 * Triage (queued) and Wingetbot PR Triage (pending)", then nothing. Ground truth: 173.
 *
 * `2.2` is the tell — no arithmetic over any set yields it, so nothing was being counted. And the
 * two items named as PRs were `github_actions` workflow runs, F12b's swamping putting non-PR rows
 * into the context of a question explicitly about PRs.
 */

const openDbs: Database[] = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function dbWith(rows: ReadonlyArray<{ id: string; type: string }>): Database {
  const db = new Database(":memory:");
  openDbs.push(db);
  LocalIndex.ensureSchema(db);
  for (const r of rows) {
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at)
       VALUES (?, 'github', ?, ?, 't', '', 1, 1)`,
      [r.id, r.type, r.id],
    );
  }
  return db;
}

describe("countQuestionType", () => {
  test.each([
    ["how many PRs are in the index?", "pr"],
    ["how many pull requests do I have", "pr"],
    ["number of issues indexed", "issue"],
    ["count of deployments", "deployment"],
  ])("%s -> %s", (q, expected) => {
    expect(countQuestionType(q)).toBe(expected);
  });

  test("a count question naming no indexed type counts all items", () => {
    expect(countQuestionType("how many things are indexed?")).toBeNull();
  });

  test.each([
    ["list my PRs", "an enumeration, which is F14's territory"],
    ["what changed in billing?", "an ordinary question"],
    ["which PRs did not touch src?", "a negation, which is F20/F21's"],
  ])("%s is not a count question (%s)", (q) => {
    expect(countQuestionType(q)).toBeUndefined();
  });
});

describe("indexCountFor", () => {
  test("counts only the type asked about", () => {
    // The exact failure: workflow runs outnumbered PRs 11,361 to 213, and the model counted the
    // runs it had been handed.
    const db = dbWith([
      { id: "a", type: "pr" },
      { id: "b", type: "pr" },
      { id: "c", type: "ci_run" },
      { id: "d", type: "ci_run" },
    ]);
    expect(indexCountFor(db, "how many PRs?")).toEqual({ itemType: "pr", total: 2 });
  });

  test("returns undefined for a non-count question, so nothing is appended", () => {
    expect(indexCountFor(dbWith([]), "what changed in billing?")).toBeUndefined();
  });

  test("a count question naming no indexed type counts EVERY item", () => {
    // `countQuestionType` returns `null` for "how many things are indexed?" — a real, answerable
    // number rather than a guess at which type was meant. This is the arm that answers it.
    const db = dbWith([
      { id: "a", type: "pr" },
      { id: "b", type: "ci_run" },
    ]);
    expect(indexCountFor(db, "how many things are indexed?")).toEqual({
      itemType: null,
      total: 2,
      everyItemAsked: true,
    });
  });

  test("a question about a kind Nimbus cannot count is not marked as asking for every item", () => {
    const db = dbWith([{ id: "a", type: "pr" }]);
    expect(indexCountFor(db, "how many files are indexed?")).toEqual({ itemType: null, total: 1 });
  });

  test("an unreadable index says nothing rather than asserting 0", () => {
    // A count that cannot be read is not a count that is zero. Saying nothing leaves the model's
    // answer unqualified, which is where F23 started — but appending "0" would be a specific
    // claim, and a wrong specific claim is what F23 IS.
    const db = dbWith([]);
    db.close();
    expect(indexCountFor(db, "how many PRs?")).toBeUndefined();
  });

  test("commits are counted whichever connector indexed them", () => {
    // A local repository's commits are `git_commit` items; "how many commits" counted only the
    // `commit` type and answered 0 on an index holding 25 of them.
    const db = dbWith([
      { id: "a", type: "git_commit" },
      { id: "b", type: "git_commit" },
      { id: "c", type: "commit" },
      { id: "d", type: "code_symbol" },
    ]);
    expect(indexCountFor(db, "how many commits are there?")).toEqual({
      itemType: "commit",
      total: 3,
    });
  });

  test("zero is a real answer and is reported", () => {
    expect(indexCountFor(dbWith([{ id: "c", type: "ci_run" }]), "how many PRs?")).toEqual({
      itemType: "pr",
      total: 0,
    });
  });
});

describe("asksForEveryItem", () => {
  test.each([
    "how many things are indexed?",
    "how many items are in the index",
    "number of items in my index",
    "how many entries does the index hold?",
    "total number of indexed items",
  ])("%s asks for the size of the index", (q) => {
    expect(asksForEveryItem(q)).toBe(true);
  });

  test.each([
    ["how many files are indexed?", "names a kind Nimbus cannot count"],
    ["how many items mention billing?", "asks which items say something, not how many there are"],
    ["how many people are on the team?", "is not about the index"],
    ["how many PRs are indexed?", "names a kind that is counted on its own"],
    ["list the items in the index", "is not a count question"],
  ])("%s does not (%s)", (q) => {
    expect(asksForEveryItem(q)).toBe(false);
  });
});

describe("indexCountLine", () => {
  test("states the number and that it is not the model's", () => {
    const line = indexCountLine({ itemType: "pr", total: 173 });
    expect(line).toContain("173");
    expect(line).toContain("not the model's estimate");
  });

  test("the all-items line names no type, and says it does not answer the question", () => {
    // "How many files are in this repository?" got "Counted from the index: 36 indexed items.
    // This number is a direct query, not the model's estimate": the size of the index, presented
    // as the answer. The repository had 40 files.
    const line = indexCountLine({ itemType: null, total: 13183 });
    expect(line).toContain("Counted from the index: **13183** indexed items of every type");
    expect(line).toContain("not a count of what was asked");
    expect(line).not.toContain("`");
  });

  test("the all-items line is the answer when the question asked for the size of the index", () => {
    // "How many things are indexed?" was answered with the total and then told that the total
    // "is not a count of what was asked".
    const line = indexCountLine({ itemType: null, total: 36, everyItemAsked: true });
    expect(line).toContain("Counted from the index: **36** indexed items of every type");
    expect(line).toContain("not the model's estimate");
    expect(line).not.toContain("not a count of what was asked");
  });

  test("a word counted over several storage types is named by the word, with its types", () => {
    // "3 indexed `commit` items" for one `commit` row and two `git_commit` rows.
    const line = indexCountLine({ itemType: "commit", total: 3 });
    expect(line).toContain(
      "**3** indexed commits (items of type `commit` or `git_commit`). This number",
    );
    expect(line).not.toContain("`commit` items");
    expect(indexCountLine({ itemType: "commit", total: 1 })).toContain("**1** indexed commit (");
  });

  test("the all-items line reads correctly for one item", () => {
    expect(indexCountLine({ itemType: null, total: 1 })).toContain(
      "**1** indexed item of every type",
    );
  });

  test("singular reads correctly", () => {
    expect(indexCountLine({ itemType: "pr", total: 1 })).toContain("indexed `pr` item.");
    expect(indexCountLine({ itemType: "pr", total: 2 })).toContain("indexed `pr` items.");
  });
});
