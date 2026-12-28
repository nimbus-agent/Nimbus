import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { markGuardStale } from "./fingerprints.ts";
import { type GuardContext, setGuardContext } from "./guard-context.ts";
import { GUARD_ALGO_VERSION, guardHash } from "./guard-hash.ts";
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
  // These runs take their context as an argument: no live context may linger from another file (a
  // gateway boot never clears it), or the per-batch salt check (M1) would stop them.
  setGuardContext(undefined);
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  addItem("zd:1", "zendesk", "ticket", `jane@cust.com ${TEN_WORDS}`);
  addItem("gh:1", "github", "issue", "zeta words here for the first issue of this repo today");
  addItem("gh:2", "github", "issue", "another words here for the second issue of this repo today");
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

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

test("a stale mark over a stopped run's cursor: the next run walks every item and clears it", async () => {
  await rebuildGuardFingerprints(db, CTX);
  dbRun(db, "DELETE FROM guard_meta");
  const first = await rebuildGuardFingerprints(db, CTX, { batchSize: 1, budgetMs: 0 });
  expect(first.complete).toBe(false);
  expect(readGuardMeta(db, "rebuild_cursor")).toBe("gh:1");
  markGuardStale(db); // a failed write after the stop: the item may lie behind the cursor
  // No `fresh`: the runtime repair and a boot call it this way.
  const res = await rebuildGuardFingerprints(db, CTX, { batchSize: 1 });
  expect(res).toEqual({ items: 3, marked: 1, complete: true }); // every item, not the 2 past the cursor
  expect(readGuardMeta(db, "stale")).toBeNull();
  expect(guardStatus(db).stale).toBe(false);
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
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

function longBody(n: number, tag: string): string {
  return `${tag}@cust.com ${Array.from({ length: n }, (_, i) => `${tag}w${String(i)}`).join(" ")}`;
}

test("C1: the budget is checked per item, inside a batch, and the resume matches an uninterrupted run", async () => {
  for (const i of [3, 4, 5, 6])
    addItem(`zd:${String(i)}`, "zendesk", "ticket", longBody(3000, `c${i}`));
  await rebuildGuardFingerprints(db, CTX);
  const expected = await fullRows();
  db.query("DELETE FROM guard_meta").run();
  // One batch of 500 would hold every item: the budget still stops it after the first one.
  const first = await rebuildGuardFingerprints(db, CTX, { budgetMs: 0 });
  expect(first.complete).toBe(false);
  expect(first.items).toBe(1);
  expect(readGuardMeta(db, "rebuild_cursor")).toBe("gh:1");
  let calls = 0;
  for (;;) {
    calls++;
    const r = await rebuildGuardFingerprints(db, CTX, { budgetMs: 0 });
    if (r.complete) break;
    expect(r.items).toBe(1);
  }
  expect(calls).toBeGreaterThan(5);
  expect(await fullRows()).toBe(expected);
  expect(guardStatus(db).markedItems).toBe(5);
});

test("C1: a time slice commits part of a batch and yields, and the run still completes", async () => {
  for (const i of [3, 4]) addItem(`zd:${String(i)}`, "zendesk", "ticket", longBody(500, `c${i}`));
  await rebuildGuardFingerprints(db, CTX);
  const expected = await fullRows();
  const progress: number[] = [];
  const res = await rebuildGuardFingerprints(db, CTX, {
    fresh: true,
    sliceMs: 0,
    onProgress: (done) => progress.push(done),
  });
  expect(res).toEqual({ items: 5, marked: 3, complete: true });
  expect(progress).toEqual([1, 2, 3, 4, 5]); // one item per slice, not one 500-item batch
  expect(await fullRows()).toBe(expected);
});

test("I1: guard_fp is WITHOUT ROWID with the (hash, kind, item_id) key", () => {
  const sql = (
    db.query("SELECT sql FROM sqlite_master WHERE name = 'guard_fp'").get() as { sql: string }
  ).sql;
  expect(sql).toContain("WITHOUT ROWID");
  expect(sql).toContain("PRIMARY KEY (hash, kind, item_id)");
});

test("I1: status reads the counts the last rebuild stored, not the table", async () => {
  await rebuildGuardFingerprints(db, CTX);
  const s = guardStatus(db, CTX.own);
  const byKind = db.query("SELECT kind, COUNT(*) AS n FROM guard_fp GROUP BY kind").all() as Array<{
    kind: "email" | "phone" | "name" | "text";
    n: number;
  }>;
  for (const k of byKind) expect(s.fingerprints[k.kind]).toBe(k.n);
  expect(s.markedItems).toBe(1);
  expect(readGuardMeta(db, "count_marked")).toBe("1");
  db.query("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'01', 'email', 'zz:1')").run();
  expect(guardStatus(db, CTX.own).fingerprints.email).toBe(s.fingerprints.email); // as of the last rebuild
});

test("I2: the algorithm version is written, and another version wipes and rebuilds", async () => {
  await rebuildGuardFingerprints(db, CTX);
  expect(readGuardMeta(db, "algo_version")).toBe(String(GUARD_ALGO_VERSION));
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
  db.query("UPDATE guard_meta SET value = '0' WHERE key = 'algo_version'").run();
  db.query("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'02', 'email', 'zd:1')").run();
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  const progressRows: number[] = [];
  await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    onProgress: () =>
      progressRows.push(
        (db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE hash = x'02'").get() as { n: number })
          .n,
      ),
  });
  expect(progressRows[0]).toBe(0); // wiped first: rows of another version never match
  expect(readGuardMeta(db, "algo_version")).toBe(String(GUARD_ALGO_VERSION));
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
});

test("I2: a cursor left by another algorithm version is dropped", async () => {
  await rebuildGuardFingerprints(db, CTX, { batchSize: 1, budgetMs: 0 });
  db.query("UPDATE guard_meta SET value = '0' WHERE key = 'rebuild_algo_version'").run();
  const res = await rebuildGuardFingerprints(db, CTX);
  expect(res).toEqual({ items: 3, marked: 1, complete: true });
});

test("I4: a stale mark alone rewrites in place: the rows never all disappear", async () => {
  await rebuildGuardFingerprints(db, CTX);
  const expected = await fullRows();
  markGuardStale(db);
  db.query("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'03', 'email', 'gh:15')").run(); // orphan
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  const zdRows: number[] = [];
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    onProgress: () =>
      zdRows.push(
        (
          db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = 'zd:1'").get() as {
            n: number;
          }
        ).n,
      ),
  });
  expect(res.complete).toBe(true);
  // zd:1 is walked last; its rows stayed while gh:1 and gh:2 were rewritten.
  expect(zdRows.every((n) => n > 0)).toBe(true);
  expect(await fullRows()).toBe(expected); // the orphan between gh:1 and gh:2 is swept
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
});

test("I4: a salt change still wipes first", async () => {
  await rebuildGuardFingerprints(db, CTX);
  const other: GuardContext = { ...CTX, salt: new Uint8Array(32).fill(9) };
  const seen: number[] = [];
  await rebuildGuardFingerprints(db, other, {
    batchSize: 1,
    onProgress: () =>
      seen.push(
        (
          db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = 'zd:1'").get() as {
            n: number;
          }
        ).n,
      ),
  });
  expect(seen[0]).toBe(0);
});

test("M1: a salt change under a running rebuild stops it, and the next run starts over", async () => {
  let live: GuardContext = CTX;
  const other: GuardContext = { ...CTX, salt: new Uint8Array(32).fill(9) };
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    liveContext: () => live,
    onProgress: () => {
      live = other;
    },
  });
  expect(res).toEqual({ items: 1, marked: expect.any(Number), complete: false });
  expect(guardStatus(db).stale).toBe(true);
  const next = await rebuildGuardFingerprints(db, other, { liveContext: () => other });
  expect(next).toEqual({ items: 3, marked: 1, complete: true });
  const hash = db.query("SELECT hash FROM guard_fp WHERE kind = 'email'").get() as {
    hash: Uint8Array;
  };
  expect([...hash.hash]).toEqual([...guardHash(other.salt, "email", "jane@cust.com")]);
});

test("M1: a reloaded own-domain set is used from the next batch", async () => {
  addItem("gm:1", "gmail", "email", "hello there");
  db.query("UPDATE item SET metadata = ? WHERE id = 'gm:1'").run(
    JSON.stringify({ from: "Me <me@gmail.com>" }),
  );
  const mine: GuardContext = {
    ...CTX,
    own: { domains: CTX.own.domains, addresses: new Set(["me@gmail.com"]) },
  };
  let live: GuardContext = CTX;
  const res = await rebuildGuardFingerprints(db, CTX, {
    batchSize: 1,
    liveContext: () => live,
    onProgress: () => {
      live = mine;
    },
  });
  expect(res.complete).toBe(true);
  expect(res.marked).toBe(1); // only zd:1: gm:1 was walked under the reloaded own addresses
});

test("D3: a pre-existing stale mark, a fresh start, then a cancel: still out of date", async () => {
  await rebuildGuardFingerprints(db, CTX);
  markGuardStale(db);
  const ctrl = new AbortController();
  const res = await rebuildGuardFingerprints(db, CTX, {
    fresh: true,
    batchSize: 1,
    signal: ctrl.signal,
    onProgress: () => ctrl.abort(),
  });
  expect(res.complete).toBe(false);
  expect(readGuardMeta(db, "stale")).toBeNull(); // moot once the walk began
  expect(guardStatus(db).stale).toBe(true); // ...but the unfinished walk keeps it out of date
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
});
