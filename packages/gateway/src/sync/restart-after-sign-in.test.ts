import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import {
  loadSchedulerState,
  type SchedulerStateRow,
  type SchedulerStateUpdate,
  updateSchedulerState,
  upsertSchedulerRegistration,
} from "./scheduler-store.ts";

const NOW = 1_800_000_000_000;
const LATER = NOW + 3_600_000;

let db: Database;
let index: LocalIndex;

beforeEach(() => {
  db = openMemoryIndexDatabase();
  index = new LocalIndex(db);
});

afterEach(() => {
  db.close();
});

function row(id: string, patch: Partial<SchedulerStateUpdate> = {}): SchedulerStateRow {
  upsertSchedulerRegistration(db, id, 60_000, NOW, false);
  updateSchedulerState(db, {
    serviceId: id,
    cursor: "c1",
    intervalMs: 60_000,
    lastSyncAt: 1_000,
    nextSyncAt: LATER,
    status: "ok",
    errorMsg: null,
    consecutiveFailures: 0,
    paused: false,
    ...patch,
  });
  return load(id);
}

function load(id: string): SchedulerStateRow {
  const found = loadSchedulerState(db, id);
  if (found === null) throw new Error(`no row for ${id}`);
  return found;
}

const restarted = (id: string): SchedulerStateRow => ({
  ...load(id),
  cursor: "c1",
  last_sync_at: 1_000,
  status: "ok",
  error_msg: null,
  consecutive_failures: 0,
});

describe("restartAfterSignIn", () => {
  test.each(["error", "backoff"] as const)(
    "a row in %s is cleared and due now, keeping cursor and last sync",
    (status) => {
      row("gmail", { status, errorMsg: "x", consecutiveFailures: 5, nextSyncAt: null });
      expect(index.restartAfterSignIn(["gmail"], NOW)).toEqual(["gmail"]);
      expect(load("gmail")).toEqual({ ...restarted("gmail"), next_sync_at: NOW });
    },
  );

  test("paused, ok and missing rows are not touched", () => {
    const paused = row("gmail", { status: "error", paused: true });
    const ok = row("outlook");
    transitionHealth(db, "outlook", { type: "transient_error", error: "e", attempt: 1 });
    expect(index.restartAfterSignIn(["gmail", "outlook", "slack"], NOW)).toEqual([]);
    expect(load("gmail")).toEqual(paused);
    expect(load("outlook")).toEqual(ok);
    expect(loadSchedulerState(db, "slack")).toBeNull();
    expect(getConnectorHealth(db, "outlook").state).toBe("degraded");
  });

  test("a rate limit still in force keeps its time, also for a stopped row", () => {
    row("gmail", { status: "error", nextSyncAt: null });
    transitionHealth(db, "gmail", { type: "rate_limited", retryAfter: new Date(LATER) });
    expect(index.restartAfterSignIn(["gmail"], NOW)).toEqual(["gmail"]);
    expect(load("gmail").next_sync_at).toBe(LATER);
    expect(getConnectorHealth(db, "gmail").state).toBe("rate_limited");
  });

  test("a rate limit that is over is due now", () => {
    row("gmail", { status: "error", nextSyncAt: null });
    transitionHealth(db, "gmail", { type: "rate_limited", retryAfter: new Date(NOW - 1) });
    index.restartAfterSignIn(["gmail"], NOW);
    expect(load("gmail").next_sync_at).toBe(NOW);
  });

  test("error health stays: only a good run may say healthy", () => {
    row("gmail", { status: "error", nextSyncAt: null });
    transitionHealth(db, "gmail", { type: "persistent_error", error: "boom" });
    index.restartAfterSignIn(["gmail"], NOW);
    expect(getConnectorHealth(db, "gmail").state).toBe("error");
  });

  test("an unauthenticated park is lifted and the row is due now", () => {
    row("gmail");
    transitionHealth(db, "gmail", { type: "unauthenticated" });
    expect(index.restartAfterSignIn(["gmail"], NOW)).toEqual(["gmail"]);
    expect(load("gmail").next_sync_at).toBe(NOW);
    expect(getConnectorHealth(db, "gmail").state).toBe("healthy");
  });

  test("a park hidden by configured = 0 is lifted too", () => {
    row("gmail");
    transitionHealth(db, "gmail", { type: "unauthenticated" });
    transitionHealth(db, "gmail", { type: "not_configured" });
    expect(index.restartAfterSignIn(["gmail"], NOW)).toEqual(["gmail"]);
    const stored = db
      .query<{ s: string }, []>(
        "SELECT health_state s FROM sync_state WHERE connector_id = 'gmail'",
      )
      .get();
    expect(stored?.s).toBe("healthy");
    expect(load("gmail").next_sync_at).toBe(NOW);
  });

  test("an ok row with configured = 0 is due now, and stays not_configured until a run says", () => {
    row("gmail");
    transitionHealth(db, "gmail", { type: "not_configured" });
    expect(index.restartAfterSignIn(["gmail"], NOW)).toEqual(["gmail"]);
    expect(load("gmail").next_sync_at).toBe(NOW);
    expect(getConnectorHealth(db, "gmail").state).toBe("not_configured");
  });
});
