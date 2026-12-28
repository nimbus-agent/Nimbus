import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem, upsertIndexedItemForSync } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import { type ReindexDepth, reindexConnector } from "./reindex.ts";

let db: Database;
let index: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
  upsertSchedulerRegistration(db, "slack", 60_000, 0, false);
  index.setConnectorDepth("slack", "full");
});
afterEach(() => db.close());

const LONG = "secret ".repeat(200);
const message = (externalId: string, body: string) => ({
  service: "slack",
  type: "message",
  externalId,
  title: "t",
  body,
  modifiedAt: 1,
  syncedAt: 1,
});
const stored = (id: string) =>
  db.query("SELECT body, body_preview, body_complete FROM item WHERE id = ?").get(id) as {
    body: string | null;
    body_preview: string | null;
    body_complete: number;
  };
const chunks = (id: string) =>
  (db.query("SELECT COUNT(*) AS n FROM embedding_chunk WHERE item_id = ?").get(id) as { n: number })
    .n;
const addChunk = (id: string, text: string) =>
  db.run(
    `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at)
     VALUES (?, 0, ?, 1, 'm', 384, 1)`,
    [id, text],
  );
const reindex = (depth: ReindexDepth, service = "slack") =>
  reindexConnector({ index, service, depth });
const sync = (externalId: string) =>
  upsertIndexedItemForSync(
    { db, depth: index.getConnectorDepth("slack") },
    message(externalId, LONG),
  );

describe("reindex saves the depth", () => {
  test("after metadata_only, a later sync stores no text", () => {
    sync("1");
    expect(stored("slack:1").body).toBe(LONG);
    expect(reindex("metadata_only").depthSaved).toBe(true);
    sync("1");
    sync("2");
    expect([stored("slack:1").body, stored("slack:2").body]).toEqual(["", ""]);
  });

  test("full raises it again for later syncs and changes nothing stored", () => {
    sync("1");
    reindex("metadata_only");
    const result = reindex("full");
    expect(result).toEqual({ itemsAffected: 0, depth: "full", mode: "deepen", depthSaved: true });
    expect(stored("slack:1").body).toBeNull();
    sync("2");
    expect(stored("slack:2").body).toBe(LONG);
  });

  test("a name that is no configured connector loses its text and gets no row", () => {
    upsertIndexedItem(db, { ...message("1", LONG), service: "gone" });
    for (const depth of ["metadata_only", "summary", "full"] as const) {
      expect(reindex(depth, "gone").depthSaved).toBe(false);
    }
    expect(stored("gone:1").body).toBeNull();
    const rows = db.query("SELECT 1 FROM sync_state WHERE connector_id = 'gone'").all();
    expect(rows).toEqual([]);
  });

  test("a failed erasure does not save the depth", () => {
    sync("1");
    db.run(
      `CREATE TRIGGER refuse BEFORE UPDATE OF body ON item BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    expect(() => reindex("metadata_only")).toThrow("refused");
    expect(index.getConnectorDepth("slack")).toBe("full");
    expect(stored("slack:1").body).toBe(LONG);
  });
});

describe("reindex --depth summary", () => {
  test("stored text becomes what a sync at that depth stores", () => {
    sync("1");
    upsertIndexedItem(db, message("short", "short text"));
    addChunk("slack:1", LONG);
    addChunk("slack:short", "short text");
    expect(reindex("summary")).toEqual({
      itemsAffected: 1,
      depth: "summary",
      mode: "shallow",
      depthSaved: true,
    });
    sync("2");
    expect(stored("slack:1")).toEqual(stored("slack:2"));
    expect(stored("slack:1").body).toBe(LONG.slice(0, 512));
    expect(stored("slack:short")).toEqual({
      body: "short text",
      body_preview: "short text",
      body_complete: 0,
    });
    expect([chunks("slack:1"), chunks("slack:short")]).toEqual([0, 1]);
  });

  test("the limit counts code units and never splits a character", () => {
    // 300 characters, 600 code units.
    upsertIndexedItem(db, message("emoji", `x${"\u{1F600}".repeat(300)}`));
    upsertIndexedItem(db, message("cjk", "\u4E00".repeat(400)));
    expect(reindex("summary").itemsAffected).toBe(1);
    expect(stored("slack:emoji").body).toBe(`x${"\u{1F600}".repeat(255)}`);
    expect(stored("slack:cjk").body).toBe("\u4E00".repeat(400));
  });

  test("another connector's text stays", () => {
    upsertIndexedItem(db, { ...message("1", LONG), service: "teams" });
    reindex("summary");
    reindex("metadata_only");
    expect(stored("teams:1").body?.startsWith("secret")).toBe(true);
    expect(stored("teams:1").body_complete).toBe(1);
  });
});
