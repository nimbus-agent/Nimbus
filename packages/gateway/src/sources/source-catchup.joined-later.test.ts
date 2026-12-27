import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { highestArrival } from "../index/item-arrival.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { catchupTypes, reconcileCatchupRows, scanArrivals } from "./source-catchup.ts";
import { type SourcePass, sourceTypesFor } from "./source-kinds.ts";

function freshIndex(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

function add(db: Database, service: string, type: string, modifiedAt: number): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId: `${service}-1`,
    title: "t",
    modifiedAt,
    syncedAt: modifiedAt,
    metadata: {},
  });
}

describe("a built-in type that joined after its items could be indexed", () => {
  const passes = ["decisions", "glossary"] satisfies SourcePass[];

  test.each(passes)(
    "is caught up from the first item by the %s pass when rows are behind",
    (pass) => {
      const db = freshIndex();
      const types = sourceTypesFor(pass);
      add(db, "monday", "issue", 1_000);
      reconcileCatchupRows(db, pass, types, new Set(types), highestArrival(db));
      expect(catchupTypes(db, pass, types)).toEqual([
        { serviceType: "monday:issue", arrivalSeq: 0 },
      ]);
    },
  );

  test.each(passes)("a first sync after a %s pass is the main scan's, and is read once", (pass) => {
    const db = freshIndex();
    const types = sourceTypesFor(pass);
    add(db, "slack", "message", 5_000);
    const main = highestArrival(db);
    reconcileCatchupRows(db, pass, types, new Set(types), main);
    // Older than everything the pass has read, and still ahead of its place.
    add(db, "monday", "issue", 1_000);
    const upTo = highestArrival(db);
    expect(scanArrivals(db, types, main, upTo, 10).map((r) => r.service)).toEqual(["monday"]);
    reconcileCatchupRows(db, pass, types, new Set(types), upTo);
    expect(catchupTypes(db, pass, types)).toEqual([]);
  });
});
