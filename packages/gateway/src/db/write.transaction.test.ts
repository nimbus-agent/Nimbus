import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { type LockFixture, openLockFixture } from "../../test/helpers/lock-fixture.ts";
import { DiskFullError, dbDeferredTransaction, dbTransaction, isDatabaseLocked } from "./write.ts";

const COUNT = "SELECT COUNT(*) AS n FROM lock_probe";
const INSERT = "INSERT INTO lock_probe (writer) VALUES ('main')";

const count = (db: Database): number => (db.query(COUNT).get() as { n: number }).n;

let fixture: LockFixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

function memory(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE lock_probe (id INTEGER PRIMARY KEY, writer TEXT)");
  return db;
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("dbTransaction beside a second writer", () => {
  test("a deferred transaction that reads, then writes after another commit, is refused at once", async () => {
    const f = await openLockFixture();
    fixture = f;
    const other = new Database(f.path);
    const from = performance.now();
    const err = thrownBy(() =>
      dbDeferredTransaction(f.db, () => {
        count(f.db);
        other.run(INSERT);
        f.db.run(INSERT);
      }),
    );
    other.close();
    expect((err as { code?: string }).code).toBe("SQLITE_BUSY_SNAPSHOT");
    expect(isDatabaseLocked(err)).toBe(true);
    // The busy timeout is 8 seconds: SQLite did not wait at all.
    expect(performance.now() - from).toBeLessThan(4_000);
  });

  test("dbTransaction makes the other writer wait, and both writes land", async () => {
    const f = await openLockFixture();
    fixture = f;
    const started = f.start({ op: "write" });
    // Take the lock before the worker's answer is read: whichever is first, both must succeed.
    const n = dbTransaction(f.db, () => {
      const before = count(f.db);
      Bun.sleepSync(150);
      f.db.run(INSERT);
      return before;
    });
    const { done } = await started;
    expect((await done).writes).toBe(1);
    expect(n).toBeLessThanOrEqual(1);
    expect(count(f.db)).toBe(2);
  });

  test("dbTransaction waits for a lock that is released after 200 ms", async () => {
    const f = await openLockFixture();
    fixture = f;
    const { done } = await f.start({ op: "hold", ms: 200 });
    const seen = dbTransaction(f.db, () => {
      const before = count(f.db);
      f.db.run(INSERT);
      return before;
    });
    // It read only after the holder committed.
    expect(seen).toBe(1);
    await done;
    expect(count(f.db)).toBe(2);
  });

  test("dbDeferredTransaction reads while another connection holds the write lock", async () => {
    const f = await openLockFixture();
    fixture = f;
    const other = new Database(f.path);
    other.run("BEGIN IMMEDIATE");
    other.run(INSERT);
    expect(dbDeferredTransaction(f.db, () => count(f.db))).toBe(0);
    other.run("COMMIT");
    other.close();
  });

  test("dbDeferredTransaction works on a read-only handle", async () => {
    const f = await openLockFixture();
    fixture = f;
    f.db.run(INSERT);
    const reader = new Database(f.path, { readonly: true });
    expect(dbDeferredTransaction(reader, () => count(reader))).toBe(1);
    reader.close();
  });
});

describe("dbTransaction nesting and errors", () => {
  test("a caught inner failure rolls back only the inner writes", () => {
    const db = memory();
    const result = dbTransaction(db, () => {
      db.run(INSERT);
      const err = thrownBy(() =>
        dbTransaction(db, () => {
          db.run(INSERT);
          throw new Error("inner");
        }),
      );
      expect((err as Error).message).toBe("inner");
      return "kept";
    });
    expect(result).toBe("kept");
    expect(count(db)).toBe(1);
    db.close();
  });

  test("an uncaught inner failure rolls back everything and passes through", () => {
    const db = memory();
    const boom = new Error("boom");
    const err = thrownBy(() =>
      dbTransaction(db, () => {
        db.run(INSERT);
        dbTransaction(db, () => {
          db.run(INSERT);
          throw boom;
        });
      }),
    );
    expect(err).toBe(boom);
    expect(count(db)).toBe(0);
    db.close();
  });

  test("a full disk at COMMIT becomes DiskFullError in both", () => {
    const full = (): never => {
      throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    };
    const db = { transaction: () => ({ immediate: full, deferred: full }) } as unknown as Database;
    expect(() => dbTransaction(db, () => 1)).toThrow(DiskFullError);
    expect(() => dbDeferredTransaction(db, () => 1)).toThrow(DiskFullError);
  });

  test("a callback that returns a promise does not compile", () => {
    const db = memory();
    // @ts-expect-error - Bun would commit before the first await ends
    const writing = () => dbTransaction(db, async () => 1);
    // @ts-expect-error - the same rule for a deferred transaction
    const reading = () => dbDeferredTransaction(db, async () => 1);
    expect([typeof writing, typeof reading]).toEqual(["function", "function"]);
    db.close();
  });
});

describe("isDatabaseLocked", () => {
  test("knows the lock codes and nothing else", () => {
    for (const code of ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"]) {
      expect(isDatabaseLocked({ code })).toBe(true);
    }
    for (const err of [
      null,
      undefined,
      "database is locked",
      { code: "SQLITE_FULL" },
      { code: 5 },
    ]) {
      expect(isDatabaseLocked(err)).toBe(false);
    }
  });
});
