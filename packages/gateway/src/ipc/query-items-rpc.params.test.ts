import { describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";
import { rpcIndexQueryItems } from "./query-items-rpc.ts";

const AT = "2026-01-01T00:00:01Z";
const GOOD = { modifiedAt: 1000, indexPrimaryKey: "github:a" };
const SHAPE = "cursor must be { modifiedAt, indexPrimaryKey }";
const AT_MSG = "at does not compose with cursor (a point-in-time read is not paged)";
const NEG_MSG = "cursor does not compose with notTouching or noDownstreamIncident";

function refusal(params: unknown): { code: number | undefined; message: string } {
  const db = createMemoryIndexDb();
  try {
    rpcIndexQueryItems(params, new LocalIndex(db));
  } catch (e) {
    expect(e).toBeInstanceOf(DiagnosticsRpcError);
    return { code: (e as DiagnosticsRpcError).rpcCode, message: (e as Error).message };
  } finally {
    db.close();
  }
  throw new Error("expected a -32602 refusal");
}

function expectRefused(params: unknown, message: string): void {
  expect(refusal(params)).toEqual({ code: -32602, message });
}

describe("index.queryItems cursor validation", () => {
  test("a non-object cursor is refused", () => {
    for (const cursor of ["x", 7, true, [], [1000, "a:b"]]) {
      expectRefused({ cursor }, SHAPE);
    }
  });

  test("a missing or extra key is refused", () => {
    for (const cursor of [
      { modifiedAt: 1 },
      { indexPrimaryKey: "a:b" },
      {},
      { modifiedAt: 1, indexPrimaryKey: "a:b", id: "b" },
    ]) {
      expectRefused({ cursor }, SHAPE);
    }
  });

  test("a bad modifiedAt is refused", () => {
    for (const modifiedAt of ["1", null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectRefused({ cursor: { modifiedAt, indexPrimaryKey: "a:b" } }, SHAPE);
    }
  });

  test("a bad indexPrimaryKey is refused", () => {
    for (const indexPrimaryKey of ["", 7, null]) {
      expectRefused({ cursor: { modifiedAt: 1, indexPrimaryKey } }, SHAPE);
    }
  });

  test("a cursor with at is refused with the at message", () => {
    expectRefused({ cursor: GOOD, at: AT }, AT_MSG);
    expectRefused({ cursor: "junk", at: AT }, AT_MSG);
  });

  test("a cursor with notTouching or noDownstreamIncident is refused", () => {
    expectRefused({ cursor: GOOD, notTouching: "tests/*" }, NEG_MSG);
    expectRefused({ cursor: GOOD, noDownstreamIncident: true }, NEG_MSG);
    expectRefused({ cursor: "junk", noDownstreamIncident: true }, NEG_MSG);
  });

  test("an absent or null cursor and a null at still answer", () => {
    const db = createMemoryIndexDb();
    try {
      const v = rpcIndexQueryItems({ cursor: null, at: null }, new LocalIndex(db)) as {
        hasMore: boolean;
      };
      expect(v.hasMore).toBe(false);
    } finally {
      db.close();
    }
  });

  test("existing refusals are unchanged", () => {
    expectRefused({ at: AT, sinceMs: 1 }, "at does not compose with sinceMs or untilMs");
    expectRefused({ notTouching: "" }, "notTouching must be a non-empty glob pattern");
  });
});
