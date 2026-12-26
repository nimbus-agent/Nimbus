import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { extractMondayItemRefs } from "./graph-refs.ts";
import { regraphAllItems } from "./regraph.ts";

const URL_10 = "https://acme.monday.com/boards/1/pulses/1234567890";

function freshDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

function seedItem(db: Database, url: string | null = URL_10): void {
  upsertIndexedItem(db, {
    service: "monday",
    type: "issue",
    externalId: "1234567890",
    title: "Retry backoff",
    url,
    modifiedAt: 1,
    syncedAt: 1,
    metadata: {},
  });
}

function seedPr(db: Database, title: string, bodyPreview: string): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/app#1",
    title,
    bodyPreview,
    modifiedAt: 2,
    syncedAt: 2,
    metadata: { repo: "acme/app" },
  });
}

function resolved(db: Database): string[] {
  return (
    db
      .query(
        `SELECT e.external_id AS ext FROM graph_relation r
           JOIN graph_entity e ON e.id = r.to_id WHERE r.type = 'resolves'`,
      )
      .all() as { ext: string }[]
  ).map((r) => r.ext);
}

describe("a pull request that names a monday.com item's address", () => {
  test.each([
    ["in the title", `Fix ${URL_10}`, ""],
    ["in the text", "Fix", `Closes [the item](${URL_10}).`],
  ])("links to it, %s", (_where, title, body) => {
    const db = freshDb();
    seedItem(db);
    seedPr(db, title, body);
    expect(resolved(db)).toEqual(["monday:1234567890"]);
  });

  test.each([
    ["a bare number", "Closes 1234567890 and #1234567890"],
    ["another account's address", "https://other.monday.com/boards/1/pulses/1234567890"],
    ["a look-alike host", "https://acme.monday.com.evil.example/boards/1/pulses/1234567890"],
    ["an unindexed item", "https://acme.monday.com/boards/1/pulses/999"],
  ])("does not link from %s", (_what, body) => {
    const db = freshDb();
    seedItem(db);
    seedPr(db, "Fix", body);
    expect(resolved(db)).toEqual([]);
  });

  test("a row whose own address is on another host is not linked", () => {
    const db = freshDb();
    seedItem(db, "https://other.monday.com/boards/1/pulses/1234567890");
    seedPr(db, "Fix", URL_10);
    expect(resolved(db)).toEqual([]);
  });

  test("only the first 512 characters are read, and a cut number names nothing", () => {
    const db = freshDb();
    seedItem(db);
    seedPr(db, "Fix", `${"x ".repeat(300)}${URL_10}`);
    expect(resolved(db)).toEqual([]);
    expect(extractMondayItemRefs(URL_10, true)).toEqual([]);
    expect(extractMondayItemRefs(`${URL_10} and more`, true)).toHaveLength(1);
    expect(extractMondayItemRefs(URL_10, false)).toHaveLength(1);
  });

  test("a pull request stored before its item links at a regraph", () => {
    const db = freshDb();
    seedPr(db, "Fix", URL_10);
    seedItem(db);
    expect(resolved(db)).toEqual([]);
    regraphAllItems(db);
    expect(resolved(db)).toEqual(["monday:1234567890"]);
  });
});
