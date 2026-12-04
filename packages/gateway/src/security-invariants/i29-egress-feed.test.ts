import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { freshEgressDb, read } from "../../test/helpers/security-invariants.ts";
import { appendEgressEntry } from "../egress/egress-ledger.ts";
import { pruneEgress } from "../egress/egress-prune.ts";
import type { EgressEntry } from "../egress/egress-record.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import { bindGatewayEventStreams } from "../platform/assemble/gateway-event-binding.ts";

/**
 * I29, the head tick (Phase 8.5). The tick is downstream of the append and cannot affect it: it is
 * emitted only from committed state after a coalescing window, never for a failed or rolled-back
 * append, the hook does no database work and cannot throw, and the tick carries the head id and
 * count only. Driven through the REAL `appendEgressEntry` / `pruneEgress` and the real boot binding.
 */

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

interface Timer {
  fn: () => void;
  cleared: boolean;
}

let db: Database;
let timers: Timer[];
let ticks: Array<Record<string, unknown>>;
let unbind: () => void;

function fire(): void {
  const t = timers.find((x) => !x.cleared);
  if (t === undefined) return;
  t.cleared = true;
  t.fn();
}

function bind(broadcast?: (method: string, params: Record<string, unknown>) => void): void {
  const sink =
    broadcast ??
    ((method: string, params: Record<string, unknown>): void => {
      if (method !== "gateway.event" || params["kind"] !== "egress.appended") return;
      ticks.push(params["payload"] as Record<string, unknown>);
    });
  unbind = bindGatewayEventStreams({ broadcast: sink }, db, {
    setTimer: (fn) => {
      const t: Timer = { fn, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as Timer).cleared = true;
    },
  });
}

beforeEach(() => {
  db = freshEgressDb();
  timers = [];
  ticks = [];
  unbind = () => undefined;
});
afterEach(() => {
  unbind();
  setGatewayEventBroadcast(undefined);
  db.close();
});

describe("I29 — the egress head tick", () => {
  test("I29 feed: no tick before commit (a rolled-back prune tombstone gives none)", () => {
    appendEgressEntry(db, entry({ timestamp: 10 }));
    appendEgressEntry(db, entry({ timestamp: 300 }));
    bind();
    expect(() =>
      db.transaction(() => {
        pruneEgress(db, 100, 400);
        throw new Error("rolled back after the tombstone");
      })(),
    ).toThrow("rolled back after the tombstone");
    fire();
    expect(ticks).toEqual([]);

    pruneEgress(db, 100, 400);
    fire();
    expect(ticks).toEqual([{ headId: 3, rowCount: 2 }]);
  });

  test("I29 feed: a failed append gives no tick", () => {
    appendEgressEntry(db, entry());
    bind();
    db.run(`UPDATE egress_ledger SET row_hash = 'malformed'`);
    expect(() => appendEgressEntry(db, entry({ timestamp: 101 }))).toThrow();
    expect(timers).toHaveLength(0);
    fire();
    expect(ticks).toEqual([]);
  });

  test("I29 feed: a throwing observer never fails an append", () => {
    bind(() => {
      throw new Error("observer exploded");
    });
    expect(() => appendEgressEntry(db, entry())).not.toThrow();
    expect(() => fire()).not.toThrow();
    expect(db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get()).toEqual({ n: 1 });

    // A timer seam that throws is swallowed by the hook too: the row is still written.
    unbind();
    unbind = bindGatewayEventStreams({ broadcast: () => undefined }, db, {
      setTimer: () => {
        throw new Error("timer exploded");
      },
      clearTimer: () => undefined,
    });
    expect(() => appendEgressEntry(db, entry({ timestamp: 101 }))).not.toThrow();
    expect(db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get()).toEqual({ n: 2 });
  });

  test("I29 feed: the tick carries the head id and count only", () => {
    bind();
    appendEgressEntry(
      db,
      entry({ timestamp: 987654321, sourceId: "777", payloadSummary: "424242" }),
    );
    fire();
    expect(ticks).toHaveLength(1);
    const tick = ticks[0] ?? {};
    expect(new Set(Object.keys(tick))).toEqual(new Set(["headId", "rowCount"]));
    expect(typeof tick["headId"]).toBe("number");
    expect(typeof tick["rowCount"]).toBe("number");
    const row = db.query(`SELECT * FROM egress_ledger`).get() as Record<string, unknown>;
    const values = Object.values(tick);
    for (const [col, v] of Object.entries(row)) {
      if (col === "id") continue;
      expect(values).not.toContain(v);
    }
    expect(tick["headId"]).toBe(row["id"]);
  });

  test("I29 feed: noteEgressAppended is called once, after dbRun, in appendEgressEntry", async () => {
    const src = (await read("packages/gateway/src/egress/egress-ledger.ts")).replaceAll(
      "\r\n",
      "\n",
    );
    const start = src.indexOf("export function appendEgressEntry(");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\n}\n", start);
    const body = src.slice(start, end);
    expect(body.split("noteEgressAppended(").length - 1).toBe(1);
    expect(src.split("noteEgressAppended(").length - 1).toBe(1);
    const run = body.indexOf("dbRun(");
    const note = body.indexOf("noteEgressAppended(db);");
    expect(run).toBeGreaterThan(-1);
    expect(note).toBeGreaterThan(run);
    // The hook is the last statement before the return.
    expect(body.slice(note)).toMatch(/^noteEgressAppended\(db\);\n\s*return \{ rowHash \};$/);
  });
});
