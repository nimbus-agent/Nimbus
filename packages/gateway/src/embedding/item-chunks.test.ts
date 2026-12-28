import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { SqliteEmbeddingPipeline } from "./pipeline.ts";
import { VEC_AVAILABLE } from "./testing/pipeline.test-helpers.ts";
import type { Embedder, IndexedItem } from "./types.ts";

const ID = "github:1";
/** Long enough for more than one chunk. */
const LONG = "The queue worker retries the payment and the cache is cleared. ".repeat(120);

let db: Database;
let embedded: string[][];
/** Called while a text is being embedded. */
let during: (texts: string[]) => Promise<void> | void;

function embedder(model = "m1", dims = 384): Embedder {
  return {
    model,
    dims,
    isLocal: true,
    async embed(texts) {
      embedded.push([...texts]);
      await during(texts);
      return texts.map((t) => {
        const v = new Float32Array(dims);
        v[t.length % dims] = 1;
        return v;
      });
    },
  };
}

function setText(title: string, body: string | null = null): void {
  db.run("UPDATE item SET title = ?, body_preview = ? WHERE id = ?", [title, body, ID]);
}

const row = (): IndexedItem =>
  db
    .query("SELECT id, service, type, title, body_preview FROM item WHERE id = ?")
    .get(ID) as IndexedItem;

const pipeline = (e: Embedder = embedder()) => new SqliteEmbeddingPipeline({ db, embedder: e });
const embedNow = (e?: Embedder): Promise<void> => pipeline(e).embedItem(row());

interface Chunk {
  text: string;
  at: number;
  model: string;
}
const chunks = (): Chunk[] =>
  db
    .query(
      "SELECT chunk_text AS text, vec_rowid AS at, model FROM embedding_chunk ORDER BY chunk_index",
    )
    .all() as Chunk[];
const vectorRows = (table = "vec_items_384"): number[] =>
  (db.query(`SELECT rowid AS r FROM ${table} ORDER BY rowid`).all() as { r: number }[]).map(
    (v) => v.r,
  );
const blocks = (): number =>
  (db.query("SELECT COUNT(*) AS c FROM vec_items_384_chunks").get() as { c: number }).c;

describe.skipIf(!VEC_AVAILABLE)("storing an item's chunks", () => {
  beforeEach(() => {
    db = openMigratedMemoryDb();
    embedded = [];
    during = () => {};
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES (?, 'github', 'issue', '1', 'first', 1, 1)`,
      [ID],
    );
  });
  afterEach(() => {
    db.close();
  });

  test("an unchanged item is not embedded again", async () => {
    await embedNow();
    await embedNow();
    expect(embedded).toEqual([["first"]]);
  });

  test("a changed text keeps its place, and the vector is the new one", async () => {
    await embedNow();
    const [before] = chunks();
    setText("second one");
    await embedNow();
    expect(chunks()).toEqual([{ text: "second one", at: before?.at ?? -1, model: "m1" }]);
    const [wanted = new Float32Array(384)] = await embedder().embed(["second one"]);
    const distance = db
      .query("SELECT distance AS d FROM vec_items_384 WHERE embedding MATCH vec_f32(?) AND k = 1")
      .get(new Float32Array(wanted)) as { d: number };
    expect(distance.d).toBe(0);
  });

  test("a longer text adds chunks and a shorter one removes them with their vectors", async () => {
    await embedNow();
    const [first] = chunks();
    setText("first", LONG);
    await embedNow();
    expect(chunks().length).toBeGreaterThan(1);
    expect(chunks()[0]?.at).toBe(first?.at ?? -1);
    expect(vectorRows()).toEqual(chunks().map((c) => c.at));
    setText("first");
    await embedNow();
    expect(vectorRows()).toEqual([first?.at ?? -1]);
  });

  test("another model embeds the same text again; other dimensions move it to their table", async () => {
    await embedNow();
    await embedNow(embedder("m2"));
    expect(chunks().map((c) => c.model)).toEqual(["m2"]);
    await embedNow(embedder("m3", 1536));
    expect(vectorRows()).toEqual([]);
    expect(vectorRows("vec_items_1536")).toEqual(chunks().map((c) => c.at));
  });

  test("a chunk that lost its vector gets one", async () => {
    await embedNow();
    db.run("DELETE FROM vec_items_384");
    await embedNow();
    expect(vectorRows()).toEqual(chunks().map((c) => c.at));
    expect(vectorRows()).toHaveLength(1);
  });

  test("many changes of one item take no new block in the vector table", async () => {
    const p = pipeline();
    for (let i = 0; i < 1_500; i++) {
      setText(`text ${String(i)}`);
      await p.embedItem(row());
    }
    expect(vectorRows()).toHaveLength(1);
    expect(blocks()).toBe(1);
  });

  test("text that changed and changed back while it was embedded ends as it is stored", async () => {
    await embedNow();
    const released = Promise.withResolvers<void>();
    during = (texts) => (texts[0] === "other" ? released.promise : undefined);
    setText("other");
    const late = embedNow();
    setText("first");
    await embedNow();
    released.resolve();
    await late;
    expect(chunks().map((c) => c.text)).toEqual(["first"]);
  });

  test.each([
    ["erased", () => db.run("UPDATE item SET body_preview = NULL WHERE id = ?", [ID])],
    ["given another type", () => db.run("UPDATE item SET type = 'pr' WHERE id = ?", [ID])],
    ["deleted", () => db.run("DELETE FROM item WHERE id = ?", [ID])],
  ])("an item %s while it was embedded leaves no text and no vector", async (_what, change) => {
    setText("first", "a secret plan");
    during = () => {
      change();
    };
    await embedNow();
    expect(chunks()).toEqual([]);
    expect(vectorRows()).toEqual([]);
  });
});
