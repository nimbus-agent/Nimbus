import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import { persistConversationTurn } from "../engine/run-ask/turn-helpers.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { type SessionMemoryRole, SessionMemoryStore } from "../memory/session-memory-store.ts";
import { createGetSessionTranscriptHandler } from "./engine-get-session-transcript.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

const dbs: Database[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

/** A database at the current schema, and the store `ask` saves its turns through (no embedder). */
function open(): { db: Database; store: SessionMemoryStore } {
  const db = openSeededInMemoryDb(CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  return { db, store: new SessionMemoryStore({ db, dims: 384, embedText: async () => null }) };
}

type Seed = readonly [role: SessionMemoryRole, text: string, createdAt: number, sessionId?: string];

async function seeded(rows: readonly Seed[]): Promise<Database> {
  const { db, store } = open();
  for (const [role, text, createdAt, sessionId] of rows) {
    await store.append({ sessionId: sessionId ?? "sess-1", role, text, createdAt });
  }
  return db;
}

const FOUR: readonly Seed[] = [
  ["user", "hello", 1000],
  ["assistant", "hi there", 1100],
  ["user", "how are you", 2000],
  ["assistant", "fine", 2100],
  ["user", "noise", 3000, "sess-OTHER"],
];

describe("createGetSessionTranscriptHandler", () => {
  test("the turns an ask saves are the turns the transcript returns", async () => {
    // The regression this file exists for: the handler used to read audit rows that nothing wrote,
    // so every saved session came back empty. Seeded through the same call `runAsk` makes.
    const { db, store } = open();
    await persistConversationTurn(
      { sessionMemoryStore: store, input: "what changed today?" },
      "sess-ask",
      "Three pull requests.",
    );
    await persistConversationTurn(
      { sessionMemoryStore: store, input: "and yesterday?" },
      "sess-ask",
      "Nothing.",
    );

    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-ask" });
    expect(result.turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "what changed today?"],
      ["assistant", "Three pull requests."],
      ["user", "and yesterday?"],
      ["assistant", "Nothing."],
    ]);
    expect(result.hasMore).toBe(false);
  });

  test("returns ordered turns for the requested session only", async () => {
    const db = await seeded(FOUR);
    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-1" });
    expect(result.sessionId).toBe("sess-1");
    expect(result.turns).toEqual([
      { role: "user", text: "hello", timestamp: 1000 },
      { role: "assistant", text: "hi there", timestamp: 1100 },
      { role: "user", text: "how are you", timestamp: 2000 },
      { role: "assistant", text: "fine", timestamp: 2100 },
    ]);
    expect(result.hasMore).toBe(false);
  });

  test("a limit keeps the most recent turns, oldest first, and reports hasMore", async () => {
    const db = await seeded(FOUR);
    const handler = createGetSessionTranscriptHandler(db);
    const r1 = await handler({ sessionId: "sess-1", limit: 2 });
    expect(r1.turns.map((t) => t.text)).toEqual(["how are you", "fine"]);
    expect(r1.hasMore).toBe(true);
    const r2 = await handler({ sessionId: "sess-1", limit: 9999 });
    expect(r2.turns).toHaveLength(4);
    expect(r2.hasMore).toBe(false);
    const r3 = await handler({ sessionId: "sess-1", limit: 0 });
    expect(r3.turns.map((t) => t.text)).toEqual(["fine"]);
    expect(r3.hasMore).toBe(true);
  });

  test("turns saved in the same millisecond keep the order they were saved in", async () => {
    const db = await seeded([
      ["user", "first", 5000],
      ["assistant", "second", 5000],
      ["user", "third", 5000],
    ]);
    const handler = createGetSessionTranscriptHandler(db);
    expect((await handler({ sessionId: "sess-1" })).turns.map((t) => t.text)).toEqual([
      "first",
      "second",
      "third",
    ]);
    expect((await handler({ sessionId: "sess-1", limit: 2 })).turns.map((t) => t.text)).toEqual([
      "second",
      "third",
    ]);
  });

  test("tool notes in the session are not turns, and do not count toward the limit", async () => {
    const db = await seeded([
      ["user", "question", 1],
      ["tool", "a note the agent kept", 2],
      ["tool", "another", 3],
      ["assistant", "answer", 4],
    ]);
    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-1", limit: 2 });
    expect(result.turns).toEqual([
      { role: "user", text: "question", timestamp: 1 },
      { role: "assistant", text: "answer", timestamp: 4 },
    ]);
    expect(result.hasMore).toBe(false);
  });

  test("returns empty turns for an unknown sessionId", async () => {
    const db = await seeded(FOUR);
    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "never" });
    expect(result).toEqual({ sessionId: "never", turns: [], hasMore: false });
  });

  test("a cleared session has no transcript left", async () => {
    const { db, store } = open();
    await persistConversationTurn(
      { sessionMemoryStore: store, input: "a private question" },
      "sess-gone",
      "a private answer",
    );
    store.deleteSession("sess-gone");
    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-gone" });
    expect(result.turns).toEqual([]);
  });

  test("a database from before session memory existed reads as an empty transcript", async () => {
    const db = new Database(":memory:");
    dbs.push(db);
    const result = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-1" });
    expect(result).toEqual({ sessionId: "sess-1", turns: [], hasMore: false });
  });
});

describe("createGetSessionTranscriptHandler — limits and params", () => {
  test("a non-finite limit falls back to the default of 100, not the 500 cap", async () => {
    // More turns than the default and fewer than the cap: only the DEFAULT stops at 100 — clamped
    // to the cap, the same call would return all 102 with hasMore false.
    const db = await seeded(
      Array.from(
        { length: 102 },
        (_, i): Seed => [i % 2 === 0 ? "user" : "assistant", `t${String(i)}`, i + 1],
      ),
    );
    const handler = createGetSessionTranscriptHandler(db);
    for (const limit of [Number.POSITIVE_INFINITY, Number.NaN]) {
      const r = await handler({ sessionId: "sess-1", limit });
      expect(r.turns).toHaveLength(100);
      expect(r.turns[0]?.text).toBe("t2");
      expect(r.turns.at(-1)?.text).toBe("t101");
      expect(r.hasMore).toBe(true);
    }
  });

  test("a fractional limit is truncated, not rounded up", async () => {
    const db = await seeded(FOUR);
    const frac = await createGetSessionTranscriptHandler(db)({ sessionId: "sess-1", limit: 2.9 });
    expect(frac.turns.map((t) => t.text)).toEqual(["how are you", "fine"]);
    expect(frac.hasMore).toBe(true);
  });

  test("rejects an empty or missing sessionId", async () => {
    const db = await seeded(FOUR);
    const handler = createGetSessionTranscriptHandler(db);
    await expect(handler({ sessionId: "" })).rejects.toThrow();
    await expect(handler({})).rejects.toThrow();
  });

  test("a missing or non-object params value is refused as -32602 'requires params object'", async () => {
    const db = await seeded(FOUR);
    const handler = createGetSessionTranscriptHandler(db);
    for (const bad of [null, undefined, "sess-1", 7]) {
      const err = await handler(bad).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).rpcCode).toBe(-32602);
      expect((err as RpcMethodError).message).toBe(
        "engine.getSessionTranscript requires params object",
      );
    }
    // An object without a usable sessionId is the OTHER refusal, not this one.
    const other = await handler({ sessionId: 9 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((other as RpcMethodError).message).toBe(
      "engine.getSessionTranscript requires non-empty sessionId",
    );
  });
});
