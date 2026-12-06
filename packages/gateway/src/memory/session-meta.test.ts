import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { isVecLoaded, tryLoadSqliteVec } from "../index/sqlite-vec-load.ts";
import { SessionMemoryStore } from "./session-memory-store.ts";

const HOUR = 3_600_000;

// The store's prune and its chunk deletes run the vec delete triggers, so like session-memory-store.test.ts
// this suite needs sqlite-vec.
function vecAvailable(): boolean {
  const db = new Database(":memory:");
  tryLoadSqliteVec(db);
  const ok = isVecLoaded(db);
  db.close();
  return ok;
}
const VEC_AVAILABLE = vecAvailable();

function freshStore(version = 115): { db: Database; store: SessionMemoryStore } {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, version);
  const store = new SessionMemoryStore({ db, dims: 384, embedText: () => Promise.resolve(null) });
  return { db, store };
}

function chunk(db: Database, sessionId: string, createdAt: number): void {
  db.run(
    `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
     VALUES (?, 'text', 0, 'user', ?)`,
    [sessionId, createdAt],
  );
}

function chunkCount(db: Database, sessionId: string): number {
  return (
    db.query("SELECT COUNT(*) AS n FROM session_memory WHERE session_id = ?").get(sessionId) as {
      n: number;
    }
  ).n;
}

function metaCount(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM session_meta").get() as { n: number }).n;
}

describe.skipIf(!VEC_AVAILABLE)("session titles and pins (V115)", () => {
  test("an unlabelled session lists with no title and no pin", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    chunk(db, "a", 20);
    expect(store.listSessions()).toEqual([
      {
        sessionId: "a",
        lastWriteAt: 20,
        chunkCount: 2,
        title: null,
        pinned: false,
        pinnedAt: null,
      },
    ]);
    db.close();
  });

  test("a pinned session lists first, ahead of a newer one; two pins list newest pin first", () => {
    const { db, store } = freshStore();
    chunk(db, "old", 10);
    chunk(db, "older", 5);
    chunk(db, "new", 100);
    expect(store.setPinned("older", true, 1_000)).toEqual({ found: true, pinnedAt: 1_000 });
    expect(store.setPinned("old", true, 2_000)).toEqual({ found: true, pinnedAt: 2_000 });
    expect(store.listSessions().map((s) => [s.sessionId, s.pinned])).toEqual([
      ["old", true],
      ["older", true],
      ["new", false],
    ]);
    db.close();
  });

  test("a title or pin on an unknown session is not found and writes nothing", () => {
    const { db, store } = freshStore();
    expect(store.setTitle("nope", "x", 1)).toEqual({ found: false });
    expect(store.setPinned("nope", true, 1)).toEqual({ found: false, pinnedAt: null });
    expect(metaCount(db)).toBe(0);
    db.close();
  });

  test("a title is stored and listed; clearing it on an unpinned session deletes the row", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    expect(store.setTitle("a", "Fix login", 1)).toEqual({ found: true });
    expect(store.listSessions()[0]?.title).toBe("Fix login");
    expect(store.setTitle("a", null, 2)).toEqual({ found: true });
    expect(metaCount(db)).toBe(0);
    db.close();
  });

  test("clearing the title of a pinned session keeps the pin", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    store.setTitle("a", "t", 1);
    store.setPinned("a", true, 2);
    store.setTitle("a", null, 3);
    expect(store.listSessions()[0]).toMatchObject({ title: null, pinned: true, pinnedAt: 2 });
    db.close();
  });

  test("unpinning an untitled session deletes its label row", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    store.setPinned("a", true, 1);
    expect(metaCount(db)).toBe(1);
    store.setPinned("a", false, 2);
    expect(metaCount(db)).toBe(0);
    db.close();
  });

  test("pinning twice keeps the first pinnedAt; unpinning a titled session keeps the title", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    store.setTitle("a", "t", 1);
    store.setPinned("a", true, 5);
    expect(store.setPinned("a", true, 9)).toEqual({ found: true, pinnedAt: 5 });
    expect(store.setPinned("a", false, 10)).toEqual({ found: true, pinnedAt: null });
    expect(store.listSessions()[0]).toMatchObject({ title: "t", pinned: false, pinnedAt: null });
    db.close();
  });

  test("clearUnpinned keeps pinned sessions and their labels", () => {
    const { db, store } = freshStore();
    chunk(db, "keep", 10);
    chunk(db, "drop", 10);
    store.setPinned("keep", true, 1);
    store.setTitle("drop", "gone", 1);
    expect(store.clearUnpinned()).toEqual({ kept: 1 });
    expect(chunkCount(db, "keep")).toBe(1);
    expect(chunkCount(db, "drop")).toBe(0);
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["keep"]);
    expect(metaCount(db)).toBe(1);
    db.close();
  });

  test("deleteSession on a pinned session removes its chunks and its label", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 10);
    store.setPinned("a", true, 1);
    store.deleteSession("a");
    expect(chunkCount(db, "a")).toBe(0);
    expect(metaCount(db)).toBe(0);
    db.close();
  });

  test("the TTL prune spares a pinned session and prunes it again once unpinned", () => {
    const { db, store } = freshStore();
    chunk(db, "pinned", 1);
    chunk(db, "plain", 1);
    store.setPinned("pinned", true, 1);
    expect(store.pruneExpired(HOUR, 10 * HOUR)).toBe(1);
    expect(chunkCount(db, "pinned")).toBe(1);
    expect(chunkCount(db, "plain")).toBe(0);
    store.setPinned("pinned", false, 10 * HOUR);
    expect(store.pruneExpired(HOUR, 10 * HOUR)).toBe(1);
    expect(chunkCount(db, "pinned")).toBe(0);
    db.close();
  });

  test("a titled, unpinned session pruned to nothing leaves no label behind", () => {
    const { db, store } = freshStore();
    chunk(db, "a", 1);
    store.setTitle("a", "old title", 1);
    store.pruneExpired(HOUR, 10 * HOUR);
    expect(metaCount(db)).toBe(0);
    chunk(db, "a", 10 * HOUR);
    expect(store.listSessions()[0]?.title).toBeNull();
    db.close();
  });

  test("at schema 114 the store lists, prunes and refuses labels as before", () => {
    const { db, store } = freshStore(114);
    chunk(db, "a", 1);
    chunk(db, "b", 10 * HOUR);
    expect(store.listSessions().map((s) => [s.sessionId, s.title, s.pinned])).toEqual([
      ["b", null, false],
      ["a", null, false],
    ]);
    expect(store.setTitle("a", "t", 1)).toEqual({ found: false });
    expect(store.setPinned("a", true, 1)).toEqual({ found: false, pinnedAt: null });
    expect(store.pruneExpired(HOUR, 10 * HOUR)).toBe(1);
    store.deleteSession("a");
    expect(chunkCount(db, "a")).toBe(0);
    expect(store.clearUnpinned()).toEqual({ kept: 0 });
    expect(chunkCount(db, "b")).toBe(0);
    expect(
      db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'session_meta'").get(),
    ).toEqual({ n: 0 });
    db.close();
  });
});
