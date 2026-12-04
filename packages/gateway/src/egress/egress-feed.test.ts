import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  bindEgressFeed,
  EGRESS_FEED_COALESCE_MS,
  type EgressHeadTick,
  noteEgressAppended,
  readEgressHeadTick,
} from "./egress-feed.ts";
import { appendEgressEntry } from "./egress-ledger.ts";
import { pruneEgress } from "./egress-prune.ts";
import type { EgressEntry } from "./egress-record.ts";

function entry(over: Partial<EgressEntry> = {}): EgressEntry {
  return {
    timestamp: 100,
    sourceType: "task",
    sourceId: "s1",
    destination: "email",
    method: "email.send",
    payloadSummary: "{}",
    hitlStatus: "approved",
    resultStatus: "authorized",
    ...over,
  };
}

interface FakeTimers {
  armed: { fn: () => void; ms: number; cleared: boolean }[];
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  fire(): void;
  live(): number;
}

function fakeTimers(): FakeTimers {
  const armed: FakeTimers["armed"] = [];
  const t: FakeTimers = {
    armed,
    setTimer(fn, ms) {
      const rec = { fn, ms, cleared: false };
      armed.push(rec);
      return rec;
    },
    clearTimer(h) {
      (h as { cleared: boolean }).cleared = true;
    },
    fire() {
      const rec = armed.find((a) => !a.cleared);
      if (rec === undefined) return;
      rec.cleared = true;
      rec.fn();
    },
    live() {
      return armed.filter((a) => !a.cleared).length;
    },
  };
  return t;
}

let db: Database;
let timers: FakeTimers;
let ticks: EgressHeadTick[];
let unbind: () => void;

function bind(): void {
  unbind = bindEgressFeed(db, (t) => ticks.push(t), {
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
}

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  timers = fakeTimers();
  ticks = [];
  unbind = () => undefined;
});
afterEach(() => {
  unbind();
  try {
    db.close();
  } catch {
    /* already closed */
  }
});

describe("egress feed", () => {
  test("the coalesce window is 250 ms", () => {
    expect(EGRESS_FEED_COALESCE_MS).toBe(250);
  });

  test("an unbound feed ignores appends and never arms a timer", () => {
    appendEgressEntry(db, entry());
    noteEgressAppended(db);
    expect(timers.armed).toHaveLength(0);
    expect(ticks).toHaveLength(0);
  });

  test("a feed bound to one database ignores appends to another", () => {
    bind();
    const other = new Database(":memory:");
    runIndexedSchemaMigrations(other, CURRENT_SCHEMA_VERSION);
    appendEgressEntry(other, entry());
    other.close();
    expect(timers.armed).toHaveLength(0);
  });

  test("appends inside one window give one tick with the final head and count", () => {
    bind();
    appendEgressEntry(db, entry());
    appendEgressEntry(db, entry({ timestamp: 101 }));
    appendEgressEntry(db, entry({ timestamp: 102 }));
    expect(timers.live()).toBe(1);
    expect(timers.armed[0]?.ms).toBe(EGRESS_FEED_COALESCE_MS);
    timers.fire();
    expect(ticks).toEqual([{ headId: 3, rowCount: 3 }]);
  });

  test("appends in two windows give two ticks", () => {
    bind();
    appendEgressEntry(db, entry());
    timers.fire();
    appendEgressEntry(db, entry({ timestamp: 101 }));
    timers.fire();
    expect(ticks).toEqual([
      { headId: 1, rowCount: 1 },
      { headId: 2, rowCount: 2 },
    ]);
  });

  test("a feed bound to a non-empty ledger does not tick until a new row arrives", () => {
    appendEgressEntry(db, entry());
    bind();
    timers.fire();
    expect(ticks).toHaveLength(0);
    appendEgressEntry(db, entry({ timestamp: 101 }));
    timers.fire();
    expect(ticks).toEqual([{ headId: 2, rowCount: 2 }]);
  });

  test("a transaction that appended and rolled back gives no tick", () => {
    bind();
    expect(() =>
      db.transaction(() => {
        appendEgressEntry(db, entry());
        throw new Error("boom");
      })(),
    ).toThrow("boom");
    timers.fire();
    expect(ticks).toHaveLength(0);
  });

  test("a pruneEgress whose transaction throws after its tombstone gives no tick; a successful prune gives one, with the lower count", () => {
    appendEgressEntry(db, entry({ timestamp: 10 }));
    appendEgressEntry(db, entry({ timestamp: 20 }));
    appendEgressEntry(db, entry({ timestamp: 300 }));
    bind();
    expect(() =>
      db.transaction(() => {
        pruneEgress(db, 100, 400);
        throw new Error("late");
      })(),
    ).toThrow("late");
    timers.fire();
    expect(ticks).toHaveLength(0);

    pruneEgress(db, 100, 400);
    timers.fire();
    // survivors: the ts=300 row plus the tombstone
    expect(ticks).toEqual([{ headId: 4, rowCount: 2 }]);
  });

  test("a failing append (malformed head hash) gives no tick", () => {
    appendEgressEntry(db, entry());
    bind();
    db.run(`UPDATE egress_ledger SET row_hash = 'bad'`);
    expect(() => appendEgressEntry(db, entry({ timestamp: 101 }))).toThrow();
    expect(timers.armed).toHaveLength(0);
  });

  test("an append whose INSERT fails gives no tick", () => {
    bind();
    db.run(
      `CREATE TEMP TRIGGER feed_test_refuse BEFORE INSERT ON egress_ledger BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    );
    expect(() => appendEgressEntry(db, entry())).toThrow("refused");
    expect(timers.armed).toHaveLength(0);
    expect(ticks).toHaveLength(0);
  });

  test("a flush that finds the database in a transaction re-arms and does not read", () => {
    bind();
    appendEgressEntry(db, entry());
    db.run("BEGIN");
    timers.fire();
    expect(ticks).toHaveLength(0);
    expect(timers.live()).toBe(1);
    db.run("COMMIT");
    timers.fire();
    expect(ticks).toEqual([{ headId: 1, rowCount: 1 }]);
  });

  test("an emit that throws does not reach the appender, and the next window still ticks", () => {
    let calls = 0;
    unbind = bindEgressFeed(
      db,
      (t) => {
        calls += 1;
        if (calls === 1) throw new Error("emit failed");
        ticks.push(t);
      },
      { setTimer: timers.setTimer, clearTimer: timers.clearTimer },
    );
    expect(() => appendEgressEntry(db, entry())).not.toThrow();
    expect(() => timers.fire()).not.toThrow();
    appendEgressEntry(db, entry({ timestamp: 101 }));
    timers.fire();
    expect(ticks).toEqual([{ headId: 2, rowCount: 2 }]);
  });

  test("a flush on a closed database is swallowed", () => {
    bind();
    appendEgressEntry(db, entry());
    db.close();
    expect(() => timers.fire()).not.toThrow();
    expect(ticks).toHaveLength(0);
  });

  test("unbind clears an armed timer, and a second bind replaces the first", () => {
    bind();
    appendEgressEntry(db, entry());
    expect(timers.live()).toBe(1);
    unbind();
    expect(timers.live()).toBe(0);

    const first: EgressHeadTick[] = [];
    const second: EgressHeadTick[] = [];
    const opts = { setTimer: timers.setTimer, clearTimer: timers.clearTimer };
    bindEgressFeed(db, (t) => first.push(t), opts);
    appendEgressEntry(db, entry({ timestamp: 101 }));
    unbind = bindEgressFeed(db, (t) => second.push(t), opts);
    expect(timers.live()).toBe(0);
    appendEgressEntry(db, entry({ timestamp: 102 }));
    timers.fire();
    expect(first).toHaveLength(0);
    expect(second).toEqual([{ headId: 3, rowCount: 3 }]);
  });

  test("the default timer fires a tick", async () => {
    unbind = bindEgressFeed(db, (t) => ticks.push(t), { coalesceMs: 5 });
    appendEgressEntry(db, entry());
    await new Promise((r) => setTimeout(r, 40));
    expect(ticks).toEqual([{ headId: 1, rowCount: 1 }]);
  });

  test("the tick's keys are exactly headId and rowCount", () => {
    expect(new Set(Object.keys(readEgressHeadTick(db)))).toEqual(new Set(["headId", "rowCount"]));
    expect(readEgressHeadTick(db)).toEqual({ headId: 0, rowCount: 0 });
  });

  test("an emitted tick carries the keys and no value of the appended row", () => {
    bind();
    appendEgressEntry(
      db,
      entry({ timestamp: 987654321, sourceId: "777", payloadSummary: "424242" }),
    );
    timers.fire();
    const tick = ticks[0];
    expect(new Set(Object.keys(tick ?? {}))).toEqual(new Set(["headId", "rowCount"]));
    const row = db.query(`SELECT * FROM egress_ledger`).get() as Record<string, unknown>;
    const values = Object.values(tick ?? {});
    for (const [col, v] of Object.entries(row)) {
      if (col === "id") continue;
      expect(values).not.toContain(v);
    }
    expect(values).toContain(row["id"]);
  });

  test("the hook does no database work", () => {
    let queries = 0;
    const spy = new Proxy(db, {
      get(target, prop) {
        if (prop === "query" || prop === "run" || prop === "prepare" || prop === "exec") {
          queries += 1;
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    unbind = bindEgressFeed(spy, (x) => ticks.push(x), {
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    queries = 0;
    noteEgressAppended(spy);
    expect(timers.live()).toBe(1);
    expect(queries).toBe(0);
  });
});
