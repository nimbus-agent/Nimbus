import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { listShareRecords } from "../share/share-store.ts";
import { dispatchShareRpc } from "./share-rpc.ts";
import { freshCtx } from "./testing/share-rpc.test-helpers.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});

afterEach(() => {
  db.close();
});

describe("share.create for a session with nothing in it", () => {
  test.each(["transcript", "recipe"])("a %s is refused before the owner is asked", async (kind) => {
    let asked = 0;
    const ctx = {
      ...freshCtx(db),
      collectSession: async () => ({ turns: [], toolCalls: [] }),
      requestApproval: async () => {
        asked += 1;
        return true;
      },
    };
    await expect(
      dispatchShareRpc("share.create", { sessionId: "nosuch", kind, sink: { type: "file" } }, ctx),
    ).rejects.toThrow('session "nosuch"');
    expect(asked).toBe(0);
    expect(listShareRecords(db, { now: 0, includeExpired: true })).toEqual([]);
  });
});
