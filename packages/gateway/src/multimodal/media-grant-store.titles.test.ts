import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import {
  createGrant,
  listActiveGrants,
  listActiveGrantsWithTitles,
  revokeGrant,
} from "./media-grant-store.ts";

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

const grant = (itemId: string, modelVendor: string, nowMs: number) =>
  createGrant(db, { itemId, modality: "image", modelVendor, nowMs });

describe("listActiveGrantsWithTitles", () => {
  test("is empty when nothing is granted", () => {
    expect(listActiveGrantsWithTitles(db)).toEqual([]);
  });

  test("names each granted item, or null once the item has left the index", () => {
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "1",
      title: "A diagram",
      modifiedAt: 1,
      syncedAt: 1,
    });
    grant("github:1", "openai", 1);
    grant("github:1", "anthropic", 2);
    grant("gone", "openai", 3);
    expect(listActiveGrantsWithTitles(db).map((g) => [g.itemId, g.modelVendor, g.title])).toEqual([
      ["github:1", "openai", "A diagram"],
      ["github:1", "anthropic", "A diagram"],
      ["gone", "openai", null],
    ]);
  });

  test("revoking one vendor's grant leaves the other's", () => {
    grant("i", "openai", 1);
    grant("i", "anthropic", 2);
    expect(revokeGrant(db, { itemId: "i", modelVendor: "openai", nowMs: 3 })).toBe(1);
    expect(listActiveGrants(db).map((g) => g.modelVendor)).toEqual(["anthropic"]);
  });
});
