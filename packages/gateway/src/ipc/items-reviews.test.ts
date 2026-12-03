import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchItemsRpc, ItemsRpcError } from "./items-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const PR = "github:pr1";

function seeded(): Database {
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 113);
  add(db, { id: PR, type: "pr", title: "Add thing", url: "https://github.com/acme/web/pull/7" });
  add(db, { id: "github:pr2", type: "pr", title: "Other" });
  return db;
}

type Row = {
  id: string;
  type: string;
  service?: string;
  title?: string;
  url?: string;
  body?: string;
  parent?: string;
  author?: string;
  at?: number;
  meta?: object;
};

function add(db: Database, r: Row): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, body, author_id, parent_item_id, metadata, modified_at, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      r.id,
      r.service ?? "github",
      r.type,
      `e-${r.id}`,
      r.title ?? "T",
      r.url ?? null,
      r.body ?? null,
      r.author ?? null,
      r.parent ?? null,
      JSON.stringify(r.meta ?? {}),
      r.at ?? 1,
    ],
  );
}

async function reviews(db: Database, params: unknown, kind: ClientKind = "cli"): Promise<unknown> {
  const out = await dispatchItemsRpc("items.reviews", params, { db }, { kind });
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

async function rejects(p: Promise<unknown>): Promise<ItemsRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ItemsRpcError) return e;
    throw e;
  }
  throw new Error("expected a rejection");
}

type Result = {
  found: boolean;
  pr: { id: string; service: string; title: string; url: string | null };
  reviews: Array<Record<string, unknown>>;
  comments: Array<Record<string, unknown>>;
  truncated: boolean;
};

describe("items.reviews", () => {
  test("returns a pr's reviews and comments, oldest first, with normalised state", async () => {
    const db = seeded();
    add(db, {
      id: "r2",
      type: "reviewer_state",
      parent: PR,
      at: 30,
      meta: { state: "changes_requested" },
    });
    add(db, { id: "r1", type: "review", parent: PR, at: 10, meta: { state: "APPROVED" } });
    add(db, { id: "r3", type: "review", parent: PR, at: 20, meta: { state: "WEIRD" } });
    add(db, { id: "r4", type: "review", parent: PR, at: 40, meta: { state: "DISMISSED" } });
    add(db, { id: "x", type: "review", parent: "github:pr2", at: 5, meta: { state: "APPROVED" } });
    add(db, { id: "g", type: "review", parent: PR, service: "gitlab", at: 5 });
    add(db, { id: "c2", type: "review_comment", parent: PR, at: 60 });
    add(db, { id: "c1", type: "review_comment", parent: PR, at: 50 });
    const r = (await reviews(db, { id: PR })) as Result;
    expect(r.found).toBe(true);
    expect(r.pr).toEqual({
      id: PR,
      service: "github",
      title: "Add thing",
      url: "https://github.com/acme/web/pull/7",
    });
    expect(r.reviews.map((e) => [e["id"], e["state"]])).toEqual([
      ["r1", "approved"],
      ["r3", null],
      ["r2", "changes_requested"],
      ["r4", "dismissed"],
    ]);
    expect(r.comments.map((e) => e["id"])).toEqual(["c1", "c2"]);
    expect(r.comments[0]?.["state"]).toBeNull();
    expect(r.truncated).toBe(false);
  });

  test("comments are the newest 500, returned oldest first, truncated beyond", async () => {
    const db = seeded();
    for (let i = 1; i <= 503; i++)
      add(db, { id: `c${i}`, type: "review_comment", parent: PR, at: i });
    const r = (await reviews(db, { id: PR })) as Result;
    expect(r.comments).toHaveLength(500);
    expect(r.comments[0]?.["id"]).toBe("c4");
    expect(r.comments[499]?.["id"]).toBe("c503");
    expect(r.truncated).toBe(true);
  });

  test("exactly 500 comments is not truncated", async () => {
    const db = seeded();
    for (let i = 1; i <= 500; i++)
      add(db, { id: `c${i}`, type: "review_comment", parent: PR, at: i });
    const r = (await reviews(db, { id: PR })) as Result;
    expect(r.comments).toHaveLength(500);
    expect(r.truncated).toBe(false);
  });

  test("reviews cap at 100, oldest first", async () => {
    const db = seeded();
    for (let i = 1; i <= 101; i++) add(db, { id: `r${i}`, type: "review", parent: PR, at: i });
    const r = (await reviews(db, { id: PR })) as Result;
    expect(r.reviews).toHaveLength(100);
    expect(r.reviews[0]?.["id"]).toBe("r1");
    expect(r.reviews[99]?.["id"]).toBe("r100");
  });

  test("each entry carries authorId, authorName, state, kind, path, line, inReplyTo, body, url and modifiedAt", async () => {
    const db = seeded();
    add(db, {
      id: "c1",
      type: "review_comment",
      parent: PR,
      at: 77,
      author: "person:1",
      body: "nit",
      url: "https://x/c1",
      meta: { kind: "inline", path: "a.ts", line: 12, in_reply_to: "c0", author_name: "Ann" },
    });
    add(db, { id: "r1", type: "review", parent: PR, at: 5, meta: { state: "COMMENTED" } });
    const r = (await reviews(db, { id: PR })) as Result;
    expect(r.comments[0]).toEqual({
      id: "c1",
      authorId: "person:1",
      authorName: "Ann",
      state: null,
      kind: "inline",
      path: "a.ts",
      line: 12,
      inReplyTo: "c0",
      body: "nit",
      url: "https://x/c1",
      modifiedAt: 77,
    });
    // An absent author_name is null, not a crash.
    expect(r.reviews[0]).toEqual({
      id: "r1",
      authorId: null,
      authorName: null,
      state: "commented",
      kind: null,
      path: null,
      line: null,
      inReplyTo: null,
      body: null,
      url: null,
      modifiedAt: 5,
    });
  });

  test("an unknown key, a missing id, an empty id and a non-string id are -32602; a non-pr id is found:false", async () => {
    const db = seeded();
    for (const bad of [{ id: PR, x: 1 }, {}, { id: "" }, { id: "  " }, { id: 5 }, null, []]) {
      expect((await rejects(reviews(db, bad))).rpcCode).toBe(-32602);
    }
    add(db, { id: "i1", type: "issue" });
    expect(await reviews(db, { id: "i1" })).toEqual({ found: false });
    expect(await reviews(db, { id: "nope" })).toEqual({ found: false });
  });
});
