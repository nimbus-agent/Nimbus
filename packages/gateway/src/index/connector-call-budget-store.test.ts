import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  countCall,
  deleteCallBudget,
  markSmallAccount,
  readCallBudget,
  recordAccountUsage,
} from "./connector-call-budget-store.ts";
import { LocalIndex } from "./local-index.ts";
import { runIndexedSchemaMigrations } from "./migrations/runner.ts";

const EMPTY = {
  calls: 0,
  total: null,
  consumption: null,
  callsAtRead: null,
  readAt: null,
  smallAccount: false,
};
const DAY = "2026-12-01";
const NEXT = "2026-12-02";

function db(): Database {
  const d = new Database(":memory:");
  LocalIndex.ensureSchema(d);
  return d;
}

describe("V125", () => {
  test("adds the budget table and the monday.com person id", () => {
    const d = new Database(":memory:");
    runIndexedSchemaMigrations(d, 125);
    expect(readCallBudget(d, "monday", DAY)).toEqual(EMPTY);
    const columns = d.query("PRAGMA table_info(person)").all() as { name: string }[];
    expect(columns.map((c) => c.name)).toContain("monday_user_id");
  });
});

describe("the call budget store", () => {
  test("counts one day's calls, and a new day starts at nothing", () => {
    const d = db();
    countCall(d, "monday", DAY);
    countCall(d, "monday", DAY);
    recordAccountUsage(d, "monday", DAY, { total: 1000, consumption: 5, readAt: 7 });
    expect(readCallBudget(d, "monday", DAY)).toEqual({
      calls: 2,
      total: 1000,
      consumption: 5,
      callsAtRead: 2,
      readAt: 7,
      smallAccount: false,
    });
    expect(readCallBudget(d, "monday", NEXT)).toEqual(EMPTY);
    countCall(d, "monday", NEXT);
    expect(readCallBudget(d, "monday", NEXT)).toEqual({ ...EMPTY, calls: 1 });
    // Read from the row itself: the reader would hide a value left over from the day before.
    expect(d.query("SELECT * FROM connector_call_budget").get()).toEqual({
      service: "monday",
      day: NEXT,
      calls: 1,
      total: null,
      consumption: null,
      calls_at_read: null,
      read_at: null,
      small_account: 0,
    });
  });

  test("a small account stays marked over days, until a limit is told", () => {
    const d = db();
    markSmallAccount(d, "monday", DAY);
    recordAccountUsage(d, "monday", NEXT, { total: null, consumption: null, readAt: 1 });
    expect(readCallBudget(d, "monday", NEXT).smallAccount).toBe(true);
    recordAccountUsage(d, "monday", NEXT, { total: 10_000, consumption: 0, readAt: 2 });
    expect(readCallBudget(d, "monday", NEXT).smallAccount).toBe(false);
  });

  test("is deleted by the store, and with the connector's data", () => {
    const d = db();
    countCall(d, "monday", DAY);
    deleteCallBudget(d, "monday");
    expect(readCallBudget(d, "monday", DAY)).toEqual(EMPTY);
    countCall(d, "monday", DAY);
    countCall(d, "jira", DAY);
    new LocalIndex(d).removeConnectorIndexData("monday");
    expect(readCallBudget(d, "monday", DAY).calls).toBe(0);
    expect(readCallBudget(d, "jira", DAY).calls).toBe(1);
  });
});
