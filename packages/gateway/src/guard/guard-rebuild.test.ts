import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { markGuardStale } from "./fingerprints.ts";
import type { GuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import {
  abortActiveGuardRebuild,
  endGuardRebuild,
  guardNeedsRebuild,
  guardSaltId,
  guardStatus,
  readGuardMeta,
  rebuildGuardFingerprints,
  tryBeginGuardRebuild,
} from "./guard-rebuild.ts";

const SALT = new Uint8Array(32).fill(7);
const CTX: GuardContext = {
  salt: SALT,
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const TEN_WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa";

let db: Database;

function addItem(id: string, service: string, type: string, body: string): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
  ).run(id, service, type, id, "Title", body);
}

function count(table: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  addItem("zd:1", "zendesk", "ticket", `jane@cust.com ${TEN_WORDS}`);
  addItem("gh:1", "github", "issue", "zeta words here for the first issue of this repo today");
  addItem("gh:2", "github", "issue", "another words here for the second issue of this repo today");
});

afterEach(() => db.close());

test("a rebuild over three items marks the zendesk one and sets built_at and salt_id", async () => {
  const seen: Array<[number, number]> = [];
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 2,
    onProgress: (d, t) => seen.push([d, t]),
  });
  expect(res).toEqual({ items: 3, marked: 1, complete: true });
  expect(readGuardMeta(db, "built_at")).not.toBeNull();
  expect(readGuardMeta(db, "salt_id")).toBe(guardSaltId(SALT));
  expect(readGuardMeta(db, "rebuild_cursor")).toBeNull();
  expect(readGuardMeta(db, "stale")).toBeNull();
  expect(seen).toEqual([
    [2, 3],
    [3, 3],
  ]);
  expect(count("guard_fp")).toBeGreaterThan(0);
  expect(count("guard_common")).toBeGreaterThan(0);
});

test("a rebuild drops rows of deleted items and clears the stale mark", async () => {
  await rebuildGuardFingerprints(db, CTX);
  db.query("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'00', 'email', 'gone')").run();
  markGuardStale(db);
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  await rebuildGuardFingerprints(db, CTX);
  expect(
    (db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = 'gone'").get() as { n: number })
      .n,
  ).toBe(0);
  expect(readGuardMeta(db, "stale")).toBeNull();
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
});

async function fullRows(): Promise<string> {
  const rows = db.query("SELECT hex(hash) AS h, kind, item_id FROM guard_fp ORDER BY 1,2,3").all();
  return JSON.stringify(rows);
}

test("a stopped rebuild stays out of date with its cursor, and a second call resumes without duplicates", async () => {
  await rebuildGuardFingerprints(db, CTX);
  const expected = await fullRows();
  const expectedCommon = count("guard_common");
  // Start over, but stop after one batch (budget 0), as a kill between batches would.
  db.query("DELETE FROM guard_meta").run();
  const first = await rebuildGuardFingerprints(db, CTX, { batchSize: 1, budgetMs: 0 });
  expect(first).toEqual({ items: 1, marked: expect.any(Number), complete: false });
  expect(readGuardMeta(db, "rebuild_in_progress")).toBe("1");
  expect(guardStatus(db).stale).toBe(true);
  expect(readGuardMeta(db, "rebuild_cursor")).toBe("gh:1");
  expect(readGuardMeta(db, "built_at")).toBeNull();
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  const second = await rebuildGuardFingerprints(db, CTX, { batchSize: 1 });
  expect(second.complete).toBe(true);
  expect(first.items + second.items).toBe(3);
  expect(first.marked + second.marked).toBe(1);
  expect(await fullRows()).toBe(expected);
  expect(count("guard_common")).toBe(expectedCommon);
  expect(guardStatus(db).stale).toBe(false);
  expect(readGuardMeta(db, "rebuild_cursor")).toBeNull();
});

test("a signal stops between batches and leaves the cursor", async () => {
  const ctrl = new AbortController();
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    signal: ctrl.signal,
    onProgress: () => ctrl.abort(),
  });
  expect(res.complete).toBe(false);
  expect(readGuardMeta(db, "rebuild_cursor")).not.toBeNull();
  expect(guardStatus(db).stale).toBe(true);
});

test("a salt change restarts from scratch", async () => {
  const first = await rebuildGuardFingerprints(db, CTX, { batchSize: 1, budgetMs: 0 });
  expect(first.complete).toBe(false);
  const other: GuardContext = { ...CTX, salt: new Uint8Array(32).fill(9) };
  const res = await rebuildGuardFingerprints(db, other);
  expect(res).toEqual({ items: 3, marked: 1, complete: true });
  expect(readGuardMeta(db, "salt_id")).toBe(guardSaltId(other.salt));
  const hash = db.query("SELECT hash FROM guard_fp WHERE kind = 'email'").get() as {
    hash: Uint8Array;
  };
  expect([...hash.hash]).toEqual([...guardHash(other.salt, "email", "jane@cust.com")]);
});

test("the event loop runs between batches", async () => {
  let timerFired = false;
  setTimeout(() => {
    timerFired = true;
  }, 0);
  const firedAtProgress: boolean[] = [];
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    onProgress: () => firedAtProgress.push(timerFired),
  });
  expect(res.complete).toBe(true);
  expect(timerFired).toBe(true);
  // Not fired during the first batch, fired before the run ended.
  expect(firedAtProgress[0]).toBe(false);
  expect(firedAtProgress.at(-1)).toBe(true);
});

test("a rebuild is needed when never built, stale, or under another salt", async () => {
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  await rebuildGuardFingerprints(db, CTX);
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
  expect(guardNeedsRebuild(db, new Uint8Array(32).fill(8))).toBe(true);
});

test("status reports counts only", async () => {
  expect(guardStatus(db, CTX.own).builtAt).toBeNull();
  await rebuildGuardFingerprints(db, CTX);
  db.query("INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('zd:1', ?, 1)").run(
    Date.now() + 60_000,
  );
  const s = guardStatus(db, CTX.own);
  expect(s.builtAt).not.toBeNull();
  expect(s.stale).toBe(false);
  expect(s.markedItems).toBe(1);
  expect(s.fingerprints.email).toBe(1);
  expect(s.fingerprints.text).toBeGreaterThan(0);
  expect(s.ownDomains).toEqual(["acme.io"]);
  expect(s.reveals).toBe(1);
  expect(JSON.stringify(s)).not.toContain("zd:1");
});

test("a stale mark written during the run survives it, and a second rebuild clears it", async () => {
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    onProgress: (done) => {
      if (done === 2) markGuardStale(db); // a write behind the cursor failed
    },
  });
  expect(res.complete).toBe(true);
  expect(readGuardMeta(db, "stale")).toBe("1");
  expect(guardStatus(db).stale).toBe(true);
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  await rebuildGuardFingerprints(db, CTX);
  expect(readGuardMeta(db, "stale")).toBeNull();
  expect(guardStatus(db).stale).toBe(false);
});

test("a fresh run discards the cursor of a stopped one", async () => {
  await rebuildGuardFingerprints(db, CTX, { batchSize: 1, budgetMs: 0 });
  const res = await rebuildGuardFingerprints(db, CTX, { fresh: true });
  expect(res).toEqual({ items: 3, marked: 1, complete: true });
});

test("the active rebuild can be aborted, and only one holds the flag", () => {
  const ctrl = tryBeginGuardRebuild();
  expect(ctrl).toBeDefined();
  expect(tryBeginGuardRebuild()).toBeUndefined();
  expect(abortActiveGuardRebuild()).toBe(true);
  expect(ctrl?.signal.aborted).toBe(true);
  endGuardRebuild();
  expect(abortActiveGuardRebuild()).toBe(false);
});
