import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { catchupTypes, reconcileCatchupRows } from "./source-catchup.ts";
import { type SourcePass, sourceTypesFor } from "./source-kinds.ts";

const MAIN = { watermarkMs: 5_000, watermarkId: "z" };

function reconciled(pass: SourcePass, itemAt?: number) {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  if (itemAt !== undefined) {
    upsertIndexedItem(db, {
      service: "monday",
      type: "issue",
      externalId: "1",
      title: "t",
      modifiedAt: itemAt,
      syncedAt: itemAt,
      metadata: {},
    });
  }
  const types = sourceTypesFor(pass);
  reconcileCatchupRows(db, pass, types, new Set(types), MAIN);
  return catchupTypes(db, pass, types);
}

describe("a built-in type that joined after its items could be indexed", () => {
  const passes = ["decisions", "glossary"] satisfies SourcePass[];

  test.each(passes)(
    "is caught up from the beginning by the %s pass when rows are behind",
    (pass) => {
      expect(reconciled(pass, 1_000)).toEqual([
        { serviceType: "monday:issue", watermarkMs: 0, watermarkId: "" },
      ]);
    },
  );

  test.each(passes)(
    "is caught up by the %s pass when its first sync comes after a pass",
    (pass) => {
      const db = new Database(":memory:");
      LocalIndex.ensureSchema(db);
      const types = sourceTypesFor(pass);
      const reconcile = () => reconcileCatchupRows(db, pass, types, new Set(types), MAIN);
      reconcile();
      upsertIndexedItem(db, {
        service: "monday",
        type: "issue",
        externalId: "1",
        title: "t",
        modifiedAt: 1_000,
        syncedAt: 6_000,
        metadata: {},
      });
      reconcile();
      expect(catchupTypes(db, pass, types)).toEqual([
        { serviceType: "monday:issue", watermarkMs: 0, watermarkId: "" },
      ]);
    },
  );

  test.each(passes)("costs the %s pass nothing with no such row behind it", (pass) => {
    expect(reconciled(pass)).toEqual([]);
    expect(reconciled(pass, 9_000)).toEqual([]);
  });
});
