import { describe, expect, test } from "bun:test";
import { freshDb, insertItem, VEC_AVAILABLE } from "./testing/vec-store.test-helpers.ts";
import { vectorSearchChunks } from "./vec-store.ts";

describe("vectorSearchChunks — optional filters", () => {
  test.skipIf(!VEC_AVAILABLE)("service filter — empty string is treated as no filter", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "svc:1",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "github issue text",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      service: "",
    });
    // empty string → no service filter applied → item is returned
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("svc:1");
  });

  test.skipIf(!VEC_AVAILABLE)("service filter — matching service returns item", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "gh:1",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "gh issue",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    insertItem(db, {
      id: "sl:2",
      service: "slack",
      type: "message",
      modifiedAt: now,
      chunkText: "slack msg",
      rowid: 2,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      service: "github",
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("gh:1");
  });

  test.skipIf(!VEC_AVAILABLE)("service filter — non-matching service returns empty", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "gh:1",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "gh issue",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      service: "notion",
    });
    expect(hits).toHaveLength(0);
  });

  test.skipIf(!VEC_AVAILABLE)("itemType filter — empty string is treated as no filter", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "gh:2",
      service: "github",
      type: "pr",
      modifiedAt: now,
      chunkText: "pr text",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      itemType: "",
    });
    // empty string → no type filter applied → item is returned
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("gh:2");
  });

  test.skipIf(!VEC_AVAILABLE)("itemType filter — matching type returns item", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "gh:3",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "issue text",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    insertItem(db, {
      id: "gh:4",
      service: "github",
      type: "pr",
      modifiedAt: now,
      chunkText: "pr text",
      rowid: 2,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      itemType: "issue",
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("gh:3");
  });

  test.skipIf(!VEC_AVAILABLE)("itemType filter — non-matching type returns empty", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "gh:5",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "issue text",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      itemType: "pr",
    });
    expect(hits).toHaveLength(0);
  });

  test.skipIf(!VEC_AVAILABLE)("since filter — since=0 is a bound, not 'no filter'", () => {
    const db = freshDb();
    insertItem(db, {
      id: "i:1",
      service: "github",
      type: "issue",
      modifiedAt: 1000,
      chunkText: "old item",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    insertItem(db, {
      id: "i:pre1970",
      service: "github",
      type: "issue",
      modifiedAt: -86_400_000,
      chunkText: "pre-1970 item",
      rowid: 2,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      since: 0,
    });
    // modified_at >= 0 admits the recent item and excludes the negative (pre-1970) one.
    expect(hits.map((h) => h.itemId)).toEqual(["i:1"]);
  });

  test.skipIf(!VEC_AVAILABLE)("since filter — a negative since is a bound too", () => {
    const db = freshDb();
    insertItem(db, {
      id: "i:neg",
      service: "github",
      type: "issue",
      modifiedAt: -100_000,
      chunkText: "old item",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const opts = { queryEmbedding: v, model: "openai:text-embedding-3-small", limit: 10 };
    expect(vectorSearchChunks(db, { ...opts, since: -1 })).toHaveLength(0);
    expect(vectorSearchChunks(db, { ...opts, since: -200_000 })).toHaveLength(1);
  });

  test.skipIf(!VEC_AVAILABLE)("since filter — recent items pass filter", () => {
    const db = freshDb();
    const now = Date.now();
    const threshold = now - 60_000; // 1 minute ago
    insertItem(db, {
      id: "new:1",
      service: "github",
      type: "issue",
      modifiedAt: now, // after threshold
      chunkText: "new item",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    insertItem(db, {
      id: "old:1",
      service: "github",
      type: "issue",
      modifiedAt: now - 120_000, // 2 min ago, before threshold
      chunkText: "old item",
      rowid: 2,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      since: threshold,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("new:1");
  });

  test.skipIf(!VEC_AVAILABLE)("since filter — old items excluded", () => {
    const db = freshDb();
    const now = Date.now();
    insertItem(db, {
      id: "old:2",
      service: "github",
      type: "issue",
      modifiedAt: now - 200_000,
      chunkText: "old item",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      since: now - 100_000, // threshold in the middle
    });
    expect(hits).toHaveLength(0);
  });

  test.skipIf(!VEC_AVAILABLE)("combined filters — service + itemType + since all applied", () => {
    const db = freshDb();
    const now = Date.now();
    const threshold = now - 60_000;
    // Matches all filters
    insertItem(db, {
      id: "match:1",
      service: "github",
      type: "issue",
      modifiedAt: now,
      chunkText: "match",
      rowid: 1,
      model: "openai:text-embedding-3-small",
    });
    // Wrong service
    insertItem(db, {
      id: "wrong-svc:2",
      service: "slack",
      type: "issue",
      modifiedAt: now,
      chunkText: "wrong svc",
      rowid: 2,
      model: "openai:text-embedding-3-small",
    });
    // Wrong type
    insertItem(db, {
      id: "wrong-type:3",
      service: "github",
      type: "pr",
      modifiedAt: now,
      chunkText: "wrong type",
      rowid: 3,
      model: "openai:text-embedding-3-small",
    });
    // Too old
    insertItem(db, {
      id: "too-old:4",
      service: "github",
      type: "issue",
      modifiedAt: now - 200_000,
      chunkText: "too old",
      rowid: 4,
      model: "openai:text-embedding-3-small",
    });
    const v = new Float32Array(1536);
    v[0] = 1;
    const hits = vectorSearchChunks(db, {
      queryEmbedding: v,
      model: "openai:text-embedding-3-small",
      limit: 10,
      service: "github",
      itemType: "issue",
      since: threshold,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.itemId).toBe("match:1");
  });
});
