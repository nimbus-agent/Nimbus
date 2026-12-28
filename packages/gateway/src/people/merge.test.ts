import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { mergePeople, resolvePersonForSync } from "./linker.ts";
import { getPersonById } from "./person-store.ts";
import type { PersonSyncHints } from "./person-types.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = openMigratedMemoryDb();
  dbs.push(d);
  return d;
}

const person = (d: Database, hints: PersonSyncHints): string =>
  resolvePersonForSync(d, hints) ?? "";

function indexPr(d: Database, number: number, authorId: string): void {
  upsertIndexedItemForSync(
    { db: d, depth: "full" },
    {
      service: "github",
      type: "pr",
      externalId: `acme/shop#${String(number)}`,
      title: `PR ${String(number)}`,
      modifiedAt: 1,
      syncedAt: 1,
      authorId,
      metadata: { repo: "acme/shop", number },
    },
  );
}

function indexReview(d: Database, pr: number, reviewer: string): void {
  upsertIndexedItemForSync(
    { db: d, depth: "full" },
    {
      service: "github",
      type: "review",
      externalId: `acme/shop#${String(pr)}:review:${reviewer}`,
      title: "Review",
      modifiedAt: 1,
      syncedAt: 1,
      authorId: reviewer,
      metadata: { repo: "acme/shop", pr_number: pr },
    },
  );
}

/** Who did what, as the graph tells it: `<name> <relation> <title>`. */
const told = (d: Database): string[] =>
  (
    d
      .query(
        `SELECT p.label || ' ' || r.type || ' ' || t.label AS line FROM graph_relation r
           JOIN graph_entity p ON p.id = r.from_id AND p.type = 'person'
           JOIN graph_entity t ON t.id = r.to_id ORDER BY line`,
      )
      .all() as { line: string }[]
  ).map((r) => r.line);

const peopleInGraph = (d: Database): string[] =>
  (
    d.query("SELECT external_id AS id FROM graph_entity WHERE type = 'person'").all() as {
      id: string;
    }[]
  ).map((r) => r.id);

describe("merging two people", () => {
  test.each([
    ["the first", true],
    ["the second", false],
  ])("works when only %s has an address", (_which, firstHasIt) => {
    const d = db();
    const mail = person(d, { canonicalEmail: "sam@example.com", displayName: "Sam Lee" });
    const login = person(d, { githubLogin: "sam" });
    const [kept, gone] = firstHasIt ? [mail, login] : [login, mail];
    expect(mergePeople(d, kept, gone)).toBe(kept);
    expect(getPersonById(d, gone)).toBeNull();
    expect(getPersonById(d, kept)).toMatchObject({
      canonicalEmail: "sam@example.com",
      githubLogin: "sam",
      linked: true,
    });
  });

  test("what either did is told of the one who stays, each thing once", () => {
    const d = db();
    const kept = person(d, { canonicalEmail: "sam@example.com", displayName: "Sam Lee" });
    const gone = person(d, { githubLogin: "sam" });
    const other = person(d, { githubLogin: "kim" });
    indexPr(d, 1, gone);
    indexPr(d, 2, other);
    indexPr(d, 3, other);
    indexReview(d, 2, gone);
    indexReview(d, 3, gone);
    indexReview(d, 3, kept);
    mergePeople(d, kept, gone);
    expect(told(d)).toEqual([
      "Sam Lee authored PR 1",
      "Sam Lee reviewed PR 2",
      "Sam Lee reviewed PR 3",
      "kim authored PR 2",
      "kim authored PR 3",
    ]);
    expect(peopleInGraph(d).sort()).toEqual([kept, other].sort());
  });

  test("what both did keeps the later date, whoever it was", () => {
    const d = db();
    const kept = person(d, { canonicalEmail: "sam@example.com", displayName: "Sam Lee" });
    const gone = person(d, { githubLogin: "sam" });
    const other = person(d, { githubLogin: "kim" });
    for (const pr of [1, 2]) {
      indexPr(d, pr, other);
      indexReview(d, pr, kept);
      indexReview(d, pr, gone);
    }
    const setDate = d.query(
      `UPDATE graph_relation SET created_at = ? WHERE type = 'reviewed'
         AND from_id = (SELECT id FROM graph_entity WHERE external_id = ?)
         AND to_id = (SELECT id FROM graph_entity WHERE external_id = ?)`,
    );
    setDate.run(100, kept, "github:acme/shop#1");
    setDate.run(200, gone, "github:acme/shop#1");
    setDate.run(400, kept, "github:acme/shop#2");
    setDate.run(300, gone, "github:acme/shop#2");
    mergePeople(d, kept, gone);
    expect(
      d
        .query("SELECT created_at AS at FROM graph_relation WHERE type = 'reviewed' ORDER BY at")
        .all(),
    ).toEqual([{ at: 200 }, { at: 400 }]);
  });

  test("the graph shows the one who stays under the name they got", () => {
    const d = db();
    const kept = person(d, { canonicalEmail: "sam@example.com" });
    const gone = person(d, { githubLogin: "sam", displayName: "Sam Lee" });
    indexPr(d, 1, kept);
    indexPr(d, 2, gone);
    mergePeople(d, kept, gone);
    expect(told(d)).toEqual(["Sam Lee authored PR 1", "Sam Lee authored PR 2"]);
  });

  test("someone the graph does not know yet takes over the other's place in it", () => {
    const d = db();
    const kept = person(d, { canonicalEmail: "sam@example.com", displayName: "Sam Lee" });
    const gone = person(d, { githubLogin: "sam" });
    indexPr(d, 1, gone);
    mergePeople(d, kept, gone);
    expect(told(d)).toEqual(["Sam Lee authored PR 1"]);
    expect(peopleInGraph(d)).toEqual([kept]);
  });

  test("a merge that fails half-way changes nothing", () => {
    const d = db();
    const kept = person(d, { canonicalEmail: "sam@example.com" });
    const gone = person(d, { githubLogin: "sam" });
    indexPr(d, 1, gone);
    const before = [told(d), getPersonById(d, kept), getPersonById(d, gone)];
    d.run(
      "CREATE TRIGGER boom BEFORE DELETE ON graph_entity BEGIN SELECT RAISE(ABORT, 'forced'); END",
    );
    expect(() => mergePeople(d, kept, gone)).toThrow("forced");
    expect([told(d), getPersonById(d, kept), getPersonById(d, gone)]).toEqual(before);
    expect(d.query("SELECT author_id AS by FROM item").get()).toEqual({ by: gone });
  });
});
