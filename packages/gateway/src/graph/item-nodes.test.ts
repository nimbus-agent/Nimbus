import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { symbolExistsLocally } from "../agents/_lib/match-token.ts";
import { deleteItemByPrimaryKey, upsertIndexedItemForSync } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { eraseOwnershipGraph } from "../ownership/ownership-erasure.ts";
import { deleteNodesOfItems, dropSymbolsWithoutItemOnce, itemNodeId } from "./item-nodes.ts";
import {
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "./relationship-graph.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = openMigratedMemoryDb();
  dbs.push(d);
  return d;
}

const symbolId = (file: string, name: string): string =>
  `filesystem:sym:k:${file}:${name}:function`;

/** An exported function as the filesystem sync stores it. */
function indexFunction(d: Database, file: string, name: string): string {
  upsertIndexedItemForSync(
    { db: d, depth: "full" },
    {
      service: "filesystem",
      type: "code_symbol",
      externalId: symbolId(file, name).slice("filesystem:".length),
      title: `${name} (function)`,
      modifiedAt: 1,
      syncedAt: 1,
      metadata: { name, kind: "function", file, repoRoot: "/shop" },
    },
  );
  return symbolId(file, name);
}

const labels = (d: Database, type: string): string[] =>
  (
    d.query("SELECT label FROM graph_entity WHERE type = ? ORDER BY label").all(type) as {
      label: string;
    }[]
  ).map((r) => r.label);

const relations = (d: Database): string[] =>
  (
    d
      .query(
        `SELECT f.label || ' ' || r.type || ' ' || t.label AS line FROM graph_relation r
           JOIN graph_entity f ON f.id = r.from_id JOIN graph_entity t ON t.id = r.to_id ORDER BY line`,
      )
      .all() as { line: string }[]
  ).map((r) => r.line);

/** The ownership pass's part of a file: the directory that holds it. */
function putInDirectory(d: Database, file: string): void {
  const node = { service: "ownership:/shop", writer: "ownership", metadata: {} } as const;
  const dir = upsertGraphEntityNamespaced(d, {
    ...node,
    type: "directory",
    externalId: "dir:/shop:src",
    label: "src",
  });
  const fileId = upsertGraphEntityNamespaced(d, {
    ...node,
    service: "filesystem",
    type: "source_file",
    externalId: `file:/shop:${file}`,
    label: file,
  });
  upsertGraphRelation(d, dir, fileId, "contains", 1);
}

describe("a function that is gone from the code", () => {
  test("leaves the graph, and its file stays while another function is in it", () => {
    const d = db();
    indexFunction(d, "src/cart.ts", "total");
    const gone = indexFunction(d, "src/cart.ts", "applyCoupon");
    expect(symbolExistsLocally(d, "applyCoupon")).toBe(true);
    deleteItemByPrimaryKey(d, gone);
    expect(symbolExistsLocally(d, "applyCoupon")).toBe(false);
    expect(labels(d, "symbol")).toEqual(["total — src/cart.ts"]);
    expect(relations(d)).toEqual([
      "src/cart.ts in_repo /shop",
      "total — src/cart.ts defined_in src/cart.ts",
    ]);
  });

  test("takes its file with it when it was the last one there", () => {
    const d = db();
    const gone = indexFunction(d, "src/old.ts", "legacy");
    indexFunction(d, "src/cart.ts", "total");
    deleteItemByPrimaryKey(d, gone);
    expect(labels(d, "source_file")).toEqual(["src/cart.ts"]);
    expect(labels(d, "workspace")).toEqual(["/shop"]);
  });

  test("leaves a file somebody owns to the ownership pass, which can then drop it", () => {
    const d = db();
    const gone = indexFunction(d, "src/old.ts", "legacy");
    putInDirectory(d, "src/old.ts");
    deleteItemByPrimaryKey(d, gone);
    expect(labels(d, "source_file")).toEqual(["src/old.ts"]);
    eraseOwnershipGraph(d);
    expect(labels(d, "source_file")).toEqual([]);
  });
});

describe("the node of an item", () => {
  test("is found by the item's id, whatever its type is called", () => {
    const d = db();
    const item = indexFunction(d, "src/cart.ts", "total");
    const pr = upsertGraphEntity(d, { type: "pr", externalId: "github:a/b#1", label: "One" });
    const symbol = d.query("SELECT id FROM graph_entity WHERE type = 'symbol'").get();
    expect({ id: itemNodeId(d, item) }).toEqual(symbol as { id: string });
    expect(itemNodeId(d, "github:a/b#1")).toBe(pr);
    expect(itemNodeId(d, "filesystem:/shop")).toBeUndefined();
  });

  test("more items than one statement may have parameters are deleted together", () => {
    const d = db();
    const last = "gmail:250000";
    upsertGraphEntity(d, { type: "message", externalId: last, label: "x", service: "gmail" });
    deleteNodesOfItems(
      d,
      Array.from({ length: 250_001 }, (_, i) => `gmail:${String(i)}`),
    );
    expect(labels(d, "message")).toEqual([]);
  });
});

describe("the functions earlier versions left", () => {
  const forget = (d: Database, itemId: string): void => {
    d.query("DELETE FROM item WHERE id = ?").run(itemId);
  };

  test("go once, with their files, and nothing else does", () => {
    const d = db();
    forget(d, indexFunction(d, "src/old.ts", "legacy"));
    forget(d, indexFunction(d, "src/cart.ts", "applyCoupon"));
    indexFunction(d, "src/cart.ts", "total");
    upsertGraphEntity(d, { type: "pr", externalId: "github:a/b#1", label: "not indexed" });
    expect(dropSymbolsWithoutItemOnce(d)).toBe(2);
    expect(labels(d, "symbol")).toEqual(["total — src/cart.ts"]);
    expect(labels(d, "source_file")).toEqual(["src/cart.ts"]);
    expect(labels(d, "pr")).toEqual(["not indexed"]);
    forget(d, symbolId("src/cart.ts", "total"));
    expect(dropSymbolsWithoutItemOnce(d)).toBe(0);
    expect(labels(d, "symbol")).toEqual(["total — src/cart.ts"]);
  });
});
