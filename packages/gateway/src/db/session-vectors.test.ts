import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { repairIndex } from "./repair.ts";
import { verifyIndex } from "./verify.ts";

// The real migrations and the real sqlite-vec, because the delete trigger is part of the fault.

let db: Database;

const vector = (first: number): Float32Array => {
  const v = new Float32Array(384);
  v[0] = first;
  return v;
};

function addVector(rowid: number): void {
  db.run("INSERT INTO vec_items_384(rowid, embedding) VALUES (?, vec_f32(?))", [
    BigInt(rowid),
    vector(rowid) as unknown as Uint8Array<ArrayBuffer>,
  ]);
}

function addChunk(rowid: number): void {
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, 'github', 'issue', ?, 't', 1, 1)",
    [`i${String(rowid)}`, `e${String(rowid)}`],
  );
  db.run(
    "INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, vec_rowid, model, dims, embedded_at) VALUES (?, 0, 't', ?, 'm', 384, 1)",
    [`i${String(rowid)}`, rowid],
  );
}

function addSession(rowid: number): void {
  db.run(
    "INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at) VALUES (?, 'said', ?, 'user', 1)",
    [`s${String(rowid)}`, rowid],
  );
}

const alignment = () => verifyIndex(db, 0).findings.find((f) => f.label === "vec_rowid_mismatch");
const vectors = (): number[] =>
  (db.query("SELECT rowid FROM vec_items_384 ORDER BY rowid").all() as { rowid: number }[]).map(
    (r) => r.rowid,
  );
const repaired = () =>
  repairIndex(db, 0).outcomes.find((o) => o.action === "vec_orphan_delete")?.detail;

beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => {
  db.close();
});

describe("vectors of saved conversations", () => {
  test("they are no mismatch, and repair leaves them", () => {
    addVector(1);
    addChunk(1);
    addVector(2);
    addSession(2);
    expect(alignment()?.status).toBe("ok");
    repairIndex(db, 0);
    expect(vectors()).toEqual([1, 2]);
  });

  test("a real orphan beside them is still deleted", () => {
    addVector(1);
    addChunk(1);
    addVector(2);
    addSession(2);
    addVector(3);
    expect(alignment()?.detail).toContain("1 conversation entries (+1)");
    expect(repaired()).toContain("deleted 1 orphaned vec row(s)");
    expect(vectors()).toEqual([1, 2]);
    expect(alignment()?.status).toBe("ok");
  });

  test("an entry whose row number an item has now is detached, so deleting it keeps the item's vector", () => {
    addVector(1);
    addChunk(1);
    addSession(1);
    addSession(9);
    expect(alignment()?.detail).toContain("2 conversation entries have no vector of their own");
    expect(repaired()).toBe("detached 2 conversation entries that had lost their vector");
    expect(alignment()?.status).toBe("ok");
    db.run("DELETE FROM session_memory");
    expect(vectors()).toEqual([1]);
  });
});
